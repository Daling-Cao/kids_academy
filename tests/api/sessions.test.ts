// Login limits, sessions that end when they should, session-bound student
// identity and request size limits.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { Client, TEST_JWT_SECRET, addBuilding, startTestServer, type TestServer } from './helpers.ts';

describe('sessions and request limits', () => {
  let server: TestServer;
  let teacher: Client;

  before(async () => {
    server = await startTestServer();
    server.addUser('teacher1', 'teacher');
    teacher = await server.login('teacher1');
  });
  after(() => server.stop());

  test('too many wrong passwords block the account, not the whole class', async () => {
    server.addUser('guessed');
    server.addUser('classmate');
    const anon = server.anon();
    for (let i = 0; i < 8; i++) {
      assert.equal((await anon.post('/api/login', { username: 'guessed', password: 'wrong' })).status, 401);
    }
    const blocked = await anon.post('/api/login', { username: 'guessed', password: 'pw-test-123' });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    await server.login('classmate');
  });

  test('a password set by the teacher ends the student\'s sessions', async () => {
    const id = server.addUser('reset-me');
    const s = await server.login('reset-me');
    assert.equal((await s.get('/api/profile')).status, 200);
    assert.equal((await teacher.put(`/api/users/${id}`, { password: 'new-pass-1' })).status, 200);
    assert.equal((await s.get('/api/profile')).status, 401);
  });

  test('changing your own password logs out other devices but not this one', async () => {
    server.addUser('two-devices');
    const a = await server.login('two-devices');
    const b = await server.login('two-devices');
    const oldCookie = a.cookie;
    const r = await a.put('/api/profile/password', { currentPassword: 'pw-test-123', newPassword: 'pw-new-456' });
    assert.equal(r.status, 200);
    assert.notEqual(a.cookie, oldCookie);
    assert.equal((await a.get('/api/profile')).status, 200);
    assert.equal((await b.get('/api/profile')).status, 401);
    assert.equal((await new Client(server.base, oldCookie).get('/api/profile')).status, 401);
  });

  test('a deleted account\'s session is refused', async () => {
    const id = server.addUser('to-delete');
    const s = await server.login('to-delete');
    assert.equal((await teacher.delete(`/api/users/${id}`)).status, 200);
    assert.equal((await s.get('/api/profile')).status, 401);
  });

  test('sessions from before token versions stay valid; the role comes from the database', async () => {
    const id = server.addUser('legacy');
    const cookie = (role: string) => 'kids_academy_session=' + jwt.sign({ id, username: 'legacy', role }, TEST_JWT_SECRET, { expiresIn: 600 });
    assert.equal((await new Client(server.base, cookie('student')).get('/api/profile')).status, 200);
    assert.equal((await new Client(server.base, cookie('teacher')).get('/api/users')).status, 403);
  });

  test('a student always acts as themselves', async () => {
    const me = server.addUser('self');
    const other = server.addUser('other');
    const { projectIds: [pid] } = addBuilding(server.db, 'Self', [{ title: 'P' }]);
    const s = await server.login('self');
    assert.equal((await s.post(`/api/student/projects/${pid}/start`, { userId: other })).status, 403);
    assert.equal((await s.post(`/api/student/projects/${pid}/start`, {})).status, 200);
    const rows = server.db.prepare('SELECT userId FROM user_progress WHERE projectId = ?').all(pid) as { userId: number }[];
    assert.deepEqual(rows.map(r => r.userId), [me]);
  });

  test('large request bodies are only accepted from teachers saving content', async () => {
    server.addUser('big');
    const s = await server.login('big');
    const big = JSON.stringify({ name: 'x'.repeat(2 * 1024 * 1024), avatar: '' });
    assert.equal((await s.call('PUT', '/api/profile', undefined, big)).status, 413);
    assert.equal((await server.anon().call('POST', '/api/projects', undefined, big)).status, 413);
    const { projectIds: [pid] } = addBuilding(server.db, 'Big', [{ title: 'P' }]);
    const r = await teacher.put(`/api/projects/${pid}`, { title: 'P', description: 'x'.repeat(2 * 1024 * 1024), segments: [] });
    assert.notEqual(r.status, 413);
  });

  test('broken JSON is a 400, not a server error', async () => {
    assert.equal((await teacher.call('PUT', '/api/settings', undefined, '{not json')).status, 400);
  });
});
