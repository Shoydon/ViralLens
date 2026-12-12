import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { config } from '../config.js';
import { migrate } from './migrations.js';

export type Db = Database.Database;

let db: Db | null = null;

/**
 * True when the sqlite-vec extension loaded, meaning cosine distance runs in
 * SQLite. When it fails (unsupported platform) we fall back to scoring vectors
 * in JS, which is slower but keeps the app working everywhere.
 */
export let vectorExtensionLoaded = false;

export function openDatabase(filePath: string = config.databasePath): Db {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const instance = new Database(filePath);
  instance.pragma('journal_mode = WAL');
  instance.pragma('foreign_keys = ON');
  instance.pragma('busy_timeout = 5000');

  try {
    sqliteVec.load(instance);
    instance.prepare('select vec_version() as v').get();
    vectorExtensionLoaded = true;
  } catch {
    vectorExtensionLoaded = false;
  }

  const result = migrate(instance);
  if (result.applied.length > 0 && config.nodeEnv !== 'test') {
    console.log(`[db] applied migrations: ${result.applied.join(', ')}`);
  }
  return instance;
}

export function getDb(): Db {
  if (!db) db = openDatabase();
  return db;
}

/**
 * Runs `fn` in a transaction, joining the caller's if one is already open
 * (better-sqlite3 nests via savepoints). Audit appends use this so an entry
 * and the change it describes commit or roll back together.
 */
export function transact<T>(fn: () => T): T {
  return getDb().transaction(fn)();
}

export function closeDb(): void {
  db?.close();
  db = null;
}
