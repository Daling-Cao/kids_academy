import type { Express, Response } from 'express';
import db from '../../src/db.ts';
import { type AuthRequest, authMiddleware, teacherOnly } from '../auth.ts';

export function registerGroupsRoutes(app: Express): void {
  // ─── Student Groups (Teacher) ────────────────────────────────────

  app.get('/api/groups', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const groups = db.prepare(`
      SELECT g.id, g.name, COUNT(u.id) AS memberCount
      FROM student_groups g
      LEFT JOIN users u ON u.groupId = g.id AND u.role = 'student' AND u.isPreview = 0
      GROUP BY g.id
      ORDER BY g.name COLLATE NOCASE ASC
    `).all();
    res.json(groups);
  });

  app.post('/api/groups', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Name is required' });
    const result = db.prepare('INSERT INTO student_groups (name) VALUES (?)').run(name);
    res.json({ success: true, id: result.lastInsertRowid });
  });

  app.put('/api/groups/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Name is required' });
    db.prepare('UPDATE student_groups SET name = ? WHERE id = ?').run(name, req.params.id);
    res.json({ success: true });
  });

  // Members fall back to "no group"; the group's building settings go with it.
  app.delete('/api/groups/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    db.transaction(() => {
      db.prepare('UPDATE users SET groupId = NULL WHERE groupId = ?').run(id);
      db.prepare('DELETE FROM group_building_visibility WHERE groupId = ?').run(id);
      db.prepare('DELETE FROM student_groups WHERE id = ?').run(id);
    })();
    res.json({ success: true });
  });

  app.get('/api/groups/:id/buildings', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const buildings = db.prepare(`
      SELECT b.*, COALESCE(gbv.isVisible, 1) AS isVisible
      FROM buildings b
      LEFT JOIN group_building_visibility gbv ON b.id = gbv.buildingId AND gbv.groupId = ?
      ORDER BY b.orderIndex ASC
    `).all(req.params.id);
    res.json(buildings);
  });

  // Show/hide a building for the whole group. Members' own settings for this
  // building are cleared, so the change reaches every member.
  app.put('/api/groups/:id/buildings/:buildingId', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id, buildingId } = req.params;
    const isVisible = req.body.isVisible ? 1 : 0;
    db.transaction(() => {
      db.prepare(`
        INSERT INTO group_building_visibility (groupId, buildingId, isVisible) VALUES (?, ?, ?)
        ON CONFLICT(groupId, buildingId) DO UPDATE SET isVisible = excluded.isVisible
      `).run(id, buildingId, isVisible);
      db.prepare(`
        DELETE FROM user_building_visibility
        WHERE buildingId = ? AND userId IN (SELECT id FROM users WHERE groupId = ?)
      `).run(buildingId, id);
    })();
    res.json({ success: true });
  });

  // Update building visibility for a student (Teacher)
  app.put('/api/users/:id/buildings/:buildingId', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id, buildingId } = req.params;
    const { isVisible } = req.body;

    const existing = db.prepare('SELECT * FROM user_building_visibility WHERE userId = ? AND buildingId = ?').get(id, buildingId);
    if (existing) {
      db.prepare('UPDATE user_building_visibility SET isVisible = ? WHERE userId = ? AND buildingId = ?').run(isVisible ? 1 : 0, id, buildingId);
    } else {
      db.prepare('INSERT INTO user_building_visibility (userId, buildingId, isVisible) VALUES (?, ?, ?)').run(id, buildingId, isVisible ? 1 : 0);
    }
    res.json({ success: true });
  });

  // Add new building
  app.post('/api/buildings', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { name, description, coverImage } = req.body;
    const maxOrder = db.prepare('SELECT MAX(orderIndex) as max FROM buildings').get() as { max: number };
    const orderIndex = (maxOrder.max || 0) + 1;

    const result = db.prepare('INSERT INTO buildings (name, description, coverImage, orderIndex) VALUES (?, ?, ?, ?)')
      .run(name, description, coverImage, orderIndex);

    res.json({ success: true, id: result.lastInsertRowid });
  });

  // Update building
  app.put('/api/buildings/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { name, description, coverImage } = req.body;
    db.prepare('UPDATE buildings SET name = ?, description = ?, coverImage = ? WHERE id = ?')
      .run(name, description, coverImage, id);
    res.json({ success: true });
  });

  // Delete building (cascade delete handled by FK constraints)
  app.delete('/api/buildings/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    // Cascade delete: projects and their progress are automatically deleted by FK ON DELETE CASCADE
    // Also clean up building visibility records
    db.prepare('DELETE FROM user_building_visibility WHERE buildingId = ?').run(id);
    db.prepare('DELETE FROM group_building_visibility WHERE buildingId = ?').run(id);
    db.prepare('DELETE FROM buildings WHERE id = ?').run(id);
    res.json({ success: true });
  });
}
