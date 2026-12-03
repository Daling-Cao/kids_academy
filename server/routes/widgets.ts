import type { Express, Response } from 'express';
import path from 'path';
import fs from 'fs';
import db from '../../src/db.ts';
import { type AuthRequest, authMiddleware, teacherOnly } from '../auth.ts';
import { widgetsDir } from '../config.ts';
import { installWidgetFiles, widgetUpload } from '../uploads.ts';

export function registerWidgetsRoutes(app: Express): void {
  // ─── Widget Routes ───────────────────────────────────────────────

  // List widgets (students and teachers can browse the tool library).
  // ?kind=lesson lists the interactive lesson versions instead — teachers only,
  // students reach those through their project.
  app.get('/api/widgets', authMiddleware, (req: AuthRequest, res: Response) => {
    const kind = req.query.kind === 'lesson' ? 'lesson' : 'tool';
    if (kind === 'lesson' && req.user?.role !== 'teacher') return res.status(403).json({ error: 'Forbidden' });
    const widgets = db.prepare('SELECT * FROM widgets WHERE kind = ? ORDER BY createdAt DESC').all(kind);
    res.json(widgets);
  });

  // Get single widget
  app.get('/api/widgets/:id', authMiddleware, (req: AuthRequest, res: Response) => {
    const widget = db.prepare('SELECT * FROM widgets WHERE id = ?').get(req.params.id);
    if (!widget) return res.status(404).json({ error: 'Not found' });
    res.json(widget);
  });

  // Upload a widget (teacher only) — accepts a zip archive or a single HTML file
  app.post('/api/widgets', authMiddleware, teacherOnly, widgetUpload.single('file'), (req: AuthRequest, res: Response) => {
    const { name, description } = req.body;
    if (!name || !req.file) return res.status(400).json({ error: 'name and file are required' });
    const kind = req.body.kind === 'lesson' ? 'lesson' : 'tool';

    const widgetRecord = db.prepare(
      'INSERT INTO widgets (name, description, entryFile, kind) VALUES (?, ?, ?, ?)'
    ).run(name.trim(), (description || '').trim(), 'index.html', kind);
    const widgetId = widgetRecord.lastInsertRowid;

    const widgetFolder = path.join(widgetsDir, String(widgetId));
    fs.mkdirSync(widgetFolder, { recursive: true });

    const tmpPath = req.file.path;
    try {
      const entryFile = installWidgetFiles(tmpPath, req.file.originalname, widgetFolder);
      fs.unlinkSync(tmpPath);
      db.prepare('UPDATE widgets SET entryFile = ? WHERE id = ?').run(entryFile, widgetId);

      const widget = db.prepare('SELECT * FROM widgets WHERE id = ?').get(widgetId);
      res.json({ success: true, widget });
    } catch (err: any) {
      // Clean up on failure
      try { fs.rmSync(widgetFolder, { recursive: true, force: true }); } catch {}
      try { fs.unlinkSync(tmpPath); } catch {}
      db.prepare('DELETE FROM widgets WHERE id = ?').run(widgetId);
      res.status(500).json({ error: err.message });
    }
  });

  // Replace the files of an existing widget (teacher only). The widget keeps its
  // id, so every project pointing at it picks up the new version.
  app.put('/api/widgets/:id/file', authMiddleware, teacherOnly, widgetUpload.single('file'), (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    if (!req.file) return res.status(400).json({ error: 'file is required' });
    const tmpPath = req.file.path;
    const widget = db.prepare('SELECT id FROM widgets WHERE id = ?').get(id);
    if (!widget) {
      try { fs.unlinkSync(tmpPath); } catch {}
      return res.status(404).json({ error: 'Not found' });
    }

    const widgetFolder = path.join(widgetsDir, String(id));
    const stagingFolder = `${widgetFolder}.new`;
    try {
      fs.rmSync(stagingFolder, { recursive: true, force: true });
      fs.mkdirSync(stagingFolder, { recursive: true });
      // Only swap once the new files extracted cleanly, so a broken zip never
      // destroys the version that is currently live.
      const entryFile = installWidgetFiles(tmpPath, req.file.originalname, stagingFolder);
      fs.rmSync(widgetFolder, { recursive: true, force: true });
      fs.renameSync(stagingFolder, widgetFolder);
      db.prepare('UPDATE widgets SET entryFile = ? WHERE id = ?').run(entryFile, id);
      res.json({ success: true, widget: db.prepare('SELECT * FROM widgets WHERE id = ?').get(id) });
    } catch (err: any) {
      try { fs.rmSync(stagingFolder, { recursive: true, force: true }); } catch {}
      res.status(500).json({ error: err.message });
    } finally {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  });

  // Interactive lesson versions with the projects that use them (teacher only).
  app.get('/api/interactive-lessons', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const widgets = db.prepare("SELECT * FROM widgets WHERE kind = 'lesson' ORDER BY createdAt DESC, id DESC").all() as any[];
    const usage = db.prepare('SELECT id, title, interactiveWidgetId FROM projects WHERE interactiveWidgetId IS NOT NULL').all() as any[];
    res.json(widgets.map(w => ({
      ...w,
      projects: usage.filter(p => p.interactiveWidgetId === w.id).map(p => ({ id: p.id, title: p.title })),
    })));
  });

  const deleteWidgetById = (id: string): boolean => {
    const widget = db.prepare('SELECT id FROM widgets WHERE id = ?').get(id);
    if (!widget) return false;
    try { fs.rmSync(path.join(widgetsDir, String(id)), { recursive: true, force: true }); } catch {}
    db.prepare('UPDATE projects SET interactiveWidgetId = NULL WHERE interactiveWidgetId = ?').run(id);
    db.prepare('DELETE FROM widgets WHERE id = ?').run(id);
    return true;
  };

  // Delete a widget (teacher only)
  app.delete('/api/widgets/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    if (!deleteWidgetById(req.params.id)) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  });

  // Delete several interactive lesson versions at once (teacher only).
  // Restricted to kind 'lesson' so a bad id list can never wipe the tool library.
  app.post('/api/interactive-lessons/delete', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const ids: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    let deleted = 0;
    for (const raw of ids) {
      const id = Number(raw);
      if (!Number.isInteger(id)) continue;
      const row = db.prepare("SELECT id FROM widgets WHERE id = ? AND kind = 'lesson'").get(id);
      if (row && deleteWidgetById(String(id))) deleted++;
    }
    res.json({ success: true, deleted });
  });
}
