// User helpers shared by several routes.

import db from '../src/db.ts';
import { deleteAssignmentFilesFor } from './assignments.ts';
import { deleteHomeworkFilesFor } from './homework.ts';

// Removes throwaway preview students together with everything they created.
// Rows cascade with the user; files on disk have to be removed explicitly.
export function deletePreviewStudents(onlyId?: number): void {
  const rows = (onlyId
    ? db.prepare('SELECT id FROM users WHERE id = ? AND isPreview = 1').all(onlyId)
    : db.prepare('SELECT id FROM users WHERE isPreview = 1').all()) as { id: number }[];
  for (const { id } of rows) {
    deleteHomeworkFilesFor('userId', id);
    deleteAssignmentFilesFor('userId', id);
    db.prepare('DELETE FROM users WHERE id = ? AND isPreview = 1').run(id);
  }
}

// Turn a stored SPA path into a human-readable label for the teacher UI,
// resolving building/project ids to their current names.
export function describePagePath(pagePath: string | null): string | null {
  if (!pagePath) return null;
  if (pagePath === '/' || pagePath === '/dashboard') return 'Campus';
  const building = pagePath.match(/^\/building\/(\d+)/);
  if (building) {
    const b = db.prepare('SELECT name FROM buildings WHERE id = ?').get(building[1]) as any;
    return b ? `Gebäude: ${b.name}` : 'Gebäude';
  }
  const classroom = pagePath.match(/^\/classroom\/(\d+)/);
  if (classroom) {
    const p = db.prepare('SELECT title FROM projects WHERE id = ?').get(classroom[1]) as any;
    return p ? `Klassenzimmer: ${p.title}` : 'Klassenzimmer';
  }
  if (pagePath.startsWith('/widgets') || pagePath.startsWith('/widget-open')) return 'Werkzeugbibliothek';
  return pagePath;
}
