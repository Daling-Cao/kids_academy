// Quiz grading and the "too many wrong tries" rule, shared by the server
// (which decides about the BlockCoin) and the classroom (which shows results).

export interface GradableQuiz {
  correctOptionIndex?: number;
  correctOptionIndices?: number[];
}

export type QuizAnswer = number | number[] | undefined;

// A question that needed this many wrong tries costs the lesson its BlockCoin.
export const WRONG_TRIES_FOR_PENALTY = 2;

// Article quizzes show at most this many questions per segment.
export const MAX_SEGMENT_QUIZZES = 5;

// The correct option(s); questions saved before multi-select default to option 0.
export function answerKey(quiz: GradableQuiz): number[] {
  return quiz.correctOptionIndices || [quiz.correctOptionIndex ?? 0];
}

// What a student may see of a question before answering it: everything but
// the answer key and the explanation (which usually gives the answer away).
export function withoutAnswer<T extends GradableQuiz & { explanation?: string }>(quiz: T) {
  const { correctOptionIndex: _a, correctOptionIndices: _b, explanation: _c, ...rest } = quiz;
  return rest;
}

// What is revealed once a question was answered right or needed two wrong tries.
export function revealAnswer(quiz: GradableQuiz & { explanation?: string }): { correctOptionIndices: number[]; explanation?: string } {
  return quiz.explanation
    ? { correctOptionIndices: answerKey(quiz), explanation: quiz.explanation }
    : { correctOptionIndices: answerKey(quiz) };
}

// The picked options that are wrong, so the classroom can mark them red
// without knowing the answer key.
export function wrongPicks(quiz: GradableQuiz, ans: QuizAnswer): number[] {
  if (ans === undefined || ans === null) return [];
  const key = answerKey(quiz);
  return (Array.isArray(ans) ? ans : [ans]).filter(i => !key.includes(i));
}

export function isQuizCorrect(quiz: GradableQuiz, ans: QuizAnswer): boolean {
  if (ans === undefined || ans === null) return false;
  const correctIndices = answerKey(quiz);
  if (Array.isArray(ans)) {
    if (ans.length !== correctIndices.length) return false;
    return ans.every(idx => correctIndices.includes(idx));
  }
  return correctIndices.length === 1 && correctIndices[0] === ans;
}

// Keeps only well-formed answers from an untrusted request body.
export function cleanAnswer(value: unknown): QuizAnswer {
  if (Number.isInteger(value)) return value as number;
  if (Array.isArray(value)) {
    const picked = value.filter(v => Number.isInteger(v)) as number[];
    return picked.length > 0 ? Array.from(new Set(picked)) : undefined;
  }
  return undefined;
}

// Grades one "check answers" click. `null` marks an unanswered question,
// which is neither right nor counted as a wrong try.
export function gradeAnswers(quizzes: GradableQuiz[], answers: Record<string, unknown>): (boolean | null)[] {
  return quizzes.map((quiz, i) => {
    const ans = cleanAnswer(answers?.[i]);
    if (ans === undefined) return null;
    return isQuizCorrect(quiz, ans);
  });
}

export function hasPenalty(wrongCounts: Iterable<number>): boolean {
  for (const n of wrongCounts) if (n >= WRONG_TRIES_FOR_PENALTY) return true;
  return false;
}

// Interactive pages name their questions themselves; keep the key short and plain.
export function cleanQuestionKey(value: unknown): string {
  return String(value ?? '').slice(0, 100);
}
