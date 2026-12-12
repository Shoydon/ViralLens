import type BetterSqlite3 from 'better-sqlite3';
import { SCHEMA_SQL } from './schema.js';

/**
 * Stepped migrations, tracked in SQLite's own `user_version` header.
 *
 * Two rules keep this honest:
 *
 * - **Never edit a migration that has shipped.** A database that already ran
 *   version 2 will never run it again, so changing it silently splits the
 *   schema between fresh and existing installs. Add a new version instead.
 *   That is why `SCHEMA_SQL` stays frozen as the baseline rather than growing
 *   the integrity columns directly.
 * - **Each migration is one transaction**, including the `user_version` bump,
 *   so a failure part-way leaves the database at the previous version rather
 *   than half-migrated.
 */
export interface Migration {
  version: number;
  name: string;
  up: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'baseline',
    up: SCHEMA_SQL,
  },
  {
    version: 2,
    name: 'document-integrity',
    up: /* sql */ `
      -- Integrity metadata is written once, at the moment a document is
      -- activated, so every column is nullable: a queued, processing or
      -- failed document legitimately has none of it.
      ALTER TABLE documents ADD COLUMN text_sha256 TEXT;
      ALTER TABLE documents ADD COLUMN merkle_root TEXT;
      ALTER TABLE documents ADD COLUMN leaf_count INTEGER;
      ALTER TABLE documents ADD COLUMN commitment TEXT;
      ALTER TABLE documents ADD COLUMN extractor_version TEXT;
      ALTER TABLE documents ADD COLUMN chunker_version TEXT;

      ALTER TABLE chunks ADD COLUMN content_hash TEXT;
      ALTER TABLE chunks ADD COLUMN leaf_index INTEGER;

      -- One leaf per position per document. SQLite treats NULLs as distinct in
      -- a unique index, so rows predating this migration do not collide.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_chunks_leaf
        ON chunks(document_id, leaf_index);
      CREATE INDEX IF NOT EXISTS idx_chunks_content_hash ON chunks(content_hash);
    `,
  },
  {
    version: 3,
    name: 'audit-log',
    up: /* sql */ `
      -- One append-only chain per user. 'payload' is the only redactable
      -- column; 'payload_hash' is never rewritten, which is what lets a
      -- deletion remove the evidence while the chain still verifies.
      CREATE TABLE IF NOT EXISTS audit_log (
        id           TEXT PRIMARY KEY,
        user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        seq          INTEGER NOT NULL,
        event_type   TEXT NOT NULL,
        subject_id   TEXT,
        payload      TEXT,
        payload_hash TEXT NOT NULL,
        prev_hash    TEXT NOT NULL,
        entry_hash   TEXT NOT NULL,
        key_id       TEXT NOT NULL,
        signature    TEXT NOT NULL,
        redacted_at  TEXT,
        created_at   TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_user_seq ON audit_log(user_id, seq);
      CREATE INDEX IF NOT EXISTS idx_audit_subject ON audit_log(user_id, subject_id);

      -- Public halves only. Private keys live outside SQLite entirely.
      CREATE TABLE IF NOT EXISTS audit_keys (
        key_id     TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        retired_at TEXT
      );
    `,
  },
];

export interface MigrationResult {
  from: number;
  to: number;
  applied: string[];
}

export function migrate(db: BetterSqlite3.Database): MigrationResult {
  const from = db.pragma('user_version', { simple: true }) as number;
  const applied: string[] = [];

  for (const migration of MIGRATIONS) {
    if (migration.version <= from) continue;
    db.transaction(() => {
      db.exec(migration.up);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    })();
    applied.push(`${migration.version}-${migration.name}`);
  }

  return { from, to: db.pragma('user_version', { simple: true }) as number, applied };
}

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
