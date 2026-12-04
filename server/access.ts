// Which projects and segments a student may open (the hallway's rules,
// enforced on every student route).

import type { Response } from 'express';
import db from '../src/db.ts';
import { MAX_SEGMENT_QUIZZES, WRONG_TRIES_FOR_PENALTY, revealAnswer, withoutAnswer } from '../src/lib/quizScoring.ts';
import { type AuthRequest, isRealTeacher } from './auth.ts';
import { homeworkContentUnlocked } from './homework.ts';
import { syncProjectCompletion, wrongCounts } from './progress.ts';

// A building is visible unless the student's own setting hides it, or —
// without an own setting — their group's setting does.
export const isBuildingVisibleTo = (userId: string | number, buildingId: string | number) => {
  const row = db.prepare(`
    SELECT COALESCE(ubv.isVisible, gbv.isVisible, 1) AS isVisible
    FROM users u
    LEFT JOIN user_building_visibility ubv ON ubv.userId = u.id AND ubv.buildingId = ?
    LEFT JOIN group_building_visibility gbv ON gbv.groupId = u.groupId AND gbv.buildingId = ?
    WHERE u.id = ?
  `).get(buildingId, buildingId, userId) as { isVisible: number } | undefined;
  return !row || row.isVisible === 1;
};

// The door state of every project in a building for one student: locked by
// the teacher, otherwise the student's own progress, otherwise open once the
// project before it is completed. The hallway shows exactly these states, and
// every student route that serves or changes a project checks them.
// A teacher's test student (users.isPreview) finds every door open, teacher-
// locked ones too, so a teacher can try any lesson without working through
// the ones before it.
export const projectStatesFor = (userId: string | number, buildingId: string | number): Map<number, string> => {
  const projects = db.prepare('SELECT id, isLocked FROM projects WHERE buildingId = ? ORDER BY orderIndex ASC').all(buildingId) as any[];
  // Heal any project whose segments are all done but whose project state lags behind.
  projects.forEach(p => syncProjectCompletion(userId, p.id));
  const progress = new Map(
    (db.prepare('SELECT projectId, state FROM user_progress WHERE userId = ?').all(userId) as any[])
      .map(r => [Number(r.projectId), r.state as string])
  );
  const isPreview = !!(db.prepare('SELECT isPreview FROM users WHERE id = ?').get(userId) as { isPreview: number } | undefined)?.isPreview;
  const states = new Map<number, string>();
  let previousCompleted = true;
  for (const p of projects) {
    const own = progress.get(Number(p.id));
    const state = isPreview
      ? own || 'unlocked'
      : p.isLocked ? 'locked' : own ? own : previousCompleted ? 'unlocked' : 'locked';
    states.set(Number(p.id), state);
    previousCompleted = state === 'completed';
  }
  return states;
};


// The graded questions of a segment row (as stored, answer key included).
export const segmentQuizzes = (seg: { quizzes: string }): any[] => {
  let quizzes: any[] = [];
  try { quizzes = JSON.parse(seg.quizzes); } catch { quizzes = []; }
  return (Array.isArray(quizzes) ? quizzes : []).slice(0, MAX_SEGMENT_QUIZZES);
};

// What a student receives of a project's segments: only published ones,
// teacher-locked ones without content, and quizzes without their answers —
// a question's answer only comes along once the segment is completed or the
// question needed two wrong tries (the classroom then shows it anyway).
export const studentSegments = (userId: number, segments: any[]): any[] => {
  const done = new Set(
    (db.prepare(`
      SELECT usp.segmentId FROM user_segment_progress usp
      JOIN project_segments ps ON ps.id = usp.segmentId
      WHERE usp.userId = ? AND ps.projectId = ? AND usp.state = 'completed'
    `).all(userId, segments[0]?.projectId ?? -1) as any[]).map(r => Number(r.segmentId))
  );
  return segments.filter(seg => seg.isPublished).map(seg => {
    if (seg.isLocked) {
      return { ...seg, content: '', contentZh: '', contentDe: '', quizzes: [], quizzesZh: [], quizzesDe: [] };
    }
    const completed = done.has(Number(seg.id));
    const wrong = completed ? {} : wrongCounts(userId, 'segment', seg.id);
    const shown = (list: any) => (Array.isArray(list) ? list : []).slice(0, MAX_SEGMENT_QUIZZES).map((q: any, i: number) =>
      completed || (wrong[String(i)] || 0) >= WRONG_TRIES_FOR_PENALTY
        ? { ...withoutAnswer(q), ...revealAnswer(q) }
        : withoutAnswer(q));
    return { ...seg, quizzes: shown(seg.quizzes), quizzesZh: shown(seg.quizzesZh), quizzesDe: shown(seg.quizzesDe) };
  });
};

// Whether `user` may open project `projectId` right now. Teachers always
// may; a student only when its building is visible to them and its door is
// not locked.
export const canOpenProject = (user: AuthRequest['user'], projectId: string | number): boolean => {
  if (!user) return false;
  if (isRealTeacher(user)) return true;
  const project = db.prepare('SELECT id, buildingId FROM projects WHERE id = ?').get(projectId) as any;
  if (!project) return false;
  if (!isBuildingVisibleTo(user.id, project.buildingId)) return false;
  const state = projectStatesFor(user.id, project.buildingId).get(Number(project.id));
  return !!state && state !== 'locked';
};

// Whether `user` may load the pages of widget `widgetId`. Tool widgets are for
// every logged-in user; an interactive lesson page is lesson content, so a
// student needs a project using it that they may open (and, for homework,
// whose article is unlocked) — the same rule as GET /api/projects/:id.
export const canViewWidget = (user: AuthRequest['user'], widgetId: string | number): boolean => {
  if (!user) return false;
  if (isRealTeacher(user)) return true;
  const widget = db.prepare('SELECT kind FROM widgets WHERE id = ?').get(widgetId) as { kind: string } | undefined;
  if (!widget || widget.kind !== 'lesson') return true;
  const projects = db.prepare('SELECT * FROM projects WHERE interactiveWidgetId = ?').all(widgetId) as any[];
  return projects.some(p => canOpenProject(user, p.id) && homeworkContentUnlocked(user, p));
};

// Sends the refusal and returns false when the project is not open to the user.
export const requireProjectOpen = (req: AuthRequest, res: Response, projectId: string | number): boolean => {
  if (canOpenProject(req.user, projectId)) return true;
  res.status(403).json({ success: false, message: 'Diese Lektion ist noch gesperrt.' });
  return false;
};

// A published, not teacher-locked segment of an open project, or null (after
// sending the refusal).
export const requireOpenSegment = (req: AuthRequest, res: Response, segmentId: string | number): any | null => {
  const seg = db.prepare('SELECT id, projectId, quizzes, isLocked FROM project_segments WHERE id = ? AND isPublished = 1').get(segmentId) as any;
  if (!seg) {
    res.status(404).json({ success: false, message: 'Segment not found' });
    return null;
  }
  if (!requireProjectOpen(req, res, seg.projectId)) return null;
  if (seg.isLocked && !isRealTeacher(req.user)) {
    res.status(403).json({ success: false, message: 'Dieser Abschnitt ist gesperrt.' });
    return null;
  }
  return seg;
};
