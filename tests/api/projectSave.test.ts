// Saving a project from the editor: broken bodies are refused with a reason
// (400/404) instead of a database error, and nothing is half-written.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { addBuilding, startTestServer, type Client, type TestServer } from './helpers.ts';

describe('saving projects', () => {
  let server: TestServer;
  let teacher: Client;
  let buildingId: number;
  let projectId: number;

  before(async () => {
    server = await startTestServer();
    server.addUser('teacher1', 'teacher');
    teacher = await server.login('teacher1');
    ({ buildingId, projectIds: [projectId] } = addBuilding(server.db, 'S', [{ title: 'Existing' }]));
  });
  after(() => server.stop());

  const valid = () => ({
    buildingId,
    title: 'Neu',
    description: 'd',
    tags: ['a'],
    segments: [{ title: 'S1', content: '<p>x</p>', quizzes: [{ question: 'Q', options: ['a', 'b'], correctOptionIndex: 0 }], isPublished: true }],
  });

  test('a complete project is created with its segments', async () => {
    const r = await teacher.post('/api/projects', valid());
    assert.equal(r.status, 200);
    const segs = server.db.prepare('SELECT title FROM project_segments WHERE projectId = ?').all(r.json.id) as any[];
    assert.deepEqual(segs.map(s => s.title), ['S1']);
  });

  const broken: [string, (b: any) => void][] = [
    ['no title', b => { delete b.title; }],
    ['blank title', b => { b.title = '   '; }],
    ['no building', b => { delete b.buildingId; }],
    ['unknown building', b => { b.buildingId = 9999; }],
    ['object as description', b => { b.description = { x: 1 }; }],
    ['segments not a list', b => { b.segments = 'x'; }],
    ['quizzes not a list', b => { b.segments[0].quizzes = 'x'; }],
    ['quiz not an object', b => { b.segments[0].quizzes = [3]; }],
    ['tags not a list', b => { b.tags = 'a'; }],
  ];

  for (const [name, breakIt] of broken) {
    test(`create refuses ${name} with 400`, async () => {
      const before = (server.db.prepare('SELECT COUNT(*) AS c FROM projects').get() as any).c;
      const body = valid();
      breakIt(body);
      const r = await teacher.post('/api/projects', body);
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.equal(typeof r.json.message, 'string');
      assert.equal((server.db.prepare('SELECT COUNT(*) AS c FROM projects').get() as any).c, before, 'nothing written');
    });
  }

  test('update refuses a broken body and keeps the project', async () => {
    const r = await teacher.put(`/api/projects/${projectId}`, { ...valid(), title: '' });
    assert.equal(r.status, 400);
    assert.equal(server.db.prepare('SELECT title FROM projects WHERE id = ?').pluck().get(projectId), 'Existing');
  });

  test('update of a missing project is a 404', async () => {
    assert.equal((await teacher.put('/api/projects/9999', valid())).status, 404);
  });

  test('a project as the editor loads it saves back unchanged', async () => {
    // Columns left NULL, as older rows have them.
    server.db.prepare('UPDATE projects SET description = NULL, coverImage = NULL, scratchProjectId = NULL WHERE id = ?').run(projectId);
    const list = await teacher.get('/api/projects');
    const loaded = list.json.find((p: any) => p.id === projectId);
    const r = await teacher.put(`/api/projects/${projectId}`, loaded);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  });

  test('a valid update is saved', async () => {
    const r = await teacher.put(`/api/projects/${projectId}`, { ...valid(), title: 'Renamed' });
    assert.equal(r.status, 200);
    assert.equal(server.db.prepare('SELECT title FROM projects WHERE id = ?').pluck().get(projectId), 'Renamed');
  });
});
