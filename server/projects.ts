// Project helpers shared by several routes.

import db from '../src/db.ts';

export function cleanLessonDisplay(value: unknown): 'both' | 'interactive' | 'article' {
  return value === 'interactive' || value === 'article' ? value : 'both';
}

// Only accept a reference to a widget that actually exists; anything else
// (empty, garbage, a deleted widget) means "no interactive version".
export function cleanInteractiveWidgetId(value: unknown): number | null {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) return null;
  return db.prepare('SELECT id FROM widgets WHERE id = ?').get(id) ? id : null;
}

export function getLessonWidgetIds(): Set<number> {
  const rows = db.prepare("SELECT id FROM widgets WHERE kind = 'lesson'").all() as { id: number }[];
  return new Set(rows.map(r => Number(r.id)));
}

// Notify every student once when a project is released (unlocked). The
// refType/refId pair deduplicates, so re-locking and unlocking a project
// does not spam students with repeat announcements.
export function notifyStudentsProjectRelease(projectId: number | string): void {
  const already = db.prepare(
    "SELECT id FROM notifications WHERE refType = 'project_release' AND refId = ? LIMIT 1"
  ).get(String(projectId));
  if (already) return;

  const project = db.prepare(
    'SELECT p.title, b.name as buildingName FROM projects p LEFT JOIN buildings b ON p.buildingId = b.id WHERE p.id = ?'
  ).get(projectId) as any;
  if (!project) return;

  const content = `📚 Neue Lektion verfügbar: „${project.title}“${project.buildingName ? ` (${project.buildingName})` : ''}`;
  const students = db.prepare("SELECT id FROM users WHERE role = 'student' AND isPreview = 0").all() as any[];
  const insert = db.prepare(
    "INSERT INTO notifications (userId, type, content, refType, refId) VALUES (?, 'new_project', ?, 'project_release', ?)"
  );
  const insertAll = db.transaction(() => {
    for (const s of students) insert.run(s.id, content, String(projectId));
  });
  insertAll();
}
