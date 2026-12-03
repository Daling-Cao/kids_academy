import type { Express, Response } from 'express';
import db from '../../src/db.ts';
import { type AuthRequest, authMiddleware, teacherOnly } from '../auth.ts';

export function registerBuildingsRoutes(app: Express): void {
  // ─── Buildings CRUD (Teacher) ────────────────────────────────────

  // Get all buildings
  app.get('/api/buildings', authMiddleware, (req: AuthRequest, res: Response) => {
    const buildings = db.prepare('SELECT * FROM buildings ORDER BY orderIndex ASC').all();
    res.json(buildings);
  });

  // Get single building
  app.get('/api/buildings/:id', authMiddleware, (req: AuthRequest, res: Response) => {
    const building = db.prepare('SELECT * FROM buildings WHERE id = ?').get(req.params.id);
    if (building) {
      res.json(building);
    } else {
      res.status(404).json({ error: 'Building not found' });
    }
  });

  // Get all buildings with visibility status for a student (Teacher)
  app.get('/api/users/:id/buildings', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const buildings = db.prepare(`
      SELECT b.*,
        COALESCE(ubv.isVisible, gbv.isVisible, 1) AS isVisible,
        gbv.isVisible AS groupVisible,
        ubv.isVisible IS NOT NULL AS isOverride
      FROM buildings b
      LEFT JOIN users u ON u.id = ?
      LEFT JOIN user_building_visibility ubv ON b.id = ubv.buildingId AND ubv.userId = u.id
      LEFT JOIN group_building_visibility gbv ON b.id = gbv.buildingId AND gbv.groupId = u.groupId
      ORDER BY b.orderIndex ASC
    `).all(id);
    res.json(buildings);
  });

  // Drop a student's own building setting so their group's setting applies again (Teacher)
  app.delete('/api/users/:id/buildings/:buildingId', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id, buildingId } = req.params;
    db.prepare('DELETE FROM user_building_visibility WHERE userId = ? AND buildingId = ?').run(id, buildingId);
    res.json({ success: true });
  });

  // Move a student into a group, or out of all groups with groupId = null (Teacher).
  // Their own building settings are cleared so the new group's settings apply.
  app.put('/api/users/:id/group', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const groupId = req.body.groupId == null || req.body.groupId === '' ? null : Number(req.body.groupId);
    if (groupId !== null && !db.prepare('SELECT 1 FROM student_groups WHERE id = ?').get(groupId)) {
      return res.status(400).json({ success: false, message: 'Group not found' });
    }
    db.transaction(() => {
      db.prepare('UPDATE users SET groupId = ? WHERE id = ? AND role = ?').run(groupId, id, 'student');
      db.prepare('DELETE FROM user_building_visibility WHERE userId = ?').run(id);
    })();
    res.json({ success: true });
  });
}
