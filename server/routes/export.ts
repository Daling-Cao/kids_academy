import type { Express, Response } from 'express';
import AdmZip from 'adm-zip';
import db from '../../src/db.ts';
import { buildLessonExport, hasActiveInteractiveVersion, safeFileName } from '../../src/lib/lessonExport.ts';
import { type AuthRequest, authMiddleware, teacherOnly } from '../auth.ts';
import { readUploadFile } from '../config.ts';
import { getLessonWidgetIds } from '../projects.ts';

export function registerExportRoutes(app: Express): void {
  // ─── Lesson export (Teacher) ─────────────────────────────────────
  // Download a lesson as an Obsidian note: <Title>/<Title>.md + images/ (+ files/).
  // A building export puts one such folder per lesson into a single zip.

  const exportProjectRow = (projectId: number | string) => {
    const project = db.prepare('SELECT p.*, b.name as buildingName FROM projects p LEFT JOIN buildings b ON p.buildingId = b.id WHERE p.id = ?').get(projectId) as any;
    if (!project) return null;
    try { project.tags = JSON.parse(project.tags); } catch { project.tags = []; }
    const segments = db.prepare('SELECT title, content, quizzes, isPublished FROM project_segments WHERE projectId = ? ORDER BY orderIndex ASC').all(project.id) as any[];
    return buildLessonExport(project, segments, readUploadFile);
  };

  const sendZip = (res: Response, zip: AdmZip, fileName: string) => {
    res.attachment(`${fileName}.zip`);
    res.type('application/zip');
    res.send(zip.toBuffer());
  };

  app.get('/api/projects/:id/export', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const lesson = exportProjectRow(req.params.id);
    if (!lesson) {
      res.status(404).json({ success: false, message: 'Projekt nicht gefunden' });
      return;
    }
    const zip = new AdmZip();
    for (const file of lesson.files) zip.addFile(`${lesson.folderName}/${file.path}`, file.data);
    addWarnings(zip, lesson.warnings);
    sendZip(res, zip, lesson.folderName);
  });

  // Adds one numbered folder per lesson ("01 Title/…") under `prefix`; returns
  // the warnings, each labelled with its folder.
  const addLessonsToZip = (zip: AdmZip, projectIds: number[], prefix = ''): string[] => {
    const used = new Set<string>();
    const warnings: string[] = [];
    projectIds.forEach((pid, index) => {
      const lesson = exportProjectRow(pid);
      if (!lesson) return;
      // Number the folders so they sort in course order.
      const base = `${String(index + 1).padStart(2, '0')} ${lesson.folderName}`;
      let folder = base;
      for (let i = 2; used.has(folder.toLowerCase()); i++) folder = `${base} (${i})`;
      used.add(folder.toLowerCase());
      for (const file of lesson.files) zip.addFile(`${prefix}${folder}/${file.path}`, file.data);
      warnings.push(...lesson.warnings.map(w => `${prefix}${folder}: ${w}`));
    });
    return warnings;
  };

  const addWarnings = (zip: AdmZip, warnings: string[]) => {
    if (warnings.length) zip.addFile('WARNUNGEN.txt', Buffer.from(warnings.join('\n') + '\n', 'utf8'));
  };

  app.get('/api/buildings/:id/export', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const building = db.prepare('SELECT * FROM buildings WHERE id = ?').get(req.params.id) as any;
    if (!building) {
      res.status(404).json({ success: false, message: 'Gebäude nicht gefunden' });
      return;
    }
    const projectIds = (db.prepare('SELECT id FROM projects WHERE buildingId = ? ORDER BY orderIndex ASC, id ASC').all(building.id) as any[]).map(r => r.id);
    const zip = new AdmZip();
    addWarnings(zip, addLessonsToZip(zip, projectIds));
    sendZip(res, zip, safeFileName(building.name, `Gebaeude-${building.id}`));
  });

  // Every lesson without an active interactive version, from all buildings:
  // <Building>/<NN Title>/<Title>.md + images/.
  app.get('/api/export/non-interactive', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const lessonWidgetIds = getLessonWidgetIds();
    const rows = db.prepare(`
      SELECT p.id, p.buildingId, p.interactiveWidgetId, p.lessonDisplay, b.name AS buildingName
      FROM projects p LEFT JOIN buildings b ON p.buildingId = b.id
      ORDER BY COALESCE(b.orderIndex, 999999) ASC, p.buildingId ASC, p.orderIndex ASC, p.id ASC
    `).all() as any[];
    const targets = rows.filter(r => !hasActiveInteractiveVersion(r, lessonWidgetIds));
    if (!targets.length) {
      res.status(404).json({ success: false, message: 'Keine nicht-interaktiven Lektionen gefunden.' });
      return;
    }

    const byBuilding = new Map<number, { name: string; ids: number[] }>();
    for (const r of targets) {
      const group = byBuilding.get(r.buildingId) || { name: r.buildingName || `Gebaeude-${r.buildingId}`, ids: [] };
      group.ids.push(r.id);
      byBuilding.set(r.buildingId, group);
    }

    const zip = new AdmZip();
    const usedBuildings = new Set<string>();
    const warnings: string[] = [];
    for (const [buildingId, group] of byBuilding) {
      const base = safeFileName(group.name, `Gebaeude-${buildingId}`);
      let folder = base;
      for (let i = 2; usedBuildings.has(folder.toLowerCase()); i++) folder = `${base} (${i})`;
      usedBuildings.add(folder.toLowerCase());
      warnings.push(...addLessonsToZip(zip, group.ids, `${folder}/`));
    }
    addWarnings(zip, warnings);
    sendZip(res, zip, 'Nicht-interaktive Lektionen');
  });
}
