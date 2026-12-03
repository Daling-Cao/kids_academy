import type { Express, Response } from 'express';
import bcrypt from 'bcryptjs';
import db from '../../src/db.ts';
import { deleteAssignmentFilesFor } from '../assignments.ts';
import { type AuthRequest, authMiddleware, teacherOnly } from '../auth.ts';
import { deleteHomeworkFilesFor } from '../homework.ts';
import { describePagePath } from '../users.ts';

export function registerUsersRoutes(app: Express): void {
  // ─── Teacher Routes (authenticated + teacher only) ───────────────

  // Get all students
  app.get('/api/users', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const users = db.prepare(
      'SELECT id, username, role, name, avatar, coins, groupId, lastLoginAt, lastPagePath, lastPageAt FROM users WHERE role = ? AND isPreview = 0'
    ).all('student') as any[];
    users.forEach(u => { u.lastPageLabel = describePagePath(u.lastPagePath); });
    res.json(users);
  });

  // Add new student
  app.post('/api/users', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { username, password } = req.body;
    try {
      const hashedPassword = bcrypt.hashSync(password, 10);
      const result = db.prepare('INSERT INTO users (username, password, role) VALUES (?, ?, ?)')
        .run(username, hashedPassword, 'student');
      res.json({ success: true, id: result.lastInsertRowid });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // Update student
  app.put('/api/users/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { username, password } = req.body;
    try {
      if (username && password) {
        const hashedPassword = bcrypt.hashSync(password, 10);
        db.prepare('UPDATE users SET username = ?, password = ?, tokenVersion = tokenVersion + 1 WHERE id = ? AND role = ?')
          .run(username, hashedPassword, id, 'student');
      } else if (password) {
        // A new password set by the teacher logs the student out everywhere.
        const hashedPassword = bcrypt.hashSync(password, 10);
        db.prepare('UPDATE users SET password = ?, tokenVersion = tokenVersion + 1 WHERE id = ? AND role = ?')
          .run(hashedPassword, id, 'student');
      } else if (username) {
        db.prepare('UPDATE users SET username = ? WHERE id = ? AND role = ?')
          .run(username, id, 'student');
      }
      res.json({ success: true });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // Delete student
  app.delete('/api/users/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    // The submission rows cascade, but their files on disk would not.
    deleteHomeworkFilesFor('userId', id);
    deleteAssignmentFilesFor('userId', id);
    db.prepare('DELETE FROM users WHERE id = ? AND role = ?').run(id, 'student');
    res.json({ success: true });
  });

  // Get student progress (Teacher)
  app.get('/api/users/:id/progress', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const progress = db.prepare(`
      SELECT p.id as projectId, p.title, p.buildingId, b.name as buildingName, up.state 
      FROM projects p 
      LEFT JOIN buildings b ON p.buildingId = b.id
      LEFT JOIN user_progress up ON p.id = up.projectId AND up.userId = ?
      ORDER BY p.buildingId ASC, p.orderIndex ASC
    `).all(id);
    res.json(progress);
  });

  // Update student progress (Teacher)
  app.put('/api/users/:id/progress/:projectId', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id, projectId } = req.params;
    const { state } = req.body;

    if (state === 'locked') {
      db.prepare('DELETE FROM user_progress WHERE userId = ? AND projectId = ?').run(id, projectId);
    } else {
      const existing = db.prepare('SELECT * FROM user_progress WHERE userId = ? AND projectId = ?').get(id, projectId);
      if (existing) {
        db.prepare('UPDATE user_progress SET state = ? WHERE userId = ? AND projectId = ?').run(state, id, projectId);
      } else {
        db.prepare('INSERT INTO user_progress (userId, projectId, state) VALUES (?, ?, ?)').run(id, projectId, state);
      }
    }
    res.json({ success: true });
  });
}
