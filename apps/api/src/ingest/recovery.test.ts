import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createUser } from '../auth/users.repository.js';
import { config } from '../config.js';
import { AUDIT_EVENTS, listAuditEntries, verifyAuditChain } from '../crypto/audit.js';
import { computeDocumentIntegrity } from '../crypto/document-integrity.js';
import { sha256 } from '../crypto/hash.js';
import { closeDb, getDb } from '../db/index.js';
import {
  commitIngestedDocument,
  createDocument,
  getDocument,
  getDocumentIntegrity,
  listDocumentChunks,
  setDocumentStatus,
} from '../documents/documents.repository.js';
import { newId, nowIso } from '../lib/ids.js';
import { INTERRUPTED_INGEST_REASON, recoverInterruptedIngests } from './recovery.js';

const INTERRUPTED_STATUSES = ['queued', 'extracting', 'embedding'] as const;

let alice: string;
let counter = 0;

function storagePath(filename: string): string {
  counter += 1;
  return path.join(config.storageDir, alice, `${counter}-${filename}`);
}

function seedReadyVersion(filename: string, content: string) {
  const document = createDocument({
    userId: alice,
    familyName: path.basename(filename, path.extname(filename)),
    filename,
    mimeType: 'text/plain',
    byteSize: content.length,
    sha256: sha256(content),
    storagePath: storagePath(filename),
  });

  const chunks = [
    { ordinal: 0, content, pageStart: 1, pageEnd: 1, heading: null },
  ];
  commitIngestedDocument(alice, document.id, {
    chunks,
    embeddings: [[1, 0, 0]],
    integrity: computeDocumentIntegrity({
      fileSha256: sha256(content),
      extractedText: content,
      chunks,
      extractorVersion: 'test-extractor@1+000000000000',
      chunkerVersion: 'test-chunker@1+000000000000',
    }),
    pageCount: 1,
    hasScannedPages: false,
    overview: null,
    suggestedQuestions: [],
  });

  return document;
}

function seedInterruptedAttempt(status: (typeof INTERRUPTED_STATUSES)[number]) {
  const current = seedReadyVersion('handbook.txt', 'Current edition rules.');
  const interrupted = createDocument({
    userId: alice,
    familyId: current.familyId,
    familyName: 'handbook',
    filename: `handbook-${status}.txt`,
    mimeType: 'text/plain',
    byteSize: 10,
    sha256: sha256(`interrupted-${status}`),
    storagePath: storagePath(`handbook-${status}.txt`),
  });

  setDocumentStatus(alice, interrupted.id, status);

  // Simulate rows that a crash may have left behind before the attempt was
  // rolled back. Recovery must clear them, not merge them into a retry.
  const db = getDb();
  db.prepare(
    `INSERT INTO chunks
       (id, user_id, document_id, ordinal, page_start, page_end, heading, content,
        embedding, content_hash, leaf_index, created_at)
     VALUES (?, ?, ?, 0, 1, 1, NULL, 'stale attempt', NULL, ?, 0, ?)`,
  ).run(newId(), alice, interrupted.id, 'a'.repeat(64), nowIso());
  db.prepare(
    `UPDATE documents
        SET text_sha256 = ?, merkle_root = ?, leaf_count = ?, commitment = ?,
            extractor_version = ?, chunker_version = ?
      WHERE id = ? AND user_id = ?`,
  ).run(
    'b'.repeat(64),
    'c'.repeat(64),
    1,
    'd'.repeat(64),
    'test-extractor@1+000000000000',
    'test-chunker@1+000000000000',
    interrupted.id,
    alice,
  );

  return { current, interrupted };
}

beforeAll(() => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${config.databasePath}${suffix}`, { force: true });
  }
  fs.rmSync(config.storageDir, { recursive: true, force: true });
  getDb();
});

beforeEach(() => {
  getDb().exec(
    'DELETE FROM chunks; DELETE FROM documents; DELETE FROM document_families; DELETE FROM audit_log; DELETE FROM audit_keys; DELETE FROM users;',
  );
  alice = createUser(`alice-${Math.random()}@example.com`, 'hash').id;
});

describe.each(INTERRUPTED_STATUSES)('startup recovery for %s documents', (status) => {
  it('marks the attempt failed and clears its leftovers', () => {
    const { current, interrupted } = seedInterruptedAttempt(status);
    expect(getDocument(alice, interrupted.id)?.status).toBe(status);
    expect(listDocumentChunks(alice, interrupted.id)).toHaveLength(1);

    expect(recoverInterruptedIngests()).toBe(1);

    const failed = getDocument(alice, interrupted.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.statusDetail).toBe(INTERRUPTED_INGEST_REASON);
    expect(failed?.isActive).toBe(false);

    expect(listDocumentChunks(alice, interrupted.id)).toHaveLength(0);
    const integrity = getDocumentIntegrity(alice, interrupted.id);
    expect(integrity?.textSha256).toBeNull();
    expect(integrity?.merkleRoot).toBeNull();
    expect(integrity?.leafCount).toBeNull();
    expect(integrity?.commitment).toBeNull();
    expect(integrity?.extractorVersion).toBeNull();
    expect(integrity?.chunkerVersion).toBeNull();

    expect(getDocument(alice, current.id)?.isActive).toBe(true);

    const failure = listAuditEntries(alice).find(
      (entry) =>
        entry.subjectId === interrupted.id &&
        entry.eventType === AUDIT_EVENTS.DocumentIngestFailed,
    );
    expect(failure?.payload).toEqual({ reason: INTERRUPTED_INGEST_REASON });
    expect(verifyAuditChain(alice).status).toBe('verified');
  });
});

describe('startup recovery failure', () => {
  it('propagates the error so startup can abort before listening', () => {
    const { interrupted } = seedInterruptedAttempt('queued');

    expect(() =>
      recoverInterruptedIngests(() => {
        throw new Error('audit unavailable');
      }),
    ).toThrow('audit unavailable');

    expect(getDocument(alice, interrupted.id)?.status).toBe('queued');
  });
});
