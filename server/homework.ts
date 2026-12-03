// Homework hand-ins: stored files, status and access to the article.

import path from 'path';
import fs from 'fs';
import db from '../src/db.ts';
import { homeworkDir } from './config.ts';

// Smallest gap between two hand-ins of the same project by the same student.
export const HOMEWORK_COOLDOWN_MS = 5000;

export function removeHomeworkFile(storedName: string | null | undefined): void {
  if (!storedName) return;
  const filePath = path.resolve(homeworkDir, storedName);
  // Never follow a tampered row out of the homework directory.
  if (!filePath.startsWith(homeworkDir + path.sep)) return;
  try { fs.unlinkSync(filePath); } catch {}
}

// Students may hand in as often as they like, but the files must not pile up
// forever. Only the newest attempt and the newest passing attempt keep their
// file on disk; older attempts stay in the database (the teacher still sees
// their per-check result) with the file marked as gone.
export function pruneHomeworkFiles(userId: number | string, projectId: number | string): void {
  const rows = db.prepare(`
    SELECT id, storedName, passed FROM homework_submissions
    WHERE userId = ? AND projectId = ? AND storedName != ''
    ORDER BY createdAt DESC, id DESC
  `).all(userId, projectId) as any[];

  // At most two ids: the newest hand-in, plus the newest passing one so a
  // student who broke a working project still has the good version on file.
  const keep = new Set<number>();
  if (rows.length > 0) keep.add(rows[0].id);
  const newestPassing = rows.find(r => r.passed);
  if (newestPassing) keep.add(newestPassing.id);

  const clearFile = db.prepare("UPDATE homework_submissions SET storedName = '' WHERE id = ?");
  for (const row of rows) {
    if (keep.has(row.id)) continue;
    removeHomeworkFile(row.storedName);
    clearFile.run(row.id);
  }
}

// Deleting a project or a student cascades the database rows, which would
// otherwise orphan their files on disk forever.
export function deleteHomeworkFilesFor(where: 'projectId' | 'userId', id: number | string): void {
  const rows = db.prepare(
    `SELECT storedName FROM homework_submissions WHERE ${where} = ? AND storedName != ''`
  ).all(id) as any[];
  for (const row of rows) removeHomeworkFile(row.storedName);
}

// The article of a homework project stays closed until the student has handed
// in a file. Whether the tests passed only decides the extra BlockCoin.
export function hasHandedInHomework(userId: number | string, projectId: number | string): boolean {
  const row = db.prepare(
    'SELECT id FROM homework_submissions WHERE userId = ? AND projectId = ? LIMIT 1'
  ).get(userId, projectId);
  return !!row;
}

export function isHomeworkProject(projectId: number | string): boolean {
  const row = db.prepare('SELECT projectType FROM projects WHERE id = ?').get(projectId) as any;
  return row?.projectType === 'homework';
}

// A homework project counts as open for a student when they handed something
// in — or when they are a teacher, who always sees the full article.
export function homeworkContentUnlocked(user: { id: number; role: string } | undefined, project: any): boolean {
  if (project?.projectType !== 'homework') return true;
  if (!user) return false;
  if (user.role === 'teacher') return true;
  return hasHandedInHomework(user.id, project.id);
}

export function parseSubmissionRow(row: any) {
  if (!row) return null;
  let results: any[] = [];
  try { results = JSON.parse(row.results); } catch { results = []; }
  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    fileName: row.fileName,
    fileSize: row.fileSize,
    // Older attempts keep their result but not their file (see pruneHomeworkFiles).
    fileAvailable: !!row.storedName,
    passed: !!row.passed,
    score: row.score,
    total: row.total,
    results,
    createdAt: row.createdAt,
    ...(row.studentName !== undefined ? { studentName: row.studentName } : {}),
    ...(row.studentUsername !== undefined ? { studentUsername: row.studentUsername } : {}),
    ...(row.projectTitle !== undefined ? { projectTitle: row.projectTitle } : {}),
  };
}

// ─── Assignment helpers (free-form: screenshot / URL / text) ─────────

// Everything the student UI needs to decide between "hand in first" and
// "article is open".
export function buildHomeworkStatus(userId: number | string, project: any) {
  const rows = db.prepare(
    'SELECT * FROM homework_submissions WHERE userId = ? AND projectId = ? ORDER BY createdAt DESC, id DESC'
  ).all(userId, project.id) as any[];

  const coinAwarded = !!db.prepare(
    "SELECT id FROM coin_transactions WHERE userId = ? AND refId = ? AND refType IN ('homework_submit', 'homework_pass')"
  ).get(userId, String(project.id));

  return {
    projectType: project.projectType || 'lesson',
    submitted: rows.length > 0,
    passed: rows.some(r => !!r.passed),
    coinAwarded,
    attempts: rows.length,
    latest: parseSubmissionRow(rows[0]),
  };
}
