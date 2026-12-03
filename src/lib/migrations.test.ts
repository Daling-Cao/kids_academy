import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { addMissingColumns, runMigrations } from './migrations.ts';

const quiet = () => undefined;

test('addMissingColumns adds only what is missing and skips absent tables', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
  const cols = [
    { table: 'users', column: 'name', definition: 'TEXT' },
    { table: 'users', column: 'coins', definition: 'INTEGER NOT NULL DEFAULT 0' },
    { table: 'nope', column: 'x', definition: 'TEXT' },
  ];
  assert.deepEqual(addMissingColumns(db, cols), ['users.coins']);
  assert.deepEqual(addMissingColumns(db, cols), [], 'second run changes nothing');
});

test('runMigrations applies newer versions once, in order', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE log (v INTEGER)');
  const m = (version: number) => ({ version, name: `m${version}`, up: (d: Database.Database) => { d.prepare('INSERT INTO log VALUES (?)').run(version); } });
  db.pragma('user_version = 1');
  assert.equal(runMigrations(db, [m(3), m(1), m(2)], quiet), 3);
  assert.deepEqual(db.prepare('SELECT v FROM log').all().map((r: any) => r.v), [2, 3]);
  assert.equal(runMigrations(db, [m(1), m(2), m(3)], quiet), 3);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM log').get() as any).c, 2);
});

test('a failing migration is rolled back and stops the later ones', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE log (v INTEGER)');
  const original = console.error;
  console.error = () => undefined;
  try {
    const version = runMigrations(db, [
      { version: 1, name: 'ok', up: d => { d.exec('INSERT INTO log VALUES (1)'); } },
      { version: 2, name: 'bad', up: d => { d.exec('INSERT INTO log VALUES (2)'); throw new Error('boom'); } },
      { version: 3, name: 'later', up: d => { d.exec('INSERT INTO log VALUES (3)'); } },
    ], quiet);
    assert.equal(version, 1);
  } finally {
    console.error = original;
  }
  assert.deepEqual(db.prepare('SELECT v FROM log').all().map((r: any) => r.v), [1]);
  assert.equal(db.pragma('user_version', { simple: true }), 1);
});

test('duplicate versions are refused', () => {
  const db = new Database(':memory:');
  const m = { version: 1, name: 'a', up: () => undefined };
  assert.throws(() => runMigrations(db, [m, { ...m, name: 'b' }], quiet));
});
