import type { Express, Response } from 'express';
import path from 'path';
import fs from 'fs';
import db from '../../src/db.ts';
import { type AuthRequest, authMiddleware, studentSelfOnly, teacherOnly } from '../auth.ts';
import { upload } from '../uploads.ts';

export function registerRewardsRoutes(app: Express): void {
  // ─── Rewards / Ranks / Coins Routes ──────────────────────────────

  // Get all ranks (any authenticated user)
  app.get('/api/ranks', authMiddleware, (_req: AuthRequest, res: Response) => {
    const ranks = db.prepare('SELECT * FROM ranks ORDER BY orderIndex ASC').all();
    res.json(ranks);
  });

  // Get student coins & rank info
  app.get('/api/student/coins/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { userId } = req.params;
    const user = db.prepare('SELECT coins FROM users WHERE id = ?').get(userId) as any;
    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }
    const coins = user.coins || 0;
    const ranks = db.prepare('SELECT * FROM ranks ORDER BY threshold ASC').all() as any[];

    // Find current rank (highest threshold <= coins)
    let currentRank = null;
    let nextRank = null;
    for (let i = 0; i < ranks.length; i++) {
      if (ranks[i].threshold <= coins) {
        currentRank = ranks[i];
        nextRank = ranks[i + 1] || null;
      }
    }

    // Progress toward next rank
    let progress = 1;
    if (currentRank && nextRank) {
      const rangeSize = nextRank.threshold - currentRank.threshold;
      progress = rangeSize > 0 ? (coins - currentRank.threshold) / rangeSize : 1;
    }

    res.json({ coins, rank: currentRank, nextRank, progress });
  });

  // Teacher: Create a new rank
  app.post('/api/ranks', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { name, icon, threshold } = req.body;
    if (!name || threshold == null) {
      res.status(400).json({ success: false, message: 'Name and threshold are required.' });
      return;
    }
    const maxOrder = db.prepare('SELECT MAX(orderIndex) as max FROM ranks').get() as { max: number };
    const orderIndex = (maxOrder.max || 0) + 1;
    const result = db.prepare('INSERT INTO ranks (name, icon, threshold, orderIndex) VALUES (?, ?, ?, ?)')
      .run(name, icon || '⭐', threshold, orderIndex);
    res.json({ success: true, id: result.lastInsertRowid });
  });

  // Teacher: Update a rank
  app.put('/api/ranks/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { name, icon, threshold } = req.body;
    db.prepare('UPDATE ranks SET name = ?, icon = ?, threshold = ? WHERE id = ?').run(name, icon, threshold, id);
    res.json({ success: true });
  });

  // Teacher: Delete a rank
  app.delete('/api/ranks/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    db.prepare('DELETE FROM ranks WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // Teacher: Manually adjust student coins
  app.post('/api/users/:id/coins', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { amount, reason } = req.body;
    if (amount == null || !reason) {
      res.status(400).json({ success: false, message: 'Amount and reason are required.' });
      return;
    }
    const intAmount = parseInt(amount, 10);
    if (isNaN(intAmount)) {
      res.status(400).json({ success: false, message: 'Amount must be a number.' });
      return;
    }
    db.prepare('INSERT INTO coin_transactions (userId, amount, reason, refType) VALUES (?, ?, ?, ?)')
      .run(id, intAmount, reason, 'teacher_manual');
    db.prepare('UPDATE users SET coins = MAX(0, coins + ?) WHERE id = ?').run(intAmount, id);
    const user = db.prepare('SELECT coins FROM users WHERE id = ?').get(id) as any;
    res.json({ success: true, coins: user?.coins || 0 });
  });

  // ─── Custom Emojis ───────────────────────────────────────────────
  app.get('/api/emojis', authMiddleware, (_req: AuthRequest, res: Response) => {
    const emojis = db.prepare('SELECT * FROM custom_emojis ORDER BY createdAt ASC').all();
    res.json(emojis);
  });

  app.post('/api/emojis', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    upload.single('image')(req, res, (err) => {
      if (err) {
        res.status(400).json({ success: false, message: err.message });
        return;
      }
      const { name, unicode } = req.body;
      if (!name || !name.trim()) {
        res.status(400).json({ success: false, message: 'Emoji name is required' });
        return;
      }
      if (req.file) {
        const url = `/uploads/${req.file.filename}`;
        const result = db.prepare('INSERT INTO custom_emojis (name, url, type) VALUES (?, ?, ?)').run(name.trim(), url, 'image') as any;
        res.json({ success: true, emoji: { id: result.lastInsertRowid, name: name.trim(), url, type: 'image' } });
      } else if (unicode && unicode.trim()) {
        const result = db.prepare('INSERT INTO custom_emojis (name, url, type) VALUES (?, ?, ?)').run(name.trim(), unicode.trim(), 'unicode') as any;
        res.json({ success: true, emoji: { id: result.lastInsertRowid, name: name.trim(), url: unicode.trim(), type: 'unicode' } });
      } else {
        res.status(400).json({ success: false, message: 'Either an image file or unicode emoji is required' });
      }
    });
  });

  app.delete('/api/emojis/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const emoji = db.prepare('SELECT url, type FROM custom_emojis WHERE id = ?').get(id) as any;
    if (emoji && emoji.type === 'image') {
      const filePath = path.resolve(process.cwd(), emoji.url.replace(/^\//, ''));
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    db.prepare('DELETE FROM custom_emojis WHERE id = ?').run(id);
    res.json({ success: true });
  });
}
