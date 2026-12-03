import type { Express, Response } from 'express';
import path from 'path';
import fs from 'fs';
import db from '../../src/db.ts';
import { runHomeworkTests } from '../../src/lib/homeworkTests.ts';
import { canOpenProject, requireProjectOpen } from '../access.ts';
import { type AuthRequest, authMiddleware, studentSelfOnly, teacherOnly } from '../auth.ts';
import { homeworkDir } from '../config.ts';
import { HOMEWORK_COOLDOWN_MS, buildHomeworkStatus, parseSubmissionRow, pruneHomeworkFiles } from '../homework.ts';
import { homeworkUpload } from '../uploads.ts';

export function registerHomeworkRoutes(app: Express): void {
  // ─── Homework Routes ─────────────────────────────────────────────

  // Current homework state for a student (attempts, latest test result)
  app.get('/api/student/projects/:projectId/homework/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId } = req.params;
    const project = db.prepare('SELECT id, projectType FROM projects WHERE id = ?').get(projectId) as any;
    if (!project) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (!requireProjectOpen(req, res, project.id)) return;
    const status = buildHomeworkStatus(userId, project);
    const history = (db.prepare(
      'SELECT * FROM homework_submissions WHERE userId = ? AND projectId = ? ORDER BY createdAt DESC, id DESC LIMIT 20'
    ).all(userId, projectId) as any[]).map(parseSubmissionRow);
    res.json({ ...status, history });
  });

  // Hand in a homework file — the system tests it, then opens the article.
  //
  // Passing the tests awards one BlockCoin (once per project), on top of
  // whatever the finished lesson pays. Failing them still opens the article,
  // so the lesson can be completed for that normal reward either way.
  app.post('/api/student/projects/:projectId/homework', authMiddleware, (req: AuthRequest, res: Response) => {
    homeworkUpload.single('file')(req, res, (err) => {
      if (err) {
        res.status(400).json({ success: false, message: err.message });
        return;
      }
      if (!req.file) {
        res.status(400).json({ success: false, message: 'Keine Datei hochgeladen.' });
        return;
      }

      const cleanUp = () => { try { fs.unlinkSync(req.file!.path); } catch {} };
      const { projectId } = req.params;
      const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as any;

      if (!project) {
        cleanUp();
        res.status(404).json({ success: false, message: 'Projekt nicht gefunden.' });
        return;
      }
      if (!canOpenProject(req.user, project.id)) {
        cleanUp();
        res.status(403).json({ success: false, message: 'Diese Lektion ist noch gesperrt.' });
        return;
      }
      if (project.projectType !== 'homework') {
        cleanUp();
        res.status(400).json({ success: false, message: 'Dieses Projekt nimmt keine Hausaufgaben an.' });
        return;
      }

      // Multer already wrote the file, so the extension is re-checked here in
      // case the original name carried a second, disallowed extension.
      const originalName = path.basename(req.file.originalname).slice(0, 200);
      let run;
      try {
        run = runHomeworkTests(req.file.path, originalName, (() => {
          try { return JSON.parse(project.homeworkChecks || '[]'); } catch { return []; }
        })());
      } catch (testError: any) {
        cleanUp();
        res.status(500).json({ success: false, message: `Test fehlgeschlagen: ${testError.message}` });
        return;
      }

      // Teachers can try their own checks without it counting for anyone.
      if (req.user?.role === 'teacher') {
        cleanUp();
        res.json({ success: true, dryRun: true, ...run, coinAwarded: false });
        return;
      }

      const userId = req.user!.id;

      // Cheap brake against a script hammering the endpoint: real children do
      // not hand in twice within five seconds.
      const lastAttempt = db.prepare(`
        SELECT createdAt FROM homework_submissions
        WHERE userId = ? AND projectId = ? ORDER BY createdAt DESC, id DESC LIMIT 1
      `).get(userId, project.id) as any;
      if (lastAttempt) {
        // SQLite stores UTC without a zone marker.
        const age = Date.now() - new Date(lastAttempt.createdAt + 'Z').getTime();
        if (age >= 0 && age < HOMEWORK_COOLDOWN_MS) {
          cleanUp();
          res.status(429).json({ success: false, message: 'Einen Moment bitte — probiere es in ein paar Sekunden noch einmal.' });
          return;
        }
      }

      const info = db.prepare(`
        INSERT INTO homework_submissions (userId, projectId, fileName, storedName, fileSize, passed, score, total, results)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        userId, project.id, originalName, path.basename(req.file.filename), req.file.size,
        run.passed ? 1 : 0, run.score, run.total, JSON.stringify(run.results),
      );

      // Keep the history, drop the old files.
      pruneHomeworkFiles(userId, project.id);

      // One coin per project for handing something in — the automatic test
      // result does not gate the coin, only the article (which is already
      // open by the time we get here). Checking both refTypes covers rows
      // from before this was changed from pass-gated to submit-gated.
      let coinAwarded = false;
      const alreadyAwarded = db.prepare(
        "SELECT id FROM coin_transactions WHERE userId = ? AND refId = ? AND refType IN ('homework_submit', 'homework_pass')"
      ).get(userId, String(project.id));
      if (!alreadyAwarded) {
        db.prepare('INSERT INTO coin_transactions (userId, amount, reason, refType, refId) VALUES (?, ?, ?, ?, ?)')
          .run(userId, 1, 'Hausaufgabe abgegeben', 'homework_submit', String(project.id));
        db.prepare('UPDATE users SET coins = coins + 1 WHERE id = ?').run(userId);
        coinAwarded = true;
      }

      // Handing in starts the lesson, so the door stops looking untouched.
      const progress = db.prepare('SELECT state FROM user_progress WHERE userId = ? AND projectId = ?').get(userId, project.id) as any;
      if (!progress) {
        db.prepare('INSERT INTO user_progress (userId, projectId, state) VALUES (?, ?, ?)').run(userId, project.id, 'in-progress');
      } else if (progress.state === 'unlocked') {
        db.prepare('UPDATE user_progress SET state = ? WHERE userId = ? AND projectId = ?').run('in-progress', userId, project.id);
      }

      res.json({
        success: true,
        submissionId: info.lastInsertRowid,
        coinAwarded,
        ...run,
      });
    });
  });

  // Teacher: all hand-ins, newest first (optionally filtered)
  app.get('/api/homework/submissions', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId, onlyLatest } = req.query as Record<string, string>;
    const where: string[] = [];
    const params: any[] = [];
    if (projectId) { where.push('hs.projectId = ?'); params.push(projectId); }
    if (userId) { where.push('hs.userId = ?'); params.push(userId); }

    const rows = db.prepare(`
      SELECT hs.*, u.username AS studentUsername, u.name AS studentName, p.title AS projectTitle
      FROM homework_submissions hs
      JOIN users u ON u.id = hs.userId
      JOIN projects p ON p.id = hs.projectId
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY hs.createdAt DESC, hs.id DESC
      LIMIT 500
    `).all(...params) as any[];

    // "Latest per student and project" is what the overview table wants.
    const filtered = onlyLatest === '1'
      ? rows.filter((row, index) => rows.findIndex(r => r.userId === row.userId && r.projectId === row.projectId) === index)
      : rows;

    res.json(filtered.map(parseSubmissionRow));
  });

  // Download a hand-in (teacher, or the student who handed it in)
  app.get('/api/homework/submissions/:id/file', authMiddleware, (req: AuthRequest, res: Response) => {
    const row = db.prepare('SELECT * FROM homework_submissions WHERE id = ?').get(req.params.id) as any;
    if (!row) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (req.user?.role !== 'teacher' && req.user?.id !== row.userId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    // Superseded attempts keep their result but lose their file.
    if (!row.storedName) {
      res.status(410).json({ error: 'Diese Datei wurde durch eine neuere Abgabe ersetzt.' });
      return;
    }

    // storedName comes from multer, but resolve-and-verify anyway so a
    // tampered row can never escape the homework directory.
    const filePath = path.resolve(homeworkDir, row.storedName);
    if (!filePath.startsWith(homeworkDir + path.sep) || !fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Datei nicht mehr vorhanden' });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.download(filePath, row.fileName);
  });
}
