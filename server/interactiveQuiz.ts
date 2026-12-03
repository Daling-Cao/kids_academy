// Server-side grading for interactive lesson pages that ship an answer key
// (answers.json, see src/lib/interactiveAnswers.ts).

import path from 'path';
import fs from 'fs';
import db from '../src/db.ts';
import { type AnswerKey, parseAnswerKey } from '../src/lib/interactiveAnswers.ts';
import { widgetsDir } from './config.ts';

// Files with the answer key, at the widget's root. Never served.
export const ANSWER_KEY_FILES = ['answers.json', 'answers.js'];

export function readAnswerKey(widgetId: number | string): AnswerKey | null {
  const id = Number(widgetId);
  if (!Number.isInteger(id) || id <= 0) return null;
  try {
    return parseAnswerKey(fs.readFileSync(path.join(widgetsDir, String(id), 'answers.json'), 'utf8'));
  } catch {
    return null;
  }
}

// The answer key of a project's interactive version, if it has one.
export function projectAnswerKey(projectId: number | string): AnswerKey | null {
  const row = db.prepare(`
    SELECT w.id FROM projects p JOIN widgets w ON w.id = p.interactiveWidgetId AND w.kind = 'lesson'
    WHERE p.id = ?
  `).get(projectId) as { id: number } | undefined;
  return row ? readAnswerKey(row.id) : null;
}

export function markSolved(userId: number | string, projectId: number | string, questionId: string): void {
  db.prepare('INSERT OR IGNORE INTO interactive_quiz_solved (userId, projectId, question) VALUES (?, ?, ?)').run(userId, projectId, questionId);
}

// Whether every question of the key was answered right by this student.
export function allSolved(userId: number | string, projectId: number | string, key: AnswerKey): boolean {
  const solved = new Set((db.prepare('SELECT question FROM interactive_quiz_solved WHERE userId = ? AND projectId = ?')
    .all(userId, projectId) as { question: string }[]).map(r => r.question));
  return [...key.keys()].every(id => solved.has(id));
}
