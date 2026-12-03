import test from 'node:test';
import assert from 'node:assert/strict';
import { gradePick, parseAnswerKey } from './interactiveAnswers.ts';

test('parseAnswerKey reads single, multiple and missing solutions', () => {
  const key = parseAnswerKey(JSON.stringify({ questions: { q1: { correct: 1, why: 'b' }, q2: { correct: [0, 2] }, q3: { correct: null } } }));
  assert.ok(key);
  assert.deepEqual(key.get('q1'), { correct: [1], why: 'b' });
  assert.deepEqual(key.get('q2'), { correct: [0, 2], why: '' });
  assert.deepEqual(key.get('q3'), { correct: null, why: '' });
});

test('parseAnswerKey refuses broken keys', () => {
  for (const text of ['nope', '{}', '{"questions":[]}', '{"questions":{}}', '{"questions":{"q":{"correct":"1"}}}', '{"questions":{"q":{"correct":[]}}}']) {
    assert.equal(parseAnswerKey(text), null, text);
  }
});

test('gradePick: any listed option counts, null counts everything, unknown ids are not graded', () => {
  const key = parseAnswerKey(JSON.stringify({ questions: { q1: { correct: [0, 2] }, q2: { correct: null } } }))!;
  assert.equal(gradePick(key, 'q1', 2), true);
  assert.equal(gradePick(key, 'q1', 1), false);
  assert.equal(gradePick(key, 'q1', '2'), false);
  assert.equal(gradePick(key, 'q2', 3), true);
  assert.equal(gradePick(key, 'q9', 0), null);
});
