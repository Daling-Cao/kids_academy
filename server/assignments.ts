// Free-form assignments (screenshot / URL / text).

import path from 'path';
import fs from 'fs';
import db from '../src/db.ts';
import { uploadsDir } from './config.ts';
import { sanitizeHtml } from './sanitize.ts';

export function parseAssignmentRow(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    submissionType: row.submissionType,
    content: row.content,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.studentName !== undefined ? { studentName: row.studentName } : {}),
    ...(row.studentUsername !== undefined ? { studentUsername: row.studentUsername } : {}),
    ...(row.projectTitle !== undefined ? { projectTitle: row.projectTitle } : {}),
  };
}

// Quill leaves markup like <p><br></p> behind when the editor is cleared, so
// "has instructions" has to look at the content, not at string emptiness.
export function hasAssignmentInstructions(html: string | null | undefined): boolean {
  if (!html) return false;
  if (/<img\b/i.test(html)) return true;
  return html.replace(/<[^>]*>/g, '').replace(/&nbsp;|\s/g, '').length > 0;
}

// Sanitized instructions, or '' when the editor was effectively cleared — an
// empty value is what switches the assignment off for a project.
export function cleanAssignmentInstructions(html: string | null | undefined): string {
  const clean = sanitizeHtml(html || '');
  return hasAssignmentInstructions(clean) ? clean : '';
}

export function uploadFilenameFromUrl(url: string): string | null {
  const m = /^\/uploads\/([A-Za-z0-9._-]+)$/.exec(url);
  return m ? m[1] : null;
}

// Delete the screenshot behind an assignment hand-in from disk — but only if
// the student uploaded it themselves and no other hand-in still points at it.
// Call this AFTER the submission row has been changed or removed.
export function removeAssignmentImage(content: string, ownerId: number): void {
  const filename = uploadFilenameFromUrl(content);
  if (!filename) return;
  const owner = db.prepare('SELECT userId FROM upload_owners WHERE filename = ?').get(filename) as any;
  if (!owner || owner.userId !== ownerId) return;
  if (db.prepare('SELECT id FROM assignment_submissions WHERE content = ? LIMIT 1').get(content)) return;

  const filePath = path.resolve(uploadsDir, filename);
  if (filePath.startsWith(uploadsDir + path.sep)) {
    try { fs.unlinkSync(filePath); } catch {}
  }
  db.prepare('DELETE FROM upload_owners WHERE filename = ?').run(filename);
}

// Deleting a project or a student cascades the rows, which would otherwise
// leave their screenshots on disk forever.
export function deleteAssignmentFilesFor(where: 'projectId' | 'userId', id: number | string): void {
  const rows = db.prepare(
    `SELECT userId, content FROM assignment_submissions WHERE ${where} = ? AND submissionType = 'image'`
  ).all(id) as any[];
  db.prepare(`DELETE FROM assignment_submissions WHERE ${where} = ?`).run(id);
  for (const row of rows) removeAssignmentImage(row.content, row.userId);
}
