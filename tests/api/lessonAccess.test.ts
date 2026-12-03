// Which lessons a student may open, and how article quizzes are graded:
// the hallway's lock rules hold on every student route, and the answer key
// only reaches the student once it may be shown.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { addBuilding, addSegment, startTestServer, type Client, type TestServer } from './helpers.ts';

const QUIZ = [{ question: 'Q', options: ['a', 'b', 'c'], correctOptionIndex: 1, explanation: 'b!' }];

describe('lesson access and quiz grading', () => {
  let server: TestServer;
  let student: Client;
  let teacher: Client;
  let studentId: number;
  let p1: number, p2: number, p3: number, s1: number, hiddenBuildingProject: number;

  before(async () => {
    server = await startTestServer();
    server.addUser('teacher1', 'teacher');
    studentId = server.addUser('student1');
    ({ projectIds: [p1, p2, p3] } = addBuilding(server.db, 'B', [{ title: 'P1' }, { title: 'P2' }, { title: 'P3', isLocked: true }]));
    s1 = addSegment(server.db, p1, { title: 'S1', quizzes: QUIZ });
    addSegment(server.db, p1, { title: 'Draft', isPublished: false, orderIndex: 2 });
    addSegment(server.db, p2, { title: 'S2', quizzes: QUIZ });
    // A building hidden from this student's own setting.
    const hidden = addBuilding(server.db, 'Hidden', [{ title: 'H1' }]);
    hiddenBuildingProject = hidden.projectIds[0];
    server.db.prepare('INSERT INTO user_building_visibility (userId, buildingId, isVisible) VALUES (?, ?, 0)').run(studentId, hidden.buildingId);
    student = await server.login('student1');
    teacher = await server.login('teacher1');
  });
  after(() => server.stop());

  test('the full project list is for teachers only', async () => {
    assert.equal((await student.get('/api/projects')).status, 403);
    assert.equal((await teacher.get('/api/projects')).status, 200);
  });

  test('a student sees published segments without answers', async () => {
    const r = await student.get(`/api/projects/${p1}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.segments.map((s: any) => s.title), ['S1']);
    const q = r.json.segments[0].quizzes[0];
    assert.equal(q.question, 'Q');
    assert.equal(q.correctOptionIndex, undefined);
    assert.equal(q.correctOptionIndices, undefined);
    assert.equal(q.explanation, undefined);
  });

  test('locked lessons stay closed on every student route', async () => {
    for (const pid of [p2, p3, hiddenBuildingProject]) {
      assert.equal((await student.get(`/api/projects/${pid}`)).status, 403, `open ${pid}`);
      assert.equal((await student.post(`/api/student/projects/${pid}/start`)).status, 403, `start ${pid}`);
      assert.equal((await student.post(`/api/student/projects/${pid}/complete`)).status, 403, `complete ${pid}`);
      assert.equal((await student.get(`/api/student/projects/${pid}/progress/${studentId}`)).status, 403, `progress ${pid}`);
      assert.equal((await student.put(`/api/student/projects/${pid}/lesson-state`, { state: '{}' })).status, 403, `lesson-state ${pid}`);
    }
  });

  test('an article lesson is not completed while segments are open', async () => {
    assert.equal((await student.post(`/api/student/projects/${p1}/complete`)).status, 403);
  });

  test('a segment is not completed without the right answers', async () => {
    assert.equal((await student.post(`/api/student/segments/${s1}/complete`, { answers: { 0: 0 } })).status, 400);
    assert.equal((await student.post(`/api/student/segments/${s1}/complete`)).status, 400);
  });

  test('wrong tries are counted, and the answer is revealed after two', async () => {
    let r = await student.post(`/api/student/segments/${s1}/check`, { answers: { 0: 0 } });
    assert.deepEqual(r.json.results, [false]);
    assert.deepEqual(r.json.wrongPicks, [[0]]);
    assert.equal(r.json.reveal[0], undefined);

    r = await student.post(`/api/student/segments/${s1}/check`, { answers: { 0: 2 } });
    assert.deepEqual(r.json.reveal[0], { correctOptionIndices: [1], explanation: 'b!' });
    assert.equal(r.json.wrongAttempts['0'], 2);

    // The revealed answer also comes with the project from now on.
    r = await student.get(`/api/projects/${p1}`);
    assert.deepEqual(r.json.segments[0].quizzes[0].correctOptionIndices, [1]);
  });

  test('a right answer completes the segment, without coin after two wrong tries', async () => {
    const r = await student.post(`/api/student/segments/${s1}/complete`, { answers: { 0: 1 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.coinAwarded, false);
  });

  test('completing a lesson opens the next one, teacher locks still hold', async () => {
    assert.equal((await student.get(`/api/projects/${p2}`)).status, 200);
    const hall = await student.get(`/api/student/buildings/${server.db.prepare('SELECT buildingId FROM projects WHERE id = ?').pluck().get(p1)}/projects/${studentId}`);
    assert.deepEqual(hall.json.map((p: any) => p.state), ['completed', 'unlocked', 'locked']);
  });

  test('teachers open every project with its answer key', async () => {
    const r = await teacher.get(`/api/projects/${p3}`);
    assert.equal(r.status, 200);
    const all = await teacher.get('/api/projects');
    const proj = all.json.find((p: any) => p.id === p1);
    assert.equal(proj.segments[0].quizzes[0].correctOptionIndex, 1);
  });
});
