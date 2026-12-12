import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createUser } from '../auth/users.repository.js';
import { config } from '../config.js';
import { AUDIT_EVENTS, listAuditEntries, verifyAuditChain } from '../crypto/audit.js';
import { recomputeIntegrity, verifyChunkHash } from '../crypto/document-integrity.js';
import { sha256, type Hex } from '../crypto/hash.js';
import { createMerkleProof, merkleRootOf, verifyMerkleProof } from '../crypto/merkle.js';
import { closeDb, getDb } from '../db/index.js';
import { LATEST_VERSION } from '../db/migrations.js';
import {
  createDocument,
  deleteDocument,
  getDocument,
  getDocumentIntegrity,
  listDocumentChunks,
} from '../documents/documents.repository.js';
import { normalize } from '../lib/vectors.js';
import { searchChunks } from '../retrieval/search.js';
import { setEmbeddingProvider, type EmbeddingProvider } from './embeddings.js';
import { ingestDocument } from './pipeline.js';

/** Deterministic embedder: keeps these tests offline and fast. */
const DIMENSIONS = 32;
const stubProvider: EmbeddingProvider = {
  id: 'stub',
  dimensions: DIMENSIONS,
  async embedDocuments(texts) {
    return texts.map(embedText);
  },
  async embedQuery(text) {
    return embedText(text);
  },
};

function embedText(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let hash = 0;
    for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) % 100_000;
    const index = hash % DIMENSIONS;
    vector[index] = (vector[index] as number) + 1;
  }
  return normalize(vector);
}

let counter = 0;

/** Writes a file to storage and registers it, exactly as the upload route does. */
function stageUpload(
  userId: string,
  options: { filename: string; content: string; familyId?: string },
) {
  counter += 1;
  const userDir = path.join(config.storageDir, userId);
  fs.mkdirSync(userDir, { recursive: true });
  const storagePath = path.join(userDir, `${counter}${path.extname(options.filename)}`);
  fs.writeFileSync(storagePath, options.content);

  const document = createDocument({
    userId,
    ...(options.familyId ? { familyId: options.familyId } : {}),
    familyName: path.basename(options.filename, path.extname(options.filename)),
    filename: options.filename,
    mimeType: 'text/plain',
    byteSize: Buffer.byteLength(options.content),
    sha256: sha256(options.content),
    storagePath,
  });

  return { ...document, storagePath };
}

const POLICY = [
  'TRAVEL POLICY',
  '',
  'The daily travel allowance is 65 euros per day.',
  'Receipts must be submitted within 30 days of return.',
  '',
  'Region | 2023 | 2024',
  'Europe | 1000 | 1200',
  'Asia | 800 | 950',
].join('\n');

let alice: string;
let bob: string;

