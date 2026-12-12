import fs from 'node:fs';
import type { DocumentStatus, DocumentSummary } from '@virallens/shared';
import { getDb } from '../db/index.js';
import { newId, nowIso } from '../lib/ids.js';
import { encodeVector } from '../lib/vectors.js';
import type { Chunk } from '../ingest/chunker.js';
import type { DocumentIntegrity } from '../crypto/document-integrity.js';
import { appendAuditEntry, AUDIT_EVENTS, redactSubjectPayloads } from '../crypto/audit.js';
import { filenameCommitment } from '../crypto/hash.js';

interface DocumentRow {
  id: string;
  user_id: string;
  family_id: string;
  family_name: string;
  version: number;
  filename: string;
  mime_type: string;
  byte_size: number;
  sha256: string;
  storage_path: string;
  status: DocumentStatus;
  status_detail: string | null;
  page_count: number | null;
  overview: string | null;
  suggested_questions: string;
  has_scanned_pages: number;
  is_active: number;
  created_at: string;
  chunk_count: number;
  supersedes_version: number | null;
}

const SELECT_DOCUMENT = /* sql */ `
  SELECT d.*,
         f.name AS family_name,
         (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id) AS chunk_count,
         (SELECT MAX(p.version) FROM documents p
            WHERE p.family_id = d.family_id AND p.version < d.version) AS supersedes_version
  FROM documents d
  JOIN document_families f ON f.id = d.family_id
`;

const toSummary = (row: DocumentRow): DocumentSummary => ({
  id: row.id,
  familyId: row.family_id,
  familyName: row.family_name,
  version: row.version,
  isActive: row.is_active === 1,
  filename: row.filename,
  byteSize: row.byte_size,
  pageCount: row.page_count,
  chunkCount: row.chunk_count,
  status: row.status,
  statusDetail: row.status_detail,
  overview: row.overview,
  suggestedQuestions: JSON.parse(row.suggested_questions) as string[],
  hasScannedPages: row.has_scanned_pages === 1,
  createdAt: row.created_at,
  supersedesVersion: row.supersedes_version,
});

/** User-facing document reads are always scoped by user_id in SQL. */
export function listDocuments(userId: string): DocumentSummary[] {
  const rows = getDb()
    .prepare(`${SELECT_DOCUMENT} WHERE d.user_id = ? ORDER BY d.created_at DESC`)
    .all(userId) as DocumentRow[];
  return rows.map(toSummary);
}

export interface InterruptedIngest {
  userId: string;
  documentId: string;
}

/**
 * Startup-only maintenance scan. This is intentionally not scoped by user:
 * it must find every attempt orphaned by a restart. The write that follows
 * uses the row's own user id and stays scoped by `failIngestAttempt`.
 */
export function listInterruptedIngests(): InterruptedIngest[] {
  const rows = getDb()
    .prepare(
      `SELECT user_id, id FROM documents
        WHERE status IN ('queued', 'extracting', 'embedding')
        ORDER BY created_at ASC`,
    )
    .all() as { user_id: string; id: string }[];

  return rows.map((row) => ({ userId: row.user_id, documentId: row.id }));
}

export function getDocument(userId: string, documentId: string): DocumentSummary | null {
  const row = getDb()
    .prepare(`${SELECT_DOCUMENT} WHERE d.user_id = ? AND d.id = ?`)
    .get(userId, documentId) as DocumentRow | undefined;
  return row ? toSummary(row) : null;
}

export function getDocumentFile(
  userId: string,
  documentId: string,
): { storagePath: string; filename: string; mimeType: string; sha256: string } | null {
  const row = getDb()
    .prepare(
      'SELECT storage_path, filename, mime_type, sha256 FROM documents WHERE user_id = ? AND id = ?',
    )
    .get(userId, documentId) as
    | { storage_path: string; filename: string; mime_type: string; sha256: string }
    | undefined;
  return row
    ? {
        storagePath: row.storage_path,
        filename: row.filename,
        mimeType: row.mime_type,
        sha256: row.sha256,
      }
    : null;
}

export interface StoredIntegrity {
  fileSha256: string;
  textSha256: string | null;
  merkleRoot: string | null;
  leafCount: number | null;
  commitment: string | null;
  extractorVersion: string | null;
  chunkerVersion: string | null;
}

