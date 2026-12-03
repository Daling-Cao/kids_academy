// Answer keys of interactive lesson pages, graded on the server.
//
// A lesson built by interactive-lesson-creator ships its quiz solutions in
// answers.json next to index.html (and the same data as answers.js for opening
// the page on its own, outside the app). The server never serves either file;
// the page asks KidsAcademy.check(questionId, optionIndex) instead and only
// learns whether the pick was right, plus the explanation once it was.
//
// answers.json: { "questions": { "<id>": { "correct": [1] | null, "why": "…" } } }
//   correct: the option indices that count as right (any one of them);
//            null = the question has no solution, every answer counts.

export interface AnswerKeyEntry {
  correct: number[] | null;
  why: string;
}

export type AnswerKey = Map<string, AnswerKeyEntry>;

export const MAX_QUESTION_ID_LENGTH = 100;

// Parses answers.json; returns null when the content is not a usable key.
export function parseAnswerKey(text: string): AnswerKey | null {
  let data: any;
  try { data = JSON.parse(text); } catch { return null; }
  const questions = data?.questions;
  if (!questions || typeof questions !== 'object' || Array.isArray(questions)) return null;
  const key: AnswerKey = new Map();
  for (const [id, entry] of Object.entries<any>(questions)) {
    if (!id || id.length > MAX_QUESTION_ID_LENGTH || !entry || typeof entry !== 'object') return null;
    const raw = entry.correct;
    let correct: number[] | null;
    if (raw === null || raw === undefined) correct = null;
    else if (Number.isInteger(raw)) correct = [raw];
    else if (Array.isArray(raw) && raw.length > 0 && raw.every(Number.isInteger)) correct = raw;
    else return null;
    key.set(id, { correct, why: typeof entry.why === 'string' ? entry.why : '' });
  }
  return key.size > 0 ? key : null;
}

// Grades one pick. Unknown question ids are not graded (null).
export function gradePick(key: AnswerKey, questionId: string, option: unknown): boolean | null {
  const entry = key.get(questionId);
  if (!entry) return null;
  if (!Number.isInteger(option)) return false;
  return entry.correct === null || entry.correct.includes(option as number);
}
