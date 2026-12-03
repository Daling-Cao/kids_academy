// Every route's guard. The routes are read from server/routes/*.ts, so new
// routes are covered automatically; what each route must allow is written
// down here, independently of the code:
//   - only PUBLIC_ROUTES answer anonymous calls,
//   - only STUDENT_ROUTES are open to students — every other route is
//     teacher-only (a new route counts as teacher-only until listed here),
//   - student routes refuse a student acting for someone else.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer, type Client, type TestServer } from './helpers.ts';

const PUBLIC_ROUTES = new Set([
  'POST /api/login',
  'POST /api/logout',
]);

const STUDENT_ROUTES = new Set([
  'POST /api/upload',
  'GET /api/profile',
  'PUT /api/profile',
  'PUT /api/profile/password',
  'POST /api/track/page',
  'POST /api/preview/stop',
  'GET /api/notifications/mine',
  'PUT /api/notifications/read-all',
  'POST /api/messages',
  'GET /api/messages/mine',
  'GET /api/buildings',
  'GET /api/buildings/:id',
  'GET /api/settings',
  'GET /api/ranks',
  'GET /api/emojis',
  'GET /api/widgets',
  'GET /api/widgets/:id',
  'GET /api/projects/:id',
  'GET /api/homework/submissions/:id/file',
  'GET /api/student/coins/:userId',
  'GET /api/student/buildings/:userId',
  'GET /api/student/buildings/:buildingId/projects/:userId',
  'POST /api/student/projects/:projectId/start',
  'POST /api/student/projects/:projectId/complete',
  'GET /api/student/projects/:projectId/progress/:userId',
  'POST /api/student/segments/:segmentId/check',
  'POST /api/student/segments/:segmentId/complete',
  'POST /api/student/projects/:projectId/quiz-answer',
  'POST /api/student/projects/:projectId/interactive-check',
  'GET /api/student/projects/:projectId/lesson-state/:userId',
  'PUT /api/student/projects/:projectId/lesson-state',
  'GET /api/student/projects/:projectId/homework/:userId',
  'POST /api/student/projects/:projectId/homework',
  'GET /api/student/projects/:projectId/assignment/:userId',
  'POST /api/student/projects/:projectId/assignment',
]);

// Student routes that take the student from the session and ignore any
// userId in the request (so there is nothing to refuse).
const SESSION_IDENTITY_ROUTES = new Set([
  'POST /api/student/projects/:projectId/homework',
  'POST /api/student/projects/:projectId/assignment',
]);

const routesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'routes');
const ROUTE_RE = /app\.(get|post|put|delete)\(\s*'([^']+)'/g;

function readRoutes(): string[] {
  const routes: string[] = [];
  for (const file of fs.readdirSync(routesDir).filter(f => f.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(routesDir, file), 'utf8');
    for (const m of src.matchAll(ROUTE_RE)) routes.push(`${m[1].toUpperCase()} ${m[2]}`);
  }
  return routes;
}

const split = (route: string) => {
  const [method, p] = route.split(' ');
  return { method, path: p };
};
const concrete = (p: string, userId: number) => p.replace(':userId', String(userId)).replace(/:\w+/g, '1');

describe('route guards', () => {
  const routes = readRoutes();
  let server: TestServer;
  let student: Client;
  let otherId: number;

  before(async () => {
    server = await startTestServer();
    server.addUser('guard-student');
    otherId = server.addUser('guard-other');
    student = await server.login('guard-student');
  });
  after(() => server.stop());

  test('the route files were read, and the lists name real routes', () => {
    assert.ok(routes.length >= 80, `only ${routes.length} routes found`);
    const known = new Set(routes);
    const stale = [...PUBLIC_ROUTES, ...STUDENT_ROUTES, ...SESSION_IDENTITY_ROUTES].filter(r => !known.has(r));
    assert.deepEqual(stale, [], 'listed routes that no longer exist');
  });

  test('anonymous calls are refused on every non-public route', async () => {
    const anon = server.anon();
    const failures: string[] = [];
    for (const route of routes.filter(r => !PUBLIC_ROUTES.has(r))) {
      const { method, path: p } = split(route);
      const res = await anon.call(method, concrete(p, otherId), method === 'GET' ? undefined : {});
      if (res.status !== 401) failures.push(`${route} → ${res.status}`);
    }
    assert.deepEqual(failures, []);
  });

  test('students are refused on every route not meant for them', async () => {
    const failures: string[] = [];
    for (const route of routes.filter(r => !PUBLIC_ROUTES.has(r) && !STUDENT_ROUTES.has(r))) {
      const { method, path: p } = split(route);
      const res = await student.call(method, concrete(p, otherId), method === 'GET' ? undefined : {});
      if (res.status !== 403) failures.push(`${route} → ${res.status}`);
    }
    assert.deepEqual(failures, []);
  });

  test('students cannot act for another student', async () => {
    const failures: string[] = [];
    const own = routes.filter(r => STUDENT_ROUTES.has(r) && !SESSION_IDENTITY_ROUTES.has(r) && (r.includes('/api/student/') || r.includes(':userId')));
    assert.ok(own.length >= 10);
    for (const route of own) {
      const { method, path: p } = split(route);
      const res = await student.call(method, concrete(p, otherId), method === 'GET' ? undefined : { userId: otherId });
      if (res.status !== 403) failures.push(`${route} → ${res.status}`);
    }
    assert.deepEqual(failures, []);
  });
});