/**
 * Integrity metadata as stored. Null fields mean the document has not been
 * through a successful ingestion, which is a distinct state from a mismatch.
 */
export function getDocumentIntegrity(userId: string, documentId: string): StoredIntegrity | null {
  const row = getDb()
    .prepare(
      `SELECT sha256, text_sha256, merkle_root, leaf_count, commitment,
              extractor_version, chunker_version
         FROM documents WHERE user_id = ? AND id = ?`,
    )
    .get(userId, documentId) as
    | {
        sha256: string;
        text_sha256: string | null;
        merkle_root: string | null;
        leaf_count: number | null;
        commitment: string | null;
        extractor_version: string | null;
        chunker_version: string | null;
      }
    | undefined;

  return row
    ? {
        fileSha256: row.sha256,
        textSha256: row.text_sha256,
        merkleRoot: row.merkle_root,
        leafCount: row.leaf_count,
        commitment: row.commitment,
        extractorVersion: row.extractor_version,
        chunkerVersion: row.chunker_version,
      }
    : null;
}

export interface StoredChunk {
  id: string;
  ordinal: number;
  leafIndex: number | null;
  contentHash: string | null;
  pageStart: number;
  pageEnd: number;
  heading: string | null;
  content: string;
}

/** Leaves in tree order, which is what proof generation will need later. */
export function listDocumentChunks(userId: string, documentId: string): StoredChunk[] {
  const rows = getDb()
    .prepare(
      `SELECT id, ordinal, leaf_index, content_hash, page_start, page_end, heading, content
         FROM chunks WHERE user_id = ? AND document_id = ?
        ORDER BY leaf_index ASC, ordinal ASC`,
    )
    .all(userId, documentId) as {
    id: string;
    ordinal: number;
    leaf_index: number | null;
    content_hash: string | null;
    page_start: number;
    page_end: number;
    heading: string | null;
    content: string;
  }[];

  return rows.map((row) => ({
    id: row.id,
    ordinal: row.ordinal,
    leafIndex: row.leaf_index,
    contentHash: row.content_hash,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    heading: row.heading,
    content: row.content,
  }));
}

export const findDocumentBySha = (userId: string, sha256: string): DocumentSummary | null => {
  const row = getDb()
    .prepare(`${SELECT_DOCUMENT} WHERE d.user_id = ? AND d.sha256 = ?`)
    .get(userId, sha256) as DocumentRow | undefined;
  return row ? toSummary(row) : null;
};

export function findFamilyByName(userId: string, name: string): { id: string } | null {
  const row = getDb()
    .prepare('SELECT id FROM document_families WHERE user_id = ? AND name = ?')
    .get(userId, name) as { id: string } | undefined;
  return row ?? null;
}

export interface ChunkProvenanceRow {
  chunkId: string;
  documentId: string;
  documentVersion: number;
  documentFilename: string;
  documentStatus: string;
  isActive: boolean;
  ordinal: number;
  leafIndex: number | null;
  contentHash: string | null;
  pageStart: number;
  pageEnd: number;
  heading: string | null;
  content: string;
  merkleRoot: string | null;
  leafCount: number | null;
}

/**
 * Everything needed to attest a set of chunks, read fresh and scoped to the
 * owner. Chunks that no longer exist are simply absent from the result, which
 * is how the caller tells deletion apart from a failed proof.
 */
export function getChunkProvenance(userId: string, chunkIds: string[]): ChunkProvenanceRow[] {
  if (chunkIds.length === 0) return [];
  const placeholders = chunkIds.map(() => '?').join(', ');
  const rows = getDb()
    .prepare(
      `SELECT c.id, c.ordinal, c.leaf_index, c.content_hash, c.page_start, c.page_end,
              c.heading, c.content, c.document_id,
              d.version, d.filename, d.status, d.is_active, d.merkle_root, d.leaf_count
         FROM chunks c
         JOIN documents d ON d.id = c.document_id
        WHERE c.user_id = ? AND c.id IN (${placeholders})`,
    )
    .all(userId, ...chunkIds) as {
    id: string;
    ordinal: number;
    leaf_index: number | null;
    content_hash: string | null;
    page_start: number;
    page_end: number;
    heading: string | null;
    content: string;
    document_id: string;
    version: number;
    filename: string;
    status: string;
    is_active: number;
    merkle_root: string | null;
    leaf_count: number | null;
  }[];

  return rows.map((row) => ({
    chunkId: row.id,
    documentId: row.document_id,
    documentVersion: row.version,
    documentFilename: row.filename,
    documentStatus: row.status,
    isActive: row.is_active === 1,
    ordinal: row.ordinal,
    leafIndex: row.leaf_index,
    contentHash: row.content_hash,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    heading: row.heading,
    content: row.content,
    merkleRoot: row.merkle_root,
    leafCount: row.leaf_count,
  }));
}

