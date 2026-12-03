// Widget files: a widget's entry page needs a session, an interactive
// lesson's entry page also needs a lesson the student may open. Everything
// the page loads itself — images, scripts, embedded pages — stays reachable,
// because requests from inside the sandboxed page carry no session cookie.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import { addBuilding, startTestServer, type Client, type TestServer } from './helpers.ts';

async function uploadWidget(server: TestServer, teacher: Client, name: string, kind: 'tool' | 'lesson'): Promise<number> {
  const zip = new AdmZip();
  zip.addFile('index.html', Buffer.from(`<html><head></head><body>${name}</body></html>`));
  zip.addFile('img/pic.png', Buffer.from('not really a png'));
  zip.addFile('breadboard.html', Buffer.from('<html><body>embedded</body></html>'));
  const form = new FormData();
  form.append('file', new Blob([zip.toBuffer()], { type: 'application/zip' }), `${name}.zip`);
  form.append('name', name);
  form.append('kind', kind);
  const res = await fetch(server.base + '/api/widgets', { method: 'POST', headers: { cookie: teacher.cookie }, body: form });
  const json = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(json));
  return json.widget.id;
}

describe('widget files', () => {
  let server: TestServer;
  let teacher: Client;
  let student: Client;
  let toolId: number;
  let lessonId: number;
  let projectId: number;

  before(async () => {
    server = await startTestServer();
    server.addUser('teacher1', 'teacher');
    server.addUser('student1');
    teacher = await server.login('teacher1');
    student = await server.login('student1');
    toolId = await uploadWidget(server, teacher, 'Werkzeug', 'tool');
    lessonId = await uploadWidget(server, teacher, 'Lektion', 'lesson');
    // The lesson page belongs to the second project, which stays locked
    // until the first one is completed.
    const { projectIds } = addBuilding(server.db, 'W', [{ title: 'First' }, { title: 'Interactive' }]);
    projectId = projectIds[1];
    server.db.prepare('UPDATE projects SET interactiveWidgetId = ? WHERE id = ?').run(lessonId, projectId);
  });
  after(() => server.stop());

  test('entry pages are refused without a session, however the path is spelled', async () => {
    const anon = server.anon();
    for (const url of [
      `/widget-files/${toolId}/index.html`,
      `/widget-files/${lessonId}/index.html`,
      `/widget-files/${lessonId}/`,
      `/widget-files/${lessonId}/./index.html`,
      `/widget-files/${lessonId}/img/../index.html`,
      `/widget-files/${lessonId}/%69ndex.html`,
    ]) {
      assert.equal((await anon.get(url)).status, 401, url);
    }
  });

  test('tool widgets open for every logged-in user', async () => {
    const r = await student.get(`/widget-files/${toolId}/index.html`);
    assert.equal(r.status, 200);
    assert.match(String(r.json), /Werkzeug/);
  });

  test('a lesson page opens only with its lesson', async () => {
    assert.equal((await student.get(`/widget-files/${lessonId}/index.html`)).status, 403);
    server.db.prepare("INSERT INTO user_progress (userId, projectId, state) SELECT id, ?, 'unlocked' FROM users WHERE username = 'student1'").run(projectId);
    const r = await student.get(`/widget-files/${lessonId}/index.html`);
    assert.equal(r.status, 200);
    assert.match(String(r.json), /window\.KidsAcademy=/, 'the lesson bridge is injected');
    assert.match(r.headers.get('content-security-policy') || '', /sandbox/);
  });

  test('teachers open every lesson page', async () => {
    assert.equal((await teacher.get(`/widget-files/${lessonId}/index.html`)).status, 200);
  });

  test('files the page loads itself stay reachable from inside the sandbox', async () => {
    for (const file of ['img/pic.png', 'breadboard.html']) {
      const r = await server.anon().get(`/widget-files/${lessonId}/${file}`);
      assert.equal(r.status, 200, file);
      assert.match(r.headers.get('content-security-policy') || '', /sandbox/);
    }
  });
});
