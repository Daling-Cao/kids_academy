// Schema changes for an existing database, in two kinds:
//
// 1. Added columns: a column that a table got after it was first created.
//    Each is added if it is missing, so they are safe to apply on every start
//    and need no version. New columns are appended to the list in db.ts.
// 2. Numbered migrations: one-time changes to data or table structure. The
//    database remembers the last one applied in PRAGMA user_version; each
//    later one runs once, in order, inside a transaction together with the
//    version bump. If one fails, it is rolled back and the following ones
//    wait for the next start, so nothing is ever skipped.

import type Database from 'better-sqlite3';

export interface AddedColumn {
  table: string;
  column: string;
  // Everything after the column name in ALTER TABLE … ADD COLUMN.
  definition: string;
}

export interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

export function addMissingColumns(db: Database.Database, columns: AddedColumn[]): string[] {
  const known = new Map<string, Set<string>>();
  const added: string[] = [];
  for (const { table, column, definition } of columns) {
    if (!known.has(table)) {
      const info = db.pragma(`table_info(${table})`) as { name: string }[];
      known.set(table, new Set(info.map(c => c.name)));
    }
    const cols = known.get(table)!;
    if (cols.size === 0 || cols.has(column)) continue; // table missing, or column already there
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    cols.add(column);
    added.push(`${table}.${column}`);
  }
  return added;
}

// Applies every migration newer than the database; returns the version reached.
export function runMigrations(db: Database.Database, migrations: Migration[], log: (msg: string) => void = console.log): number {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].version === sorted[i - 1].version) throw new Error(`Duplicate migration version ${sorted[i].version}`);
  }
  let current = db.pragma('user_version', { simple: true }) as number;
  for (const m of sorted) {
    if (m.version <= current) continue;
    try {
      db.transaction(() => {
        m.up(db);
        db.pragma(`user_version = ${m.version}`);
      })();
      current = m.version;
      log(`Migration ${m.version} applied: ${m.name}`);
    } catch (error) {
      console.error(`Migration ${m.version} (${m.name}) failed, will retry on next start:`, error);
      break;
    }
  }
  return current;
}
