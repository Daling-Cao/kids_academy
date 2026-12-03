// Sessions and the middlewares that guard routes.

import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import db from '../src/db.ts';
import { createLoginLimiter } from '../src/lib/loginLimiter.ts';
import { AUTH_COOKIE_NAME, JWT_SECRET, SESSION_COOKIE_OPTIONS, SESSION_DURATION_SECONDS } from './config.ts';

// ─── Auth middleware ────────────────────────────────────────────────
export interface AuthRequest extends Request {
  // previewBy: set only on a teacher's "test as student" session — the id of
  // the teacher who may switch back without logging in again.
  user?: { id: number; username: string; role: string; exp?: number; previewBy?: number };
}

export function getCookie(req: Request, name: string): string | undefined {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return undefined;

  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function authMiddleware(req: AuthRequest, res: Response, next: NextFunction): void {
  const token = getCookie(req, AUTH_COOKIE_NAME);
  if (!token) {
    res.status(401).json({ success: false, message: 'No session cookie provided' });
    return;
  }

  const session = readSession(token);
  if (!session) {
    res.status(401).json({ success: false, message: 'Invalid token' });
    return;
  }
  req.user = session;
  next();
}

// A signed session that still belongs to an existing account in its current
// state: deleted accounts, and sessions issued before a password or account
// change (tokenVersion), are refused. The role is always taken from the
// database, so a changed role applies at once.
export function readSession(token: string | undefined): AuthRequest['user'] | null {
  if (!token) return null;
  let decoded: { id: number; username: string; role: string; exp?: number; previewBy?: number; tv?: number };
  try {
    decoded = jwt.verify(token, JWT_SECRET!) as typeof decoded;
  } catch {
    return null;
  }
  const row = db.prepare('SELECT role, tokenVersion FROM users WHERE id = ?').get(decoded.id) as { role: string; tokenVersion: number } | undefined;
  if (!row || row.tokenVersion !== (decoded.tv ?? 0)) return null;
  if (decoded.previewBy) {
    // A preview session lives only as long as the teacher who started it.
    const teacher = db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'teacher'").get(decoded.previewBy);
    if (!teacher) return null;
  }
  return { id: decoded.id, username: decoded.username, role: row.role, exp: decoded.exp, previewBy: decoded.previewBy };
}

// Cheap check used before reading a large request body.
export function isTeacherSession(req: Request): boolean {
  const user = readSession(getCookie(req, AUTH_COOKIE_NAME));
  return !!user && user.role === 'teacher' && !user.previewBy;
}

export function teacherOnly(req: AuthRequest, res: Response, next: NextFunction): void {
  // A "test as student" session is never a teacher session, even if a
  // future change gave it the teacher role.
  if (req.user?.role !== 'teacher' || req.user?.previewBy) {
    res.status(403).json({ success: false, message: 'Teacher access only' });
    return;
  }
  next();
}

export function studentSelfOnly(req: AuthRequest, res: Response, next: NextFunction): void {
  const targetUserId = req.params.userId ?? req.body?.userId;
  const isTeacher = req.user?.role === 'teacher' && !req.user?.previewBy;
  if (!isTeacher) {
    const given = targetUserId !== undefined && targetUserId !== null && targetUserId !== '';
    if (given && String(req.user?.id) !== String(targetUserId)) {
      res.status(403).json({ success: false, message: 'Forbidden: You can only access your own data' });
      return;
    }
    // A student always acts as themselves: the handlers read body.userId, so
    // it is set from the session, never left to what the request says.
    if (req.body && typeof req.body === 'object') req.body.userId = req.user!.id;
  }
  next();
}

export const loginLimiter = createLoginLimiter();

// Ends every session of a user that was issued before now (see tokenVersion).
export function revokeSessions(userId: number | string): void {
  db.prepare('UPDATE users SET tokenVersion = tokenVersion + 1 WHERE id = ?').run(userId);
}

// Signs a session for `user` and sets it as the auth cookie; returns expiresAt.
export function issueSession(res: Response, user: { id: number; username: string; role: string }, previewBy?: number): number {
  const row = db.prepare('SELECT tokenVersion FROM users WHERE id = ?').get(user.id) as { tokenVersion: number } | undefined;
  const claims: Record<string, unknown> = { id: user.id, username: user.username, role: user.role, tv: row?.tokenVersion ?? 0 };
  if (previewBy) claims.previewBy = previewBy;
  const token = jwt.sign(claims, JWT_SECRET!, { expiresIn: SESSION_DURATION_SECONDS });
  res.cookie(AUTH_COOKIE_NAME, token, SESSION_COOKIE_OPTIONS);
  return Date.now() + SESSION_DURATION_SECONDS * 1000;
}

export const isRealTeacher = (user: AuthRequest['user']) => user?.role === 'teacher' && !user?.previewBy;
