// Starts the real server (server.ts) in a child process with its own empty
// database and upload folders in a temporary directory, so API tests run
// against exactly what production runs. Each test file gets its own server.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';

export const TEST_PASSWORD = 'pw-test-123';
export const TEST_JWT_SECRET = 'api-test-secret';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

export interface Reply {
  status: number;
  json: any;
  headers: Headers;
}

// A browser-like client: keeps the session cookie the server sets.
export class Client {
  constructor(private base: string, public cookie = '') {}

  async call(method: string, url: string, body?: unknown, rawBody?: string): Promise<Reply> {
    const headers: Record<string, string> = { cookie: this.cookie };
    let payload: string | undefined = rawBody;
    if (body !== undefined) payload = JSON.stringify(body);
    if (payload !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(this.base + url, { method, headers, body: payload });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie?.startsWith('kids_academy_session=')) this.cookie = setCookie.split(';')[0];
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, json, headers: res.headers };
  }

  get(url: string) { return this.call('GET', url); }
  post(url: string, body: unknown = {}) { return this.call('POST', url, body); }
  put(url: string, body: unknown = {}) { return this.call('PUT', url, body); }
  delete(url: string) { return this.call('DELETE', url); }
}

export interface TestServer {
  base: string;
  dbPath: string;
  // A separate connection to the server's database, for seeding and checks.
  db: Database.Database;
  anon(): Client;
  // Logs in through /api/login; the client then carries the session.
  login(username: string, password?: string): Promise<Client>;
  addUser(username: string, role?: 'student' | 'teacher'): number;
  stop(): Promise<void>;
}

export async function startTestServer(): Promise<TestServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-api-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  // The server runs in the temporary directory, where a bare "tsx" would not
  // resolve; pass the loader by its full URL.
  const tsxLoader = import.meta.resolve('tsx');
  const child: ChildProcess = spawn(process.execPath, ['--import', tsxLoader, path.join(repoRoot, 'server.ts')], {
    cwd: dir,
    env: { ...process.env, PORT: String(port), JWT_SECRET: TEST_JWT_SECRET, NODE_ENV: 'production', ADMIN_PASSWORD: 'admin-test-pw' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout!.on('data', d => { log += d; });
  child.stderr!.on('data', d => { log += d; });

  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Server exited early:\n${log}`);
    try {
      await fetch(base + '/api/settings');
      break;
    } catch {
      if (Date.now() > deadline) { child.kill(); throw new Error(`Server did not start:\n${log}`); }
      await new Promise(r => setTimeout(r, 200));
    }
  }

  const dbPath = path.join(dir, 'database.sqlite');
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  const hash = bcrypt.hashSync(TEST_PASSWORD, 4);

  return {
    base,
    dbPath,
    db,
    anon: () => new Client(base),
    async login(username, password = TEST_PASSWORD) {
      const client = new Client(base);
      const r = await client.post('/api/login', { username, password });
      if (r.status !== 200) throw new Error(`login ${username} failed: ${r.status} ${JSON.stringify(r.json)}`);
      return client;
    },
    addUser(username, role = 'student') {
      return Number(db.prepare('INSERT INTO users (username, password, role) VALUES (?, ?, ?)').run(username, hash, role).lastInsertRowid);
    },
    async stop() {
      db.close();
      await new Promise<void>(resolve => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill();
      });
      // On Windows the database file can stay locked for a moment after the
      // server exits; a leftover temp folder must not fail the tests.
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (err) {
        console.warn(`could not remove ${dir}:`, (err as Error).message);
      }
    },
  };
}

// A building with projects (in order) for access tests; returns their ids.
export function addBuilding(db: Database.Database, name: string, projects: { title: string; isLocked?: boolean }[]) {
  const buildingId = Number(db.prepare('INSERT INTO buildings (name, orderIndex) VALUES (?, 99)').run(name).lastInsertRowid);
  const projectIds = projects.map((p, i) => Number(db.prepare(
    "INSERT INTO projects (buildingId, title, description, isLocked, orderIndex) VALUES (?, ?, '', ?, ?)"
  ).run(buildingId, p.title, p.isLocked ? 1 : 0, i + 1).lastInsertRowid));
  return { buildingId, projectIds };
}

export function addSegment(db: Database.Database, projectId: number, opts: { title?: string; quizzes?: unknown[]; isPublished?: boolean; isLocked?: boolean; orderIndex?: number } = {}) {
  return Number(db.prepare(
    'INSERT INTO project_segments (projectId, title, content, quizzes, isPublished, isLocked, orderIndex) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(projectId, opts.title ?? 'S', `<p>${opts.title ?? 'S'}</p>`, JSON.stringify(opts.quizzes ?? []), opts.isPublished === false ? 0 : 1, opts.isLocked ? 1 : 0, opts.orderIndex ?? 1).lastInsertRowid);
}
