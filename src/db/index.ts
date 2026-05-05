import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { config } from '../config';
import { logger } from '../utils/logger';

let _db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (_db) return _db;

  const dbPath = config.db.path;
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  _db = new Database(dbPath);
  _db.pragma('journal_mode = WAL');
  _db.pragma('synchronous = NORMAL');
  _db.pragma('foreign_keys = ON');
  _db.pragma('busy_timeout = 5000');

  const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  _db.exec(schemaSql);

  logger.info('database.connected', { path: dbPath });
  return _db;
}

export function resetDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

/** Use a fresh in-memory DB for tests, isolated per-suite. */
export function useInMemoryDb(): Database.Database {
  resetDb();
  // Override config path for this process
  (config.db as { path: string }).path = ':memory:';
  return getDb();
}

/**
 * Run a function inside an IMMEDIATE transaction. better-sqlite3 transactions
 * are synchronous; this wrapper exists so callers don't have to remember to
 * upgrade BEGIN -> BEGIN IMMEDIATE for write-write contention.
 */
export function tx<T>(fn: (db: Database.Database) => T): T {
  const db = getDb();
  const wrapped = db.transaction(fn);
  return wrapped.immediate(db);
}