/**
 * A document's leaf digests in tree order. Digests only — no content — since
 * rebuilding the tree needs nothing else.
 */
export function listLeafHashes(userId: string, documentId: string): (string | null)[] {
  const rows = getDb()
    .prepare(
      `SELECT content_hash FROM chunks
        WHERE user_id = ? AND document_id = ?
        ORDER BY leaf_index ASC`,
    )
    .all(userId, documentId) as { content_hash: string | null }[];
  return rows.map((row) => row.content_hash);
}

export interface CreateDocumentInput {
  userId: string;
  familyId?: string;
  familyName: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  storagePath: string;
}

/**
 * A new upload starts inactive. It only replaces the previous version once
 * ingestion actually succeeds, so a failed upload never knocks a working
 * document out of retrieval.
 */
export function createDocument(input: CreateDocumentInput): DocumentSummary {
  const db = getDb();
  const id = newId();
  const createdAt = nowIso();

  db.transaction(() => {
    let familyId = input.familyId;
    let version = 0;
    if (familyId) {
      const owned = db
        .prepare('SELECT id FROM document_families WHERE id = ? AND user_id = ?')
        .get(familyId, input.userId);
      if (!owned) throw new Error('Unknown document family');
    } else {
      familyId = newId();
      db.prepare(
        'INSERT INTO document_families (id, user_id, name, created_at) VALUES (?, ?, ?, ?)',
      ).run(familyId, input.userId, input.familyName, createdAt);
    }

    const next = db
      .prepare('SELECT COALESCE(MAX(version), 0) + 1 AS version FROM documents WHERE family_id = ?')
      .get(familyId) as { version: number };
    version = next.version;

    db.prepare(
      `INSERT INTO documents
        (id, user_id, family_id, version, filename, mime_type, byte_size, sha256,
         storage_path, status, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?)`,
    ).run(
      id,
      input.userId,
      familyId,
      next.version,
      input.filename,
      input.mimeType,
      input.byteSize,
      input.sha256,
      input.storagePath,
      createdAt,
    );

    // Recorded in the same transaction as the row it describes: if signing or
    // insertion fails, the upload is rolled back rather than going unlogged.
    appendAuditEntry({
      userId: input.userId,
      eventType: AUDIT_EVENTS.DocumentUploaded,
      subjectId: id,
      payload: {
        familyId,
        version,
        filenameHash: filenameCommitment(input.filename),
        fileSha256: input.sha256,
        byteSize: input.byteSize,
        mimeType: input.mimeType,
      },
    });
  })();

  const created = getDocument(input.userId, id);
  if (!created) throw new Error('Document disappeared after insert');
  return created;
}

export function setDocumentStatus(
  userId: string,
  documentId: string,
  status: DocumentStatus,
  statusDetail: string | null = null,
): void {
  getDb()
    .prepare('UPDATE documents SET status = ?, status_detail = ? WHERE id = ? AND user_id = ?')
    .run(status, statusDetail, documentId, userId);
}

export interface CommitIngestInput {
  chunks: Chunk[];
  embeddings: number[][];
  integrity: DocumentIntegrity;
  pageCount: number;
  hasScannedPages: boolean;
  overview: string | null;
  suggestedQuestions: string[];
}

