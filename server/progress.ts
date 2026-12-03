// Learning progress: project completion and counted wrong quiz tries.

import db from '../src/db.ts';
import { hasPenalty } from '../src/lib/quizScoring.ts';

// Keep project-level progress in sync with segment progress: a project counts
// as completed once every published segment has been completed by the student.
// This prevents the door from showing "In Progress" when all the content inside
// the room is actually finished.
export function syncProjectCompletion(userId: number | string, projectId: number | string): void {
  const total = db.prepare(
    'SELECT COUNT(*) AS c FROM project_segments WHERE projectId = ? AND isPublished = 1'
  ).get(projectId) as any;
  if (!total || total.c === 0) return;

  const done = db.prepare(`
    SELECT COUNT(*) AS c FROM user_segment_progress usp
    JOIN project_segments ps ON usp.segmentId = ps.id
    WHERE usp.userId = ? AND ps.projectId = ? AND ps.isPublished = 1 AND usp.state = 'completed'
  `).get(userId, projectId) as any;
  if (!done || done.c < total.c) return;

  const existing = db.prepare('SELECT * FROM user_progress WHERE userId = ? AND projectId = ?').get(userId, projectId) as any;
  if (existing) {
    if (existing.state !== 'completed') {
      db.prepare('UPDATE user_progress SET state = ? WHERE userId = ? AND projectId = ?').run('completed', userId, projectId);
    }
  } else {
    db.prepare('INSERT INTO user_progress (userId, projectId, state) VALUES (?, ?, ?)').run(userId, projectId, 'completed');
  }
}

// ─── Quiz wrong tries ────────────────────────────────────────────────
// A question that needed two wrong tries means no BlockCoin for the lesson.
// The tries are counted here, not in the browser, so reloading the page or
// leaving out the client's noScore flag cannot get around the rule.
export type QuizKind = 'segment' | 'interactive';

export function recordWrongAnswer(userId: number | string, kind: QuizKind, refId: number | string, question: string): void {
  db.prepare(`
    INSERT INTO quiz_wrong_answers (userId, kind, refId, question, wrong) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT (userId, kind, refId, question) DO UPDATE SET wrong = wrong + 1
  `).run(userId, kind, refId, question);
}

export function wrongCounts(userId: number | string, kind: QuizKind, refId: number | string): Record<string, number> {
  const rows = db.prepare(
    'SELECT question, wrong FROM quiz_wrong_answers WHERE userId = ? AND kind = ? AND refId = ?'
  ).all(userId, kind, refId) as { question: string; wrong: number }[];
  return Object.fromEntries(rows.map(r => [r.question, r.wrong]));
}

export function segmentHasPenalty(userId: number | string, segmentId: number | string): boolean {
  return hasPenalty(Object.values(wrongCounts(userId, 'segment', segmentId)));
}

// The whole lesson: its interactive quiz and every article segment quiz.
export function projectHasPenalty(userId: number | string, projectId: number | string): boolean {
  const rows = db.prepare(`
    SELECT q.wrong FROM quiz_wrong_answers q
    WHERE q.userId = ? AND (
      (q.kind = 'interactive' AND q.refId = ?)
      OR (q.kind = 'segment' AND q.refId IN (SELECT id FROM project_segments WHERE projectId = ?))
    )
  `).all(userId, projectId, projectId) as { wrong: number }[];
  return hasPenalty(rows.map(r => r.wrong));
}
