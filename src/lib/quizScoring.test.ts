import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanAnswer, cleanQuestionKey, gradeAnswers, hasPenalty, isQuizCorrect, revealAnswer, withoutAnswer, wrongPicks } from './quizScoring.ts';

test('single choice is correct only for the right option', () => {
  assert.equal(isQuizCorrect({ correctOptionIndex: 2 }, 2), true);
  assert.equal(isQuizCorrect({ correctOptionIndex: 2 }, 1), false);
  assert.equal(isQuizCorrect({}, 0), true, 'missing index defaults to the first option');
  assert.equal(isQuizCorrect({ correctOptionIndex: 0 }, undefined), false);
});

test('multiple choice needs exactly the right set', () => {
  const quiz = { correctOptionIndices: [0, 3] };
  assert.equal(isQuizCorrect(quiz, [3, 0]), true);
  assert.equal(isQuizCorrect(quiz, [0]), false);
  assert.equal(isQuizCorrect(quiz, [0, 1, 3]), false);
});

test('gradeAnswers marks unanswered questions as null', () => {
  const quizzes = [{ correctOptionIndex: 1 }, { correctOptionIndex: 0 }, { correctOptionIndices: [1, 2] }];
  assert.deepEqual(gradeAnswers(quizzes, { 0: 1, 2: [2, 1] }), [true, null, true]);
  assert.deepEqual(gradeAnswers(quizzes, { 0: 0, 1: 0, 2: [1] }), [false, true, false]);
});

test('cleanAnswer drops anything that is not an option index', () => {
  assert.equal(cleanAnswer('1'), undefined);
  assert.equal(cleanAnswer(1.5), undefined);
  assert.deepEqual(cleanAnswer([1, 'x', 1, 2]), [1, 2]);
  assert.equal(cleanAnswer([]), undefined);
});

test('two wrong tries on one question is a penalty', () => {
  assert.equal(hasPenalty([]), false);
  assert.equal(hasPenalty([1, 1, 1]), false);
  assert.equal(hasPenalty([0, 2]), true);
});

test('question keys are strings of limited length', () => {
  assert.equal(cleanQuestionKey(3), '3');
  assert.equal(cleanQuestionKey(undefined), '');
  assert.equal(cleanQuestionKey('x'.repeat(300)).length, 100);
});

test('withoutAnswer keeps the question but not its key or explanation', () => {
  const quiz = { question: 'Q', options: ['a', 'b'], correctOptionIndex: 1, explanation: 'because b', isMultiSelect: false };
  assert.deepEqual(withoutAnswer(quiz), { question: 'Q', options: ['a', 'b'], isMultiSelect: false });
});

test('revealAnswer normalises the key, old single answers included', () => {
  assert.deepEqual(revealAnswer({ correctOptionIndex: 2 }), { correctOptionIndices: [2] });
  assert.deepEqual(revealAnswer({}), { correctOptionIndices: [0] });
  assert.deepEqual(revealAnswer({ correctOptionIndices: [0, 3], explanation: 'x' }), { correctOptionIndices: [0, 3], explanation: 'x' });
});

test('wrongPicks lists only the picked options that are wrong', () => {
  assert.deepEqual(wrongPicks({ correctOptionIndices: [0, 2] }, [0, 1, 2]), [1]);
  assert.deepEqual(wrongPicks({ correctOptionIndex: 1 }, 0), [0]);
  assert.deepEqual(wrongPicks({ correctOptionIndex: 1 }, 1), []);
  assert.deepEqual(wrongPicks({ correctOptionIndex: 1 }, undefined), []);
});
