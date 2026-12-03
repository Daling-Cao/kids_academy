import type { Express, Response } from 'express';
import db from '../../src/db.ts';
import { type AuthRequest, authMiddleware, teacherOnly } from '../auth.ts';
import { sanitizeHtml } from '../sanitize.ts';

export function registerMessagesRoutes(app: Express): void {
  // ─── Notification Routes ─────────────────────────────────────────

  // Student: get own notifications (course announcements etc.)
  app.get('/api/notifications/mine', authMiddleware, (req: AuthRequest, res: Response) => {
    const rows = db.prepare(
      'SELECT id, type, content, refType, refId, isRead, createdAt FROM notifications WHERE userId = ? ORDER BY createdAt DESC LIMIT 50'
    ).all(req.user?.id);
    res.json(rows);
  });

  // Student: mark all own notifications as read
  app.put('/api/notifications/read-all', authMiddleware, (req: AuthRequest, res: Response) => {
    db.prepare('UPDATE notifications SET isRead = 1 WHERE userId = ?').run(req.user?.id);
    res.json({ success: true });
  });

  // ─── Messaging Routes ─────────────────────────────────────────────

  // Student: send a message to the teacher
  app.post('/api/messages', authMiddleware, (req: AuthRequest, res: Response) => {
    const { content } = req.body;
    const fromUserId = req.user?.id;
    if (!fromUserId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    if (!content || typeof content !== 'string' || content.trim().length === 0) {
      res.status(400).json({ success: false, message: 'Message cannot be empty.' });
      return;
    }
    if (content.length > 1000) {
      res.status(400).json({ success: false, message: 'Message too long (max 1000 characters).' });
      return;
    }
    try {
      const sanitizedContent = sanitizeHtml(content.trim());
      const result = db.prepare('INSERT INTO messages (fromUserId, content) VALUES (?, ?)').run(fromUserId, sanitizedContent);
      res.json({ success: true, id: result.lastInsertRowid });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // Teacher: get all messages with sender info
  app.get('/api/messages', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const messages = db.prepare(`
      SELECT m.id, m.content, m.createdAt, m.isRead, m.reply, m.repliedAt,
             u.id as fromUserId, u.username as fromUsername, u.name as fromName, u.avatar as fromAvatar
      FROM messages m
      JOIN users u ON m.fromUserId = u.id
      ORDER BY m.createdAt DESC
    `).all();
    res.json(messages);
  });

  // Teacher: reply to a message
  app.put('/api/messages/:id/reply', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { reply } = req.body;
    if (!reply || typeof reply !== 'string' || reply.trim().length === 0) {
      res.status(400).json({ success: false, message: 'Reply cannot be empty.' });
      return;
    }
    const sanitizedReply = sanitizeHtml(reply.trim());
    db.prepare('UPDATE messages SET reply = ?, repliedAt = datetime(\'now\'), isRead = 1 WHERE id = ?').run(sanitizedReply, id);
    res.json({ success: true });
  });

  // Teacher: mark message as read
  app.put('/api/messages/:id/read', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    db.prepare('UPDATE messages SET isRead = 1 WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // Teacher: delete a message
  app.delete('/api/messages/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    db.prepare('DELETE FROM messages WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // Student: get own messages and teacher replies
  app.get('/api/messages/mine', authMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    const messages = db.prepare(
      'SELECT id, content, createdAt, reply, repliedAt FROM messages WHERE fromUserId = ? ORDER BY createdAt DESC'
    ).all(userId);
    res.json(messages);
  });
}
