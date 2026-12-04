// A teacher's test student ("Als Schüler testen") finds every lesson open,
// teacher-locked ones too; real students keep the hallway's rules.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { addBuilding, startTestServer, type Client, type TestServer } from './helpers.ts';

describe('test student', () => {
  let server: TestServer;
  let preview: Client;
  let previewId: number;
  let student: Client;
  let buildingId: number;
  let projectIds: number[];

  before(async () => {
    server = await startTestServer();
    server.addUser('teacher1', 'teacher');
    server.addUser('student1');
    ({ buildingId, projectIds } = addBuilding(server.db, 'B', [{ title: 'One' }, { title: 'Two' }, { title: 'Locked', isLocked: true }]));
    student = await server.login('student1');
    preview = await server.login('teacher1');
    const r = await preview.post('/api/preview/start', {});
    assert.equal(r.status, 200);
    previewId = r.json.user.id;
  });
  after(() => server.stop());

  test('every door in the hallway is open', async () => {
    const r = await preview.get(`/api/student/buildings/${buildingId}/projects/${previewId}`);
    assert.deepEqual(r.json.map((p: any) => p.state), ['unlocked', 'unlocked', 'unlocked']);
  });

  test('every lesson opens, teacher-locked ones too', async () => {
    for (const pid of projectIds) {
      assert.equal((await preview.get(`/api/projects/${pid}`)).status, 200, `project ${pid}`);
      assert.equal((await preview.post(`/api/student/projects/${pid}/start`)).status, 200, `start ${pid}`);
    }
  });

  test('its own progress still shows', async () => {
    const r = await preview.get(`/api/student/buildings/${buildingId}/projects/${previewId}`);
    assert.deepEqual(r.json.map((p: any) => p.state), ['in-progress', 'in-progress', 'in-progress']);
  });

  test('it is still not a teacher', async () => {
    assert.equal((await preview.get('/api/users')).status, 403);
  });

  test('real students keep the lock rules', async () => {
    const r = await student.get(`/api/student/buildings/${buildingId}/projects/${server.db.prepare("SELECT id FROM users WHERE username = 'student1'").pluck().get()}`);
    assert.deepEqual(r.json.map((p: any) => p.state), ['unlocked', 'locked', 'locked']);
    assert.equal((await student.get(`/api/projects/${projectIds[1]}`)).status, 403);
  });
});