beforeAll(() => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${config.databasePath}${suffix}`, { force: true });
  }
  fs.rmSync(config.storageDir, { recursive: true, force: true });
  getDb();
  setEmbeddingProvider(stubProvider);
});

beforeEach(() => {
  getDb().exec(
    'DELETE FROM chunks; DELETE FROM documents; DELETE FROM document_families; DELETE FROM audit_log; DELETE FROM audit_keys; DELETE FROM users;',
  );
  alice = createUser(`alice-${Math.random()}@example.com`, 'hash').id;
  bob = createUser(`bob-${Math.random()}@example.com`, 'hash').id;
});

describe('migrations', () => {
  it('brings the database to the latest version', () => {
    expect(getDb().pragma('user_version', { simple: true })).toBe(LATEST_VERSION);
  });

  it('creates the integrity columns the pipeline writes to', () => {
    const documentColumns = (getDb().pragma('table_info(documents)') as { name: string }[]).map(
      (column) => column.name,
    );
    const chunkColumns = (getDb().pragma('table_info(chunks)') as { name: string }[]).map(
      (column) => column.name,
    );

    expect(documentColumns).toEqual(
      expect.arrayContaining([
        'text_sha256',
        'merkle_root',
        'leaf_count',
        'commitment',
        'extractor_version',
        'chunker_version',
      ]),
    );
    expect(chunkColumns).toEqual(expect.arrayContaining(['content_hash', 'leaf_index']));
  });

  it('is idempotent when run again on the same database', () => {
    const before = getDb().pragma('user_version', { simple: true });
    getDb(); // no-op: already migrated
    expect(getDb().pragma('user_version', { simple: true })).toBe(before);
  });
});

describe('successful ingestion', () => {
  it('records integrity metadata and activates the document', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    const document = getDocument(alice, staged.id);
    expect(document?.status).toBe('ready');
    expect(document?.isActive).toBe(true);
    expect(document?.chunkCount).toBeGreaterThan(0);

    const integrity = getDocumentIntegrity(alice, staged.id);
    expect(integrity?.fileSha256).toBe(sha256(POLICY));
    expect(integrity?.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
    expect(integrity?.commitment).toMatch(/^[0-9a-f]{64}$/);
    expect(integrity?.textSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(integrity?.leafCount).toBe(document?.chunkCount);
    expect(integrity?.extractorVersion).toMatch(/^plain-text@1\+[0-9a-f]{12}$/);
    expect(integrity?.chunkerVersion).toMatch(/^structure-chunker@1\+[0-9a-f]{12}$/);
  });

  it('stores a leaf digest and a tree position for every chunk', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    const chunks = listDocumentChunks(alice, staged.id);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.map((chunk) => chunk.leafIndex)).toEqual(chunks.map((_, index) => index));
    for (const chunk of chunks) {
      expect(chunk.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('keeps the table rows readable in the committed text', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    const combined = listDocumentChunks(alice, staged.id)
      .map((chunk) => chunk.content)
      .join('\n');
    expect(combined).toContain('Europe | 1000 | 1200');
  });

  it('leaves retrieval working exactly as before', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    const results = await searchChunks(alice, 'daily travel allowance euros');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.content).toContain('65 euros');
  });
});

describe('chunk hash verification', () => {
  it('verifies every stored chunk against its stored digest', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    for (const chunk of listDocumentChunks(alice, staged.id)) {
      expect(verifyChunkHash(chunk, chunk.contentHash)).toBe(true);
    }
  });

  it('detects a chunk whose text was edited in the database', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    getDb()
      .prepare('UPDATE chunks SET content = ? WHERE document_id = ? AND leaf_index = 0')
      .run('The daily travel allowance is 650 euros per day.', staged.id);

    const [first] = listDocumentChunks(alice, staged.id);
    expect(verifyChunkHash(first!, first!.contentHash)).toBe(false);
  });

  it('detects a chunk whose page range was moved', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    getDb()
      .prepare('UPDATE chunks SET page_start = 99, page_end = 99 WHERE document_id = ?')
      .run(staged.id);

    const [first] = listDocumentChunks(alice, staged.id);
    expect(verifyChunkHash(first!, first!.contentHash)).toBe(false);
  });
});

describe('merkle root consistency', () => {
  it('rebuilds the stored root from the stored leaves', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    const leaves = listDocumentChunks(alice, staged.id).map((chunk) => chunk.contentHash as Hex);
    const integrity = getDocumentIntegrity(alice, staged.id);

    expect(merkleRootOf(leaves)).toBe(integrity?.merkleRoot);
  });

  it('rebuilds the stored commitment from the stored metadata', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    const integrity = getDocumentIntegrity(alice, staged.id);
    const result = recomputeIntegrity({
      leafHashes: listDocumentChunks(alice, staged.id).map((chunk) => chunk.contentHash as Hex),
      fileSha256: integrity?.fileSha256 as Hex,
      textSha256: integrity?.textSha256 as Hex,
      extractorVersion: integrity?.extractorVersion as string,
      chunkerVersion: integrity?.chunkerVersion as string,
      storedMerkleRoot: integrity?.merkleRoot,
      storedCommitment: integrity?.commitment,
    });

    expect(result.rootMatches).toBe(true);
    expect(result.commitmentMatches).toBe(true);
  });

  it('produces a proof for each leaf that checks against the stored root', async () => {
    const long = Array.from(
      { length: 90 },
      (_, i) => `Clause ${i}: the supplier shall deliver within the agreed window.`,
    ).join('\n');
    const staged = stageUpload(alice, { filename: 'contract.txt', content: long });
    await ingestDocument(alice, staged.id);

    const leaves = listDocumentChunks(alice, staged.id).map((chunk) => chunk.contentHash as Hex);
    const root = getDocumentIntegrity(alice, staged.id)?.merkleRoot as Hex;
    expect(leaves.length).toBeGreaterThan(1);

    leaves.forEach((leafHash, index) => {
      const proof = createMerkleProof(leaves, index);
      expect(verifyMerkleProof({ leafHash, proof, expectedRoot: root })).toBe(true);
    });
  });

  it('gives a single-chunk document a usable root and proof', async () => {
    const staged = stageUpload(alice, { filename: 'note.txt', content: 'One short note.' });
    await ingestDocument(alice, staged.id);

    const leaves = listDocumentChunks(alice, staged.id).map((chunk) => chunk.contentHash as Hex);
    const integrity = getDocumentIntegrity(alice, staged.id);

    expect(leaves).toHaveLength(1);
    expect(integrity?.leafCount).toBe(1);
    expect(integrity?.merkleRoot).not.toBe(leaves[0]);
    expect(
      verifyMerkleProof({
        leafHash: leaves[0] as Hex,
        proof: createMerkleProof(leaves, 0),
        expectedRoot: integrity?.merkleRoot as Hex,
      }),
    ).toBe(true);
  });
});

describe('version replacement', () => {
  it('gives the new version its own independent integrity metadata', async () => {
    const v1 = stageUpload(alice, {
      filename: 'policy.txt',
      content: 'The daily travel allowance is 40 euros per day.',
    });
    await ingestDocument(alice, v1.id);
    const firstIntegrity = getDocumentIntegrity(alice, v1.id);

    const v2 = stageUpload(alice, {
      filename: 'policy.txt',
      familyId: v1.familyId,
      content: 'The daily travel allowance is 65 euros per day.',
    });
    await ingestDocument(alice, v2.id);
    const secondIntegrity = getDocumentIntegrity(alice, v2.id);

    expect(secondIntegrity?.merkleRoot).not.toBe(firstIntegrity?.merkleRoot);
    expect(secondIntegrity?.commitment).not.toBe(firstIntegrity?.commitment);
    expect(secondIntegrity?.fileSha256).not.toBe(firstIntegrity?.fileSha256);

    // The superseded version keeps its own record intact.
    expect(getDocumentIntegrity(alice, v1.id)).toEqual(firstIntegrity);
    expect(getDocument(alice, v1.id)?.isActive).toBe(false);
    expect(getDocument(alice, v2.id)?.isActive).toBe(true);
  });

  it('answers only from the new version after replacement', async () => {
    const v1 = stageUpload(alice, {
      filename: 'policy.txt',
      content: 'The daily travel allowance is 40 euros per day.',
    });
    await ingestDocument(alice, v1.id);
    const v2 = stageUpload(alice, {
      filename: 'policy.txt',
      familyId: v1.familyId,
      content: 'The daily travel allowance is 65 euros per day.',
    });
    await ingestDocument(alice, v2.id);

    const results = await searchChunks(alice, 'daily travel allowance euros per day');
    expect(results).toHaveLength(1);
    expect(results[0]?.content).toContain('65 euros');
  });

  it('gives identical content in two families identical roots but distinct commitments', async () => {
    const first = stageUpload(alice, { filename: 'a.txt', content: 'Same words here.' });
    await ingestDocument(alice, first.id);
    // A different family and a different file digest, same extracted text.
    const second = stageUpload(alice, { filename: 'b.txt', content: 'Same words here. ' });
    await ingestDocument(alice, second.id);

    const one = getDocumentIntegrity(alice, first.id);
    const two = getDocumentIntegrity(alice, second.id);
    expect(one?.merkleRoot).toBe(two?.merkleRoot); // chunker trims, so leaves match
    expect(one?.commitment).not.toBe(two?.commitment); // file digests differ
  });
});

describe('failure and retry', () => {
  it('fails a document with no extractable text and commits nothing', async () => {
    const staged = stageUpload(alice, { filename: 'blank.txt', content: '   \n\n  ' });
    await ingestDocument(alice, staged.id);

    const document = getDocument(alice, staged.id);
    expect(document?.status).toBe('failed');
    expect(document?.isActive).toBe(false);
    expect(document?.statusDetail).toMatch(/No readable text/);

    expect(listDocumentChunks(alice, staged.id)).toHaveLength(0);
    const integrity = getDocumentIntegrity(alice, staged.id);
    expect(integrity?.merkleRoot).toBeNull();
    expect(integrity?.commitment).toBeNull();
    expect(integrity?.leafCount).toBeNull();
  });

  it('fails without partial state when the file is missing from storage', async () => {
    const staged = stageUpload(alice, { filename: 'gone.txt', content: POLICY });
    fs.rmSync(staged.storagePath);

    await ingestDocument(alice, staged.id);

    expect(getDocument(alice, staged.id)?.status).toBe('failed');
    expect(listDocumentChunks(alice, staged.id)).toHaveLength(0);
    expect(getDocumentIntegrity(alice, staged.id)?.commitment).toBeNull();
  });

  it('fails when the stored bytes no longer match the recorded digest', async () => {
    const staged = stageUpload(alice, { filename: 'swapped.txt', content: POLICY });
    fs.writeFileSync(staged.storagePath, 'Entirely different content.');

    await ingestDocument(alice, staged.id);

    const document = getDocument(alice, staged.id);
    expect(document?.status).toBe('failed');
    expect(document?.statusDetail).toMatch(/no longer matches the digest/);
    expect(getDocumentIntegrity(alice, staged.id)?.commitment).toBeNull();
  });

  it('succeeds cleanly on retry after a failure', async () => {
    const staged = stageUpload(alice, { filename: 'late.txt', content: '   ' });
    await ingestDocument(alice, staged.id);
    expect(getDocument(alice, staged.id)?.status).toBe('failed');

    // The same document, repaired at source and re-queued.
    fs.writeFileSync(staged.storagePath, POLICY);
    getDb()
      .prepare('UPDATE documents SET sha256 = ? WHERE id = ?')
      .run(sha256(POLICY), staged.id);

    await ingestDocument(alice, staged.id);

    const document = getDocument(alice, staged.id);
    expect(document?.status).toBe('ready');
    expect(document?.isActive).toBe(true);

    const leaves = listDocumentChunks(alice, staged.id).map((chunk) => chunk.contentHash as Hex);
    expect(merkleRootOf(leaves)).toBe(getDocumentIntegrity(alice, staged.id)?.merkleRoot);
  });

  it('is idempotent when a successful ingestion is run twice', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);
    const first = getDocumentIntegrity(alice, staged.id);
    const firstCount = listDocumentChunks(alice, staged.id).length;

    await ingestDocument(alice, staged.id);
    const second = getDocumentIntegrity(alice, staged.id);

    expect(second).toEqual(first);
    expect(listDocumentChunks(alice, staged.id)).toHaveLength(firstCount);
    expect(getDocument(alice, staged.id)?.isActive).toBe(true);
  });

  it('leaves the previous version serving answers when a replacement fails', async () => {
    const v1 = stageUpload(alice, {
      filename: 'manual.txt',
      content: 'Shutdown requires two operators.',
    });
    await ingestDocument(alice, v1.id);

    const v2 = stageUpload(alice, {
      filename: 'manual.txt',
      familyId: v1.familyId,
      content: '  ',
    });
    await ingestDocument(alice, v2.id);

    expect(getDocument(alice, v2.id)?.status).toBe('failed');
    expect(getDocument(alice, v1.id)?.isActive).toBe(true);

    const results = await searchChunks(alice, 'shutdown requires operators');
    expect(results[0]?.content).toContain('two operators');
  });
});

describe('isolation is unchanged', () => {
  it('does not expose another user’s committed document or its integrity', async () => {
    const staged = stageUpload(bob, { filename: 'bob-policy.txt', content: POLICY });
    await ingestDocument(bob, staged.id);

    expect(getDocument(alice, staged.id)).toBeNull();
    expect(getDocumentIntegrity(alice, staged.id)).toBeNull();
    expect(listDocumentChunks(alice, staged.id)).toHaveLength(0);
    expect(await searchChunks(alice, 'daily travel allowance euros')).toHaveLength(0);
  });
});

describe('audit trail is written by the real document flow', () => {
  const eventsFor = (userId: string) =>
    listAuditEntries(userId).map((entry) => entry.eventType);

  it('records the upload and the successful ingestion', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    expect(eventsFor(alice)).toEqual([AUDIT_EVENTS.DocumentUploaded]);

    await ingestDocument(alice, staged.id);

    expect(eventsFor(alice)).toEqual([
      AUDIT_EVENTS.DocumentUploaded,
      AUDIT_EVENTS.DocumentIngested,
    ]);
    expect(verifyAuditChain(alice).status).toBe('verified');
  });

  it('records the file name as a digest, never in the clear', () => {
    stageUpload(alice, { filename: 'acquisition-termsheet.txt', content: POLICY });
    const stored = JSON.stringify(listAuditEntries(alice));

    expect(stored).not.toMatch(/acquisition/);
    expect(stored).toMatch(/filenameHash/);
  });

  it('records the commitment alongside the ingestion entry', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    const ingested = listAuditEntries(alice).find(
      (entry) => entry.eventType === AUDIT_EVENTS.DocumentIngested,
    );
    expect(ingested?.payload?.commitment).toBe(getDocumentIntegrity(alice, staged.id)?.commitment);
  });

  it('records a replacement when a new version supersedes an old one', async () => {
    const v1 = stageUpload(alice, { filename: 'policy.txt', content: 'Allowance is 40 euros.' });
    await ingestDocument(alice, v1.id);
    const v2 = stageUpload(alice, {
      filename: 'policy.txt',
      familyId: v1.familyId,
      content: 'Allowance is 65 euros.',
    });
    await ingestDocument(alice, v2.id);

    const replacement = listAuditEntries(alice).find(
      (entry) => entry.eventType === AUDIT_EVENTS.DocumentReplaced,
    );
    expect(replacement?.payload?.supersededDocumentId).toBe(v1.id);
    expect(replacement?.payload?.supersededVersion).toBe(1);
    expect(verifyAuditChain(alice).status).toBe('verified');
  });

  it('records a failed ingestion with its reason and nothing else', async () => {
    const staged = stageUpload(alice, { filename: 'blank.txt', content: '   ' });
    await ingestDocument(alice, staged.id);

    const failure = listAuditEntries(alice).find(
      (entry) => entry.eventType === AUDIT_EVENTS.DocumentIngestFailed,
    );
    expect(failure?.payload).toEqual({ reason: expect.stringMatching(/No readable text/) });
    expect(verifyAuditChain(alice).status).toBe('verified');
  });

  it('logs the deletion and redacts the earlier payloads, keeping the chain valid', async () => {
    const staged = stageUpload(alice, { filename: 'policy.txt', content: POLICY });
    await ingestDocument(alice, staged.id);

    expect(deleteDocument(alice, staged.id)).toBe(true);

    const result = verifyAuditChain(alice);
    expect(result.status).toBe('verified');
    expect(result.entries.map((entry) => entry.eventType)).toEqual([
      AUDIT_EVENTS.DocumentUploaded,
      AUDIT_EVENTS.DocumentIngested,
      AUDIT_EVENTS.DocumentDeleted,
    ]);
    // The record that it happened survives; what it described does not.
    expect(result.entries.map((entry) => entry.evidence)).toEqual([
      'redacted',
      'redacted',
      'present',
    ]);
    expect(result.entries.every((entry) => entry.status === 'valid')).toBe(true);
  });

  it('keeps each user’s trail on its own chain', async () => {
    const aliceDoc = stageUpload(alice, { filename: 'a.txt', content: POLICY });
    const bobDoc = stageUpload(bob, { filename: 'b.txt', content: POLICY });
    await ingestDocument(alice, aliceDoc.id);
    await ingestDocument(bob, bobDoc.id);

    expect(listAuditEntries(alice)).toHaveLength(2);
    expect(listAuditEntries(bob)).toHaveLength(2);
    expect(listAuditEntries(alice).map((entry) => entry.seq)).toEqual([1, 2]);
    expect(listAuditEntries(bob).map((entry) => entry.seq)).toEqual([1, 2]);
    expect(verifyAuditChain(alice).status).toBe('verified');
    expect(verifyAuditChain(bob).status).toBe('verified');
  });
});
