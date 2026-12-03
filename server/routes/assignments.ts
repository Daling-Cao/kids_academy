import type { Express, Response } from 'express';
import path from 'path';
import fs from 'fs';
import db from '../../src/db.ts';
import { requireProjectOpen } from '../access.ts';
import { hasAssignmentInstructions, parseAssignmentRow, removeAssignmentImage, uploadFilenameFromUrl } from '../assignments.ts';
import { type AuthRequest, authMiddleware, studentSelfOnly, teacherOnly } from '../auth.ts';
import { uploadsDir } from '../config.ts';

export function registerAssignmentsRoutes(app: Express): void {
  // ─── Assignment Routes (free-form: screenshot / URL / text) ──────

  // Current student's hand-in for a project, if any.
  app.get('/api/student/projects/:projectId/assignment/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId } = req.params;
    if (!requireProjectOpen(req, res, projectId)) return;
    const row = db.prepare(
      'SELECT * FROM assignment_submissions WHERE userId = ? AND projectId = ?'
    ).get(userId, projectId);
    res.json(parseAssignmentRow(row));
  });

  // Hand in (or overwrite) a screenshot / URL / text assignment. Awards one
  // BlockCoin the first time a student hands something in for a project;
  // resubmitting to fix or replace an answer does not pay again.
  app.post('/api/student/projects/:projectId/assignment', authMiddleware, (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    const userId = req.user!.id;
    const { submissionType, content } = req.body;

    if (submissionType !== 'image' && submissionType !== 'url' && submissionType !== 'text') {
      res.status(400).json({ success: false, message: 'Ungültiger Abgabetyp.' });
      return;
    }
    const raw = typeof content === 'string' ? content.trim() : '';
    if (!raw) {
      res.status(400).json({ success: false, message: 'Bitte etwas eingeben, bevor du abgibst.' });
      return;
    }

    const project = db.prepare('SELECT id, assignmentInstructions FROM projects WHERE id = ?').get(projectId) as any;
    if (!project) {
      res.status(404).json({ success: false, message: 'Projekt nicht gefunden.' });
      return;
    }
    if (!requireProjectOpen(req, res, project.id)) return;
    // Without instructions the teacher never enabled the assignment, so there
    // is nothing to hand in — and no coin to earn.
    if (!hasAssignmentInstructions(project.assignmentInstructions)) {
      res.status(400).json({ success: false, message: 'Für dieses Projekt gibt es keine Aufgabe zum Abgeben.' });
      return;
    }

    let stored = raw;
    if (submissionType === 'image') {
      // Must be a file this student uploaded themselves via /api/upload —
      // not an arbitrary URL and not someone else's file (which the teacher
      // could later delete along with the hand-in).
      const uploadedName = uploadFilenameFromUrl(raw);
      const uploadOwner = uploadedName
        ? db.prepare('SELECT userId FROM upload_owners WHERE filename = ?').get(uploadedName) as any
        : null;
      if (!uploadOwner || uploadOwner.userId !== userId) {
        res.status(400).json({ success: false, message: 'Bitte zuerst ein Bild hochladen.' });
        return;
      }
    } else if (submissionType === 'url') {
      if (!/^https?:\/\/\S+$/i.test(raw) || raw.length > 2000) {
        res.status(400).json({ success: false, message: 'Das sieht nicht nach einem gültigen Link aus.' });
        return;
      }
    } else {
      if (raw.length > 5000) {
        res.status(400).json({ success: false, message: 'Der Text ist zu lang (maximal 5000 Zeichen).' });
        return;
      }
    }

    const existing = db.prepare(
      'SELECT id, submissionType, content FROM assignment_submissions WHERE userId = ? AND projectId = ?'
    ).get(userId, projectId) as any;
    if (existing) {
      db.prepare(
        "UPDATE assignment_submissions SET submissionType = ?, content = ?, updatedAt = datetime('now') WHERE id = ?"
      ).run(submissionType, stored, existing.id);
      // The replaced screenshot is no longer referenced — free its disk space.
      if (existing.submissionType === 'image') removeAssignmentImage(existing.content, userId);
    } else {
      db.prepare(
        'INSERT INTO assignment_submissions (userId, projectId, submissionType, content) VALUES (?, ?, ?, ?)'
      ).run(userId, project.id, submissionType, stored);
    }

    let coinAwarded = false;
    const alreadyAwarded = db.prepare(
      "SELECT id FROM coin_transactions WHERE userId = ? AND refId = ? AND refType = 'assignment_submit'"
    ).get(userId, String(project.id));
    if (!alreadyAwarded) {
      db.prepare('INSERT INTO coin_transactions (userId, amount, reason, refType, refId) VALUES (?, ?, ?, ?, ?)')
        .run(userId, 1, 'Aufgabe abgegeben', 'assignment_submit', String(project.id));
      db.prepare('UPDATE users SET coins = coins + 1 WHERE id = ?').run(userId);
      coinAwarded = true;
    }

    const row = db.prepare(
      'SELECT * FROM assignment_submissions WHERE userId = ? AND projectId = ?'
    ).get(userId, project.id);
    res.json({ success: true, coinAwarded, submission: parseAssignmentRow(row) });
  });

  // Teacher: all assignment hand-ins, newest first (optionally filtered)
  app.get('/api/assignments/submissions', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId } = req.query as Record<string, string>;
    const where: string[] = [];
    const params: any[] = [];
    if (projectId) { where.push('a.projectId = ?'); params.push(projectId); }
    if (userId) { where.push('a.userId = ?'); params.push(userId); }

    const rows = db.prepare(`
      SELECT a.*, u.username AS studentUsername, u.name AS studentName, p.title AS projectTitle
      FROM assignment_submissions a
      JOIN users u ON u.id = a.userId
      JOIN projects p ON p.id = a.projectId
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.updatedAt DESC, a.id DESC
      LIMIT 500
    `).all(...params) as any[];

    res.json(rows.map(parseAssignmentRow));
  });

  // Teacher: download a hand-in — the screenshot file, or the text as .txt.
  // (A URL hand-in has nothing stored on the server to download.)
  app.get('/api/assignments/submissions/:id/download', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const row = db.prepare(`
      SELECT a.*, u.username AS studentUsername, p.title AS projectTitle
      FROM assignment_submissions a
      JOIN users u ON u.id = a.userId
      JOIN projects p ON p.id = a.projectId
      WHERE a.id = ?
    `).get(req.params.id) as any;
    if (!row) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const baseName = `${row.studentUsername}_${row.projectTitle}`.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 100);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (row.submissionType === 'text') {
      res.attachment(`${baseName}.txt`).type('text/plain; charset=utf-8').send(row.content);
      return;
    }
    if (row.submissionType === 'image') {
      const filename = uploadFilenameFromUrl(row.content);
      const filePath = filename ? path.resolve(uploadsDir, filename) : '';
      if (!filename || !filePath.startsWith(uploadsDir + path.sep) || !fs.existsSync(filePath)) {
        res.status(404).json({ error: 'Datei nicht mehr vorhanden' });
        return;
      }
      res.download(filePath, `${baseName}${path.extname(filename)}`);
      return;
    }
    res.status(400).json({ error: 'Ein Link kann nicht heruntergeladen werden.' });
  });

  // Teacher: delete a hand-in (and its screenshot file) to free server space.
  app.delete('/api/assignments/submissions/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const row = db.prepare('SELECT * FROM assignment_submissions WHERE id = ?').get(req.params.id) as any;
    if (!row) {
      res.status(404).json({ success: false, message: 'Not found' });
      return;
    }
    db.prepare('DELETE FROM assignment_submissions WHERE id = ?').run(row.id);
    if (row.submissionType === 'image') removeAssignmentImage(row.content, row.userId);
    res.json({ success: true });
  });

  // Teacher: per assignment-enabled project, every student with a
  // submitted / not-submitted flag — answers "who still owes me this one?".
  app.get('/api/assignments/overview', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const allProjects = db.prepare(`
      SELECT p.id, p.title, p.assignmentInstructions, b.name AS buildingName
      FROM projects p
      LEFT JOIN buildings b ON b.id = p.buildingId
      ORDER BY p.buildingId ASC, p.orderIndex ASC
    `).all() as any[];
    const students = db.prepare(
      "SELECT id, username, name FROM users WHERE role = 'student' AND isPreview = 0 ORDER BY username ASC"
    ).all() as any[];
    const subs = db.prepare(
      'SELECT userId, projectId, submissionType, updatedAt FROM assignment_submissions'
    ).all() as any[];

    // A project stays listed after the teacher switches its assignment off
    // as long as hand-ins remain, so they can still be downloaded or deleted.
    const projects = allProjects.filter(p =>
      hasAssignmentInstructions(p.assignmentInstructions) || subs.some(s => s.projectId === p.id)
    );

    res.json(projects.map(p => {
      const rows = students.map(s => {
        const sub = subs.find(x => x.userId === s.id && x.projectId === p.id);
        return {
          userId: s.id,
          username: s.username,
          name: s.name,
          submitted: !!sub,
          submissionType: sub?.submissionType ?? null,
          updatedAt: sub?.updatedAt ?? null,
        };
      });
      return {
        projectId: p.id,
        projectTitle: p.title,
        buildingName: p.buildingName,
        submittedCount: rows.filter(r => r.submitted).length,
        studentCount: rows.length,
        students: rows,
      };
    }));
  });
}