/**
 * Writes the chunks, their leaf digests, the document's integrity metadata and
 * the version switch in **one transaction**.
 *
 * Doing this as a single commit is what makes retries safe. Previously chunks
 * landed in their own transaction before the document was finalised, so a
 * crash in between left rows belonging to a document that was never activated.
 * Now a failed ingestion leaves nothing behind, and re-running it replaces the
 * previous attempt wholesale rather than merging with it.
 *
 * Activation is part of the same commit, so a document can never be active
 * without the integrity metadata that describes it, and the previous version
 * keeps serving answers until this one is fully committed.
 */
export function commitIngestedDocument(
  userId: string,
  documentId: string,
  input: CommitIngestInput,
): void {
  const { chunks, embeddings, integrity } = input;

  // Fail before opening a transaction: these would mean a pipeline bug, and a
  // mismatch here would silently store leaves that do not match the root.
  if (chunks.length !== embeddings.length) {
    throw new Error(
      `Expected one embedding per chunk, got ${embeddings.length} for ${chunks.length} chunks`,
    );
  }
  if (chunks.length !== integrity.leafHashes.length) {
    throw new Error(
      `Expected one leaf digest per chunk, got ${integrity.leafHashes.length} for ${chunks.length} chunks`,
    );
  }
  if (integrity.leafCount !== chunks.length) {
    throw new Error(
      `Integrity leaf count ${integrity.leafCount} does not match ${chunks.length} chunks`,
    );
  }

  const db = getDb();
  const insert = db.prepare(
    `INSERT INTO chunks
      (id, user_id, document_id, ordinal, page_start, page_end, heading, content,
       embedding, content_hash, leaf_index, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const createdAt = nowIso();

  db.transaction(() => {
    const row = db
      .prepare('SELECT family_id, version FROM documents WHERE id = ? AND user_id = ?')
      .get(documentId, userId) as { family_id: string; version: number } | undefined;
    if (!row) throw new Error('Document not found, or not owned by this user');

    // The version this one is about to supersede, read before the switch.
    const superseded = db
      .prepare(
        `SELECT id, version FROM documents
          WHERE family_id = ? AND user_id = ? AND id != ? AND is_active = 1
          ORDER BY version DESC LIMIT 1`,
      )
      .get(row.family_id, userId, documentId) as { id: string; version: number } | undefined;

    db.prepare('DELETE FROM chunks WHERE document_id = ? AND user_id = ?').run(documentId, userId);

    chunks.forEach((chunk, index) => {
      const vector = embeddings[index];
      insert.run(
        newId(),
        userId,
        documentId,
        chunk.ordinal,
        chunk.pageStart,
        chunk.pageEnd,
        chunk.heading,
        chunk.content,
        vector ? encodeVector(vector) : null,
        integrity.leafHashes[index],
        index,
        createdAt,
      );
    });

    db.prepare('UPDATE documents SET is_active = 0 WHERE family_id = ? AND user_id = ?').run(
      row.family_id,
      userId,
    );
    db.prepare(
      `UPDATE documents
         SET status = 'ready', status_detail = NULL, page_count = ?, overview = ?,
             suggested_questions = ?, has_scanned_pages = ?, is_active = 1,
             text_sha256 = ?, merkle_root = ?, leaf_count = ?, commitment = ?,
             extractor_version = ?, chunker_version = ?
       WHERE id = ? AND user_id = ?`,
    ).run(
      input.pageCount,
      input.overview,
      JSON.stringify(input.suggestedQuestions),
      input.hasScannedPages ? 1 : 0,
      integrity.textSha256,
      integrity.merkleRoot,
      integrity.leafCount,
      integrity.commitment,
      integrity.extractorVersion,
      integrity.chunkerVersion,
      documentId,
      userId,
    );

    appendAuditEntry({
      userId,
      eventType: AUDIT_EVENTS.DocumentIngested,
      subjectId: documentId,
      payload: {
        familyId: row.family_id,
        version: row.version,
        merkleRoot: integrity.merkleRoot,
        commitment: integrity.commitment,
        leafCount: integrity.leafCount,
        textSha256: integrity.textSha256,
        pageCount: input.pageCount,
        extractorVersion: integrity.extractorVersion,
        chunkerVersion: integrity.chunkerVersion,
      },
    });

    if (superseded) {
      appendAuditEntry({
        userId,
        eventType: AUDIT_EVENTS.DocumentReplaced,
        subjectId: documentId,
        payload: {
          familyId: row.family_id,
          supersededDocumentId: superseded.id,
          supersededVersion: superseded.version,
          replacementVersion: row.version,
          replacementCommitment: integrity.commitment,
        },
      });
    }
  })();
}

/**
 * Records a failed attempt and clears whatever it left behind, atomically.
 * Keeping the rollback, the status and the log entry in one transaction means
 * a retry always starts from a known state.
 */
export function failIngestAttempt(userId: string, documentId: string, reason: string): void {
  const db = getDb();
  db.transaction(() => {
    const exists = db
      .prepare('SELECT 1 FROM documents WHERE id = ? AND user_id = ?')
      .get(documentId, userId);
    if (!exists) return;

    discardIngestAttemptRows(db, userId, documentId);
    db.prepare('UPDATE documents SET status = ?, status_detail = ? WHERE id = ? AND user_id = ?').run(
      'failed',
      reason,
      documentId,
      userId,
    );
    appendAuditEntry({
      userId,
      eventType: AUDIT_EVENTS.DocumentIngestFailed,
      subjectId: documentId,
      payload: { reason },
    });
  })();
}

/**
 * Clears a failed attempt's rows so a retry starts clean. Integrity columns go
 * with them: a document that is not ready must not carry a commitment.
 */
export function discardIngestAttempt(userId: string, documentId: string): void {
  const db = getDb();
  db.transaction(() => discardIngestAttemptRows(db, userId, documentId))();
}

function discardIngestAttemptRows(
  db: ReturnType<typeof getDb>,
  userId: string,
  documentId: string,
): void {
  db.prepare('DELETE FROM chunks WHERE document_id = ? AND user_id = ?').run(documentId, userId);
  db.prepare(
    `UPDATE documents
       SET text_sha256 = NULL, merkle_root = NULL, leaf_count = NULL, commitment = NULL,
           extractor_version = NULL, chunker_version = NULL, page_count = NULL,
           overview = NULL, suggested_questions = '[]', is_active = 0
     WHERE id = ? AND user_id = ?`,
  ).run(documentId, userId);
}

/**
 * Hard delete. The row goes (cascading to chunks and their embeddings), the
 * FTS index entry goes with it via trigger, and the file is unlinked from
 * disk. If the deleted version was the active one, the newest remaining ready
 * version in its family takes over.
 */
export function deleteDocument(userId: string, documentId: string): boolean {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT storage_path, family_id, is_active, version FROM documents WHERE id = ? AND user_id = ?',
    )
    .get(documentId, userId) as
    | { storage_path: string; family_id: string; is_active: number; version: number }
    | undefined;
  if (!row) return false;

  db.transaction(() => {
    db.prepare('DELETE FROM chunks WHERE document_id = ? AND user_id = ?').run(documentId, userId);
    db.prepare('DELETE FROM documents WHERE id = ? AND user_id = ?').run(documentId, userId);

    if (row.is_active === 1) {
      const replacement = db
        .prepare(
          `SELECT id FROM documents
            WHERE family_id = ? AND user_id = ? AND status = 'ready'
            ORDER BY version DESC LIMIT 1`,
        )
        .get(row.family_id, userId) as { id: string } | undefined;
      if (replacement) {
        db.prepare('UPDATE documents SET is_active = 1 WHERE id = ?').run(replacement.id);
      }
    }

    const remaining = db
      .prepare('SELECT COUNT(*) AS count FROM documents WHERE family_id = ?')
      .get(row.family_id) as { count: number };
    if (remaining.count === 0) {
      db.prepare('DELETE FROM document_families WHERE id = ? AND user_id = ?').run(
        row.family_id,
        userId,
      );
    }

    // The deletion itself is logged, then every earlier payload about this
    // document is redacted. The entry hashes and payload digests stay, so the
    // chain still verifies while the metadata it described is gone.
    const entry = appendAuditEntry({
      userId,
      eventType: AUDIT_EVENTS.DocumentDeleted,
      subjectId: documentId,
      payload: { familyId: row.family_id, version: row.version },
    });
    redactSubjectPayloads(userId, documentId, { exceptEntryIds: [entry.id] });
  })();

  fs.rmSync(row.storage_path, { force: true });
  return true;
}
