/**
 * Single-file schema, applied idempotently at boot. The app is small enough
 * that a migration framework would cost more than it saves; every change so
 * far has been additive.
 */
export const SCHEMA_SQL = /* sql */ `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

-- A family groups versions of the same logical document, so uploading a newer
-- copy retires the older one instead of competing with it during retrieval.
CREATE TABLE IF NOT EXISTS document_families (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_families_user ON document_families(user_id);

CREATE TABLE IF NOT EXISTS documents (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id           TEXT NOT NULL REFERENCES document_families(id) ON DELETE CASCADE,
  version             INTEGER NOT NULL,
  filename            TEXT NOT NULL,
  mime_type           TEXT NOT NULL,
  byte_size           INTEGER NOT NULL,
  sha256              TEXT NOT NULL,
  storage_path        TEXT NOT NULL,
  status              TEXT NOT NULL,
  status_detail       TEXT,
  page_count          INTEGER,
  overview            TEXT,
  suggested_questions TEXT NOT NULL DEFAULT '[]',
  has_scanned_pages   INTEGER NOT NULL DEFAULT 0,
  is_active           INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_documents_family ON documents(family_id, version DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_user_sha ON documents(user_id, sha256);

CREATE TABLE IF NOT EXISTS chunks (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  ordinal     INTEGER NOT NULL,
  page_start  INTEGER NOT NULL,
  page_end    INTEGER NOT NULL,
  heading     TEXT,
  content     TEXT NOT NULL,
  embedding   BLOB,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_chunks_user ON chunks(user_id);

-- Keyword half of hybrid retrieval. Exact terms ("Section 4.2", "indemnify")
-- are exactly what embeddings are worst at.
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  content,
  heading,
  content='chunks',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, content, heading)
  VALUES (new.rowid, new.content, coalesce(new.heading, ''));
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, content, heading)
  VALUES ('delete', old.rowid, old.content, coalesce(old.heading, ''));
END;
CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE OF content, heading ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, content, heading)
  VALUES ('delete', old.rowid, old.content, coalesce(old.heading, ''));
  INSERT INTO chunks_fts(rowid, content, heading)
  VALUES (new.rowid, new.content, coalesce(new.heading, ''));
END;

CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            TEXT NOT NULL,
  content         TEXT NOT NULL,
  citations       TEXT NOT NULL DEFAULT '[]',
  unsupported     INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);
`;
