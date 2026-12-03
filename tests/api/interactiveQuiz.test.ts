// Interactive lesson pages that ship an answer key (answers.json): the key is
// never served, picks are graded on the server, and the lesson only counts as
// completed once every question was answered right.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import { addBuilding, startTestServer, type Client, type TestServer } from './helpers.ts';

const KEY = { questions: { q1: { correct: [1], why: 'Weil B.' }, q2: { correct: [0, 2], why: '' } } };

async function uploadLesson(server: TestServer, teacher: Client, withKey: boolean): Promise<number> {
  const zip = new AdmZip();
  zip.addFile('index.html', Buffer.from('<html><head></head><body>Quiz</body></html>'));
  if (withKey) {
    zip.addFile('answers.json', Buffer.from(JSON.stringify(KEY)));
    zip.addFile('answers.js', Buffer.from(`window.LESSON_ANSWERS = ${JSON.stringify(KEY)};`));
  }
  const form = new FormData();
  form.append('file', new Blob([zip.toBuffer()], { type: 'application/zip' }), 'lesson.zip');
  form.append('name', 'Quiz'); form.append('kind', 'lesson');
  const res = await fetch(server.base + '/api/widgets', { method: 'POST', headers: { cookie: teacher.cookie }, body: form });
  return ((await res.json()) as any).widget.id;
}

describe('server-graded interactive quizzes', () => {
  let server: TestServer;
  let teacher: Client;
  let anna: Client;
  let ben: Client;
  let widgetId: number;
  let projectId: number;
  let plainProjectId: number;

  before(async () => {
    server = await startTestServer();
    server.addUser('teacher1', 'teacher');
    server.addUser('anna');
    server.addUser('ben');
    teacher = await server.login('teacher1');
    anna = await server.login('anna');
    ben = await server.login('ben');
    widgetId = await uploadLesson(server, teacher, true);
    const plainWidget = await uploadLesson(server, teacher, false);
    // Two separate buildings, so both lessons are open from the start.
    projectId = addBuilding(server.db, 'Q', [{ title: 'Quiz' }]).projectIds[0];
    plainProjectId = addBuilding(server.db, 'P', [{ title: 'Plain' }]).projectIds[0];
    server.db.prepare("UPDATE projects SET interactiveWidgetId = ?, lessonDisplay = 'interactive' WHERE id = ?").run(widgetId, projectId);
    server.db.prepare("UPDATE projects SET interactiveWidgetId = ?, lessonDisplay = 'interactive' WHERE id = ?").run(plainWidget, plainProjectId);
  });
  after(() => server.stop());

  const check = (c: Client, questionId: string, answer: unknown, pid = projectId) =>
    c.post(`/api/student/projects/${pid}/interactive-check`, { questionId, answer });

  test('the answer key is never served, not even to teachers', async () => {
    for (const client of [server.anon(), anna, teacher]) {
      for (const file of ['answers.json', 'answers.js', 'ANSWERS.JSON', './answers.json']) {
        assert.equal((await client.get(`/widget-files/${widgetId}/${file}`)).status, 404, file);
      }
    }
  });

  test('a wrong pick is counted and reveals nothing', async () => {
    const r = await check(anna, 'q1', 0);
    assert.equal(r.status, 200);
    assert.equal(r.json.correct, false);
    assert.equal(r.json.why, undefined);
    assert.equal(r.json.wrongAttempts, 1);
  });

  test('the lesson cannot be completed before every question is right', async () => {
    assert.equal((await anna.post(`/api/student/projects/${projectId}/complete`)).status, 403);
  });

  test('a right pick returns the explanation', async () => {
    const r = await check(anna, 'q1', 1);
    assert.equal(r.json.correct, true);
    assert.equal(r.json.why, 'Weil B.');
  });

  test('any listed option counts', async () => {
    assert.equal((await check(anna, 'q2', 2)).json.correct, true);
  });

  test('with every question right the lesson completes and pays the coin', async () => {
    const r = await anna.post(`/api/student/projects/${projectId}/complete`);
    assert.equal(r.status, 200);
    assert.equal(r.json.coinAwarded, true, 'one wrong try is no penalty');
  });

  test('replays are graded but not counted', async () => {
    const r = await check(anna, 'q1', 0);
    assert.equal(r.json.correct, false);
    assert.equal(r.json.wrongAttempts, 1);
  });

  test('another student cannot complete by only reporting "finished"', async () => {
    assert.equal((await ben.post(`/api/student/projects/${projectId}/complete`)).status, 403);
  });

  test('unknown questions, bad picks and lessons without a key are refused', async () => {
    assert.equal((await check(ben, 'nope', 1)).status, 400);
    assert.equal((await check(ben, 'q1', '1')).json.correct, false);
    assert.equal((await check(ben, 'q1', 1, plainProjectId)).status, 404);
  });

  test('lessons without a key still complete as before', async () => {
    assert.equal((await ben.post(`/api/student/projects/${plainProjectId}/complete`)).status, 200);
  });
});
