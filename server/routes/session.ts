import type { Express, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import db from '../../src/db.ts';
import { type AuthRequest, authMiddleware, getCookie, issueSession, loginLimiter, teacherOnly } from '../auth.ts';
import { AUTH_COOKIE_NAME, JWT_SECRET, SESSION_COOKIE_OPTIONS } from '../config.ts';
import { deletePreviewStudents } from '../users.ts';

export function registerSessionRoutes(app: Express): void {
  // ─── Public Routes ──────────────────────────────────────────────

  app.post('/api/login', (req: Request, res: Response) => {
    const { username, password } = req.body;

    // Input validation — prevent crashes from missing/non-string inputs
    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      res.status(400).json({ success: false, message: 'Invalid credentials' });
      return;
    }

    const ip = req.ip || 'unknown';
    const retryAfter = loginLimiter.blockedFor(ip, username);
    if (retryAfter > 0) {
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({ success: false, message: 'Zu viele Versuche. Bitte warte ein paar Minuten.' });
      return;
    }

    const user = db.prepare('SELECT id, username, password, role, name, avatar, coins FROM users WHERE username = ?').get(username) as any;

    if (!user || !bcrypt.compareSync(password, user.password)) {
      loginLimiter.fail(ip, username);
      res.status(401).json({ success: false, message: 'Invalid credentials' });
      return;
    }
    loginLimiter.succeed(username);

    db.prepare("UPDATE users SET lastLoginAt = datetime('now') WHERE id = ?").run(user.id);

    const expiresAt = issueSession(res, user);
    // Older deployments exposed unsandboxed widgets below /uploads/widgets
    // with a 30-day immutable cache. Clear that legacy cache whenever a user
    // establishes a new session so cached active content cannot survive the
    // security migration. Browsers only honor this header on HTTPS origins.
    res.setHeader('Clear-Site-Data', '"cache"');

    res.json({
      success: true,
      user: { id: user.id, username: user.username, role: user.role, name: user.name, avatar: user.avatar, coins: user.coins || 0 },
      expiresAt,
    });
  });

  app.post('/api/logout', (req: Request, res: Response) => {
    // Logging out of a "test as student" session ends the preview: drop the
    // throwaway account instead of leaving it behind until the next preview.
    const token = getCookie(req, AUTH_COOKIE_NAME);
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET) as { id: number; previewBy?: number };
        if (decoded.previewBy) deletePreviewStudents(decoded.id);
      } catch {}
    }
    res.clearCookie(AUTH_COOKIE_NAME, {
      httpOnly: SESSION_COOKIE_OPTIONS.httpOnly,
      sameSite: SESSION_COOKIE_OPTIONS.sameSite,
      secure: SESSION_COOKIE_OPTIONS.secure,
      path: SESSION_COOKIE_OPTIONS.path,
    });
    res.json({ success: true });
  });

  // ─── Test as student (teacher preview) ───────────────────────────
  // A teacher switches into a fresh throwaway student account to test the
  // student view. Every start creates a new account (so the test begins with
  // zero progress) and deletes the previous one. The student session carries
  // `previewBy`, which is the only thing that allows switching back.
  app.post('/api/preview/start', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const teacherId = req.user!.id;
    let groupId: number | null = null;
    if (req.body.groupId !== undefined && req.body.groupId !== null && req.body.groupId !== '') {
      groupId = Number(req.body.groupId);
      if (!db.prepare('SELECT 1 FROM student_groups WHERE id = ?').get(groupId)) {
        return res.status(400).json({ success: false, message: 'Group not found' });
      }
    }

    deletePreviewStudents();
    const username = `vorschau-${crypto.randomBytes(4).toString('hex')}`;
    // Nobody knows this password, so the account can only be entered through
    // this route — never through the login form.
    const unusablePassword = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);
    const result = db.prepare(
      "INSERT INTO users (username, password, role, name, groupId, isPreview) VALUES (?, ?, 'student', ?, ?, 1)"
    ).run(username, unusablePassword, 'Test-Schüler', groupId);
    const student = { id: Number(result.lastInsertRowid), username, role: 'student' };

    const expiresAt = issueSession(res, student, teacherId);
    res.json({
      success: true,
      user: { ...student, name: 'Test-Schüler', avatar: null, coins: 0, isPreview: true },
      expiresAt,
    });
  });

  app.post('/api/preview/stop', authMiddleware, (req: AuthRequest, res: Response) => {
    const teacherId = req.user?.previewBy;
    if (!teacherId) return res.status(400).json({ success: false, message: 'Not a preview session' });
    const teacher = db.prepare(
      "SELECT id, username, role, name, avatar, coins FROM users WHERE id = ? AND role = 'teacher'"
    ).get(teacherId) as any;
    deletePreviewStudents(req.user!.id);
    if (!teacher) return res.status(403).json({ success: false, message: 'Teacher account not found' });

    const expiresAt = issueSession(res, teacher);
    res.json({ success: true, user: { ...teacher, coins: teacher.coins || 0 }, expiresAt });
  });
}
