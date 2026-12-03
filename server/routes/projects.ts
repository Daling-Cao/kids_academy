import type { Express, Response } from 'express';
import db from '../../src/db.ts';
import { normalizeChecks } from '../../src/lib/homeworkChecks.ts';
import { hasActiveInteractiveVersion } from '../../src/lib/lessonExport.ts';
import { cleanAssignmentInstructions, deleteAssignmentFilesFor } from '../assignments.ts';
import { type AuthRequest, authMiddleware, teacherOnly } from '../auth.ts';
import { deleteHomeworkFilesFor, homeworkContentUnlocked } from '../homework.ts';
import { cleanInteractiveWidgetId, cleanLessonDisplay, getLessonWidgetIds, notifyStudentsProjectRelease } from '../projects.ts';
import { sanitizeHtml } from '../sanitize.ts';

// Text columns of a project as sent by the editor.
const TEXT_FIELDS = [
  'title', 'titleZh', 'titleDe', 'description', 'descriptionZh', 'descriptionDe',
  'scratchFileUrl', 'scratchProjectId', 'finalScratchFileUrl', 'finalScratchProjectId', 'coverImage',
  'homeworkInstructions', 'assignmentInstructions',
] as const;
const QUIZ_FIELDS = ['quizzes', 'quizzesZh', 'quizzesDe'] as const;
const isPlainObject = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);

// Checks a project body from the editor before anything is written, so a
// broken request is a 400 with a reason instead of a database error (500).
// Returns the problem, or null when the body is fine.
export function projectBodyProblem(body: any): string | null {
  if (!isPlainObject(body)) return 'Ungültige Anfrage.';
  if (typeof body.title !== 'string' || !body.title.trim()) return 'Bitte einen Titel angeben.';
  for (const f of TEXT_FIELDS) {
    const v = body[f];
    if (v !== undefined && v !== null && typeof v !== 'string') return `Feld „${f}“ muss Text sein.`;
  }
  const buildingId = Number(body.buildingId);
  if (!Number.isInteger(buildingId) || !db.prepare('SELECT 1 FROM buildings WHERE id = ?').get(buildingId)) {
    return 'Bitte ein vorhandenes Gebäude wählen.';
  }
  if (body.tags !== undefined && body.tags !== null && !Array.isArray(body.tags)) return 'Tags müssen eine Liste sein.';
  if (body.segments !== undefined && body.segments !== null) {
    if (!Array.isArray(body.segments)) return 'Abschnitte müssen eine Liste sein.';
    for (const [i, seg] of body.segments.entries()) {
      if (!isPlainObject(seg)) return `Abschnitt ${i + 1} ist ungültig.`;
      for (const f of ['title', 'titleZh', 'titleDe', 'content', 'contentZh', 'contentDe']) {
        const v = seg[f];
        if (v !== undefined && v !== null && typeof v !== 'string') return `Abschnitt ${i + 1}: „${f}“ muss Text sein.`;
      }
      for (const f of QUIZ_FIELDS) {
        const qs = seg[f];
        if (qs === undefined || qs === null) continue;
        if (!Array.isArray(qs) || !qs.every(isPlainObject)) return `Abschnitt ${i + 1}: Fragen sind ungültig.`;
      }
    }
  }
  return null;
}

const sanitizeQs = (qs: any) => JSON.stringify((Array.isArray(qs) ? qs : []).map((q: any) => ({
  ...q,
  question: sanitizeHtml(typeof q.question === 'string' ? q.question : ''),
  explanation: sanitizeHtml(typeof q.explanation === 'string' ? q.explanation : ''),
})));

