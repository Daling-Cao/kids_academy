import type { Express, Response } from 'express';
import bcrypt from 'bcryptjs';
import db from '../../src/db.ts';
import { type AuthRequest, authMiddleware, issueSession, revokeSessions } from '../auth.ts';
import { upload } from '../uploads.ts';

export function registerAccountRoutes(app: Express): void {
  // ─── File Upload (authenticated) ─────────────────────────────────
  app.post('/api/upload', authMiddleware, (req: AuthRequest, res: Response) => {
    upload.single('image')(req, res, (err) => {
      if (err) {
        res.status(400).json({ success: false, message: err.message });
        return;
      }
      if (!req.file) {
        res.status(400).json({ success: false, message: 'No file uploaded' });
        return;
      }
      const url = `/uploads/${req.file.filename}`;
      db.prepare('INSERT OR REPLACE INTO upload_owners (filename, userId) VALUES (?, ?)')
        .run(req.file.filename, req.user!.id);
      res.json({ success: true, url });
    });
  });

  // ─── Profile Update (authenticated) ──────────────────────────────
  app.put('/api/profile', authMiddleware, (req: AuthRequest, res: Response) => {
    const { name, avatar } = req.body;
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    try {
      db.prepare('UPDATE users SET name = ?, avatar = ? WHERE id = ?').run(name, avatar, userId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  app.get('/api/profile', authMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    try {
      const user = db.prepare('SELECT id, username, role, name, avatar FROM users WHERE id = ?').get(userId) as any;
      if (user) {
        if (req.user?.previewBy) user.isPreview = true;
        res.json({ success: true, user, expiresAt: (req.user?.exp || 0) * 1000 });
      } else {
        res.status(404).json({ success: false, message: 'User not found' });
      }
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // ─── Password Change (self-service, authenticated) ───────────────
  app.put('/api/profile/password', authMiddleware, (req: AuthRequest, res: Response) => {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    if (!newPassword || newPassword.length < 4) {
      res.status(400).json({ success: false, message: 'New password must be at least 4 characters.' });
      return;
    }

    const user = db.prepare('SELECT password FROM users WHERE id = ?').get(userId) as any;
    if (!user || !bcrypt.compareSync(currentPassword, user.password)) {
      res.status(400).json({ success: false, message: 'Current password is incorrect.' });
      return;
    }

    try {
      const hashedPassword = bcrypt.hashSync(newPassword, 10);
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashedPassword, userId);
      // Log out every other device; this browser gets a fresh session.
      revokeSessions(userId);
      const me = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(userId) as any;
      const expiresAt = issueSession(res, me, req.user?.previewBy);
      res.json({ success: true, expiresAt });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // ─── Page Tracking (authenticated) ───────────────────────────────
  // The SPA reports every route change so teachers can see where a
  // student last was ("最后停留的网页").
  app.post('/api/track/page', authMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    const pagePath = req.body?.path;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    if (typeof pagePath !== 'string' || !pagePath.startsWith('/') || pagePath.length > 300) {
      res.status(400).json({ success: false, message: 'Invalid path' });
      return;
    }
    db.prepare("UPDATE users SET lastPagePath = ?, lastPageAt = datetime('now') WHERE id = ?").run(pagePath, userId);
    res.json({ success: true });
  });
}