export function registerProjectsRoutes(app: Express): void {
  // ─── Projects CRUD (Teacher) ─────────────────────────────────────

  // Get all projects
  app.get('/api/projects', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const projects = db.prepare('SELECT p.*, b.name as buildingName FROM projects p LEFT JOIN buildings b ON p.buildingId = b.id ORDER BY p.buildingId ASC, p.orderIndex ASC').all() as any[];
    const lessonWidgetIds = getLessonWidgetIds();

    const segments = db.prepare('SELECT * FROM project_segments ORDER BY projectId, orderIndex ASC').all() as any[];
    const segmentsByProject = segments.reduce((acc: any, seg: any) => {
      if (!acc[seg.projectId]) acc[seg.projectId] = [];
      try { seg.quizzes = JSON.parse(seg.quizzes); } catch { seg.quizzes = []; }
      try { seg.quizzesZh = JSON.parse(seg.quizzesZh); } catch { seg.quizzesZh = []; }
      try { seg.quizzesDe = JSON.parse(seg.quizzesDe); } catch { seg.quizzesDe = []; }
      seg.isPublished = !!seg.isPublished;
      seg.isLocked = !!seg.isLocked;
      acc[seg.projectId].push(seg);
      return acc;
    }, {});

    projects.forEach(p => {
      try { p.tags = JSON.parse(p.tags); } catch { p.tags = []; }
      try { p.homeworkChecks = JSON.parse(p.homeworkChecks); } catch { p.homeworkChecks = []; }
      p.projectType = p.projectType || 'lesson';
      p.hasInteractiveVersion = hasActiveInteractiveVersion(p, lessonWidgetIds);
      p.segments = segmentsByProject[p.id] || [];

      // This list is primarily the teacher's project table, but any logged-in
      // user can call it — so homework articles stay closed here as well.
      if (!homeworkContentUnlocked(req.user, p)) {
        p.homeworkLocked = true;
        p.homeworkChecks = [];
        p.segments = p.segments.map((seg: any) => ({ ...seg, content: '', contentZh: '', contentDe: '', quizzes: [], quizzesZh: [], quizzesDe: [] }));
      }
    });

    res.json(projects);
  });

  // Update project state (lock/unlock)
  app.put('/api/projects/:id/lock', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { isLocked } = req.body;
    db.prepare('UPDATE projects SET isLocked = ? WHERE id = ?').run(isLocked ? 1 : 0, id);
    // Unlocking is the moment a course goes live for students — announce it.
    if (!isLocked) notifyStudentsProjectRelease(id);
    res.json({ success: true });
  });

  // Add new project
  app.post('/api/projects', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const problem = projectBodyProblem(req.body);
    if (problem) {
      res.status(400).json({ success: false, message: problem });
      return;
    }
    const { buildingId, title, titleZh = '', titleDe = '', description, descriptionZh = '', descriptionDe = '', scratchFileUrl, scratchProjectId, finalScratchFileUrl = '', finalScratchProjectId = '', coverImage, tags, segments, projectType, homeworkInstructions = '', homeworkChecks, assignmentInstructions = '', interactiveWidgetId, lessonDisplay } = req.body;
    const type = projectType === 'homework' ? 'homework' : 'lesson';

    // The project and its segments are saved together or not at all.
    const projectId = db.transaction(() => {
      const maxOrder = db.prepare('SELECT MAX(orderIndex) as max FROM projects WHERE buildingId = ?').get(buildingId) as { max: number };
      const orderIndex = (maxOrder.max || 0) + 1;
      const result = db.prepare('INSERT INTO projects (buildingId, title, titleZh, titleDe, description, descriptionZh, descriptionDe, scratchFileUrl, scratchProjectId, finalScratchFileUrl, finalScratchProjectId, coverImage, isLocked, orderIndex, tags, projectType, homeworkInstructions, homeworkChecks, assignmentInstructions, interactiveWidgetId, lessonDisplay) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(buildingId, title, titleZh, titleDe, description, descriptionZh, descriptionDe, scratchFileUrl, scratchProjectId, finalScratchFileUrl, finalScratchProjectId, coverImage, 1, orderIndex, JSON.stringify(tags || []), type, sanitizeHtml(homeworkInstructions || ''), JSON.stringify(normalizeChecks(homeworkChecks)), cleanAssignmentInstructions(assignmentInstructions), cleanInteractiveWidgetId(interactiveWidgetId), cleanLessonDisplay(lessonDisplay));

      const projectId = result.lastInsertRowid;

      if (Array.isArray(segments)) {
        const insertSegment = db.prepare('INSERT INTO project_segments (projectId, title, titleZh, titleDe, content, contentZh, contentDe, quizzes, quizzesZh, quizzesDe, isPublished, isLocked, orderIndex) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        segments.forEach((seg: any, index: number) => {
          const sanitizedContent = sanitizeHtml(seg.content || '');
          const sanitizedContentZh = sanitizeHtml(seg.contentZh || '');
          const sanitizedContentDe = sanitizeHtml(seg.contentDe || '');

          insertSegment.run(
            projectId,
            seg.title || '', seg.titleZh || '', seg.titleDe || '',
            sanitizedContent, sanitizedContentZh, sanitizedContentDe,
            sanitizeQs(seg.quizzes), sanitizeQs(seg.quizzesZh), sanitizeQs(seg.quizzesDe),
            seg.isPublished ? 1 : 0, seg.isLocked ? 1 : 0, index + 1
          );
        });
      }
      return projectId;
    })();

    res.json({ success: true, id: projectId });
  });


  // Reorder projects (Teacher) — must be declared BEFORE PUT /:id to avoid route conflict
  app.put('/api/projects/reorder', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { orders } = req.body;
    if (!Array.isArray(orders) || orders.length === 0) {
      res.status(400).json({ success: false, message: 'orders array is required' });
      return;
    }
    try {
      const updateOrder = db.prepare('UPDATE projects SET orderIndex = ? WHERE id = ?');
      const reorderAll = db.transaction((items: { id: number; orderIndex: number }[]) => {
        for (const item of items) {
          updateOrder.run(item.orderIndex, item.id);
        }
      });
      reorderAll(orders);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, message: error.message });
    }
  });

  // Update project
  app.put('/api/projects/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id)) {
      res.status(404).json({ success: false, message: 'Projekt nicht gefunden.' });
      return;
    }
    const problem = projectBodyProblem(req.body);
    if (problem) {
      res.status(400).json({ success: false, message: problem });
      return;
    }
    const { buildingId, title, titleZh = '', titleDe = '', description, descriptionZh = '', descriptionDe = '', scratchFileUrl, scratchProjectId, finalScratchFileUrl = '', finalScratchProjectId = '', coverImage, tags, segments, projectType, homeworkInstructions = '', homeworkChecks, assignmentInstructions = '', interactiveWidgetId, lessonDisplay } = req.body;

    const type = projectType === 'homework' ? 'homework' : 'lesson';

    // The project and its segments are saved together or not at all.
    db.transaction(() => {
      db.prepare('UPDATE projects SET buildingId = ?, title = ?, titleZh = ?, titleDe = ?, description = ?, descriptionZh = ?, descriptionDe = ?, scratchFileUrl = ?, scratchProjectId = ?, finalScratchFileUrl = ?, finalScratchProjectId = ?, coverImage = ?, tags = ?, projectType = ?, homeworkInstructions = ?, homeworkChecks = ?, assignmentInstructions = ?, interactiveWidgetId = ?, lessonDisplay = ? WHERE id = ?')
        .run(buildingId, title, titleZh, titleDe, description, descriptionZh, descriptionDe, scratchFileUrl, scratchProjectId, finalScratchFileUrl, finalScratchProjectId, coverImage, JSON.stringify(tags || []), type, sanitizeHtml(homeworkInstructions || ''), JSON.stringify(normalizeChecks(homeworkChecks)), cleanAssignmentInstructions(assignmentInstructions), cleanInteractiveWidgetId(interactiveWidgetId), cleanLessonDisplay(lessonDisplay), id);

      if (Array.isArray(segments)) {
        const existingSegs = (db.prepare('SELECT id FROM project_segments WHERE projectId = ?').all(id) as any[]).map(s => s.id);
        const incomingIds = segments.map((s: any) => s.id).filter(Boolean);
      
        const toDelete = existingSegs.filter(eid => !incomingIds.includes(eid));
        if (toDelete.length > 0) {
          db.prepare(`DELETE FROM project_segments WHERE id IN (${toDelete.map(() => '?').join(',')})`).run(...toDelete);
        }

        const insertSegment = db.prepare('INSERT INTO project_segments (projectId, title, titleZh, titleDe, content, contentZh, contentDe, quizzes, quizzesZh, quizzesDe, isPublished, isLocked, orderIndex) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        const updateSegment = db.prepare('UPDATE project_segments SET title = ?, titleZh = ?, titleDe = ?, content = ?, contentZh = ?, contentDe = ?, quizzes = ?, quizzesZh = ?, quizzesDe = ?, isPublished = ?, isLocked = ?, orderIndex = ? WHERE id = ?');

        segments.forEach((seg: any, index: number) => {
          const sanitizedContent = sanitizeHtml(seg.content || '');
          const sanitizedContentZh = sanitizeHtml(seg.contentZh || '');
          const sanitizedContentDe = sanitizeHtml(seg.contentDe || '');

          if (seg.id && existingSegs.includes(seg.id)) {
            updateSegment.run(
               seg.title || '', seg.titleZh || '', seg.titleDe || '',
               sanitizedContent, sanitizedContentZh, sanitizedContentDe,
               sanitizeQs(seg.quizzes), sanitizeQs(seg.quizzesZh), sanitizeQs(seg.quizzesDe),
               seg.isPublished ? 1 : 0, seg.isLocked ? 1 : 0, index + 1, seg.id
            );
          } else {
            insertSegment.run(
               id,
               seg.title || '', seg.titleZh || '', seg.titleDe || '',
               sanitizedContent, sanitizedContentZh, sanitizedContentDe,
               sanitizeQs(seg.quizzes), sanitizeQs(seg.quizzesZh), sanitizeQs(seg.quizzesDe),
               seg.isPublished ? 1 : 0, seg.isLocked ? 1 : 0, index + 1
            );
          }
        });
      }
    })();

    res.json({ success: true });
  });

  // Delete project
  app.delete('/api/projects/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    // user_progress and homework_submissions are removed by FK ON DELETE
    // CASCADE; the handed-in files have to go explicitly.
    deleteHomeworkFilesFor('projectId', id);
    deleteAssignmentFilesFor('projectId', id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    res.json({ success: true });
  });
}
