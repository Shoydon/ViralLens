import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createUser } from '../auth/users.repository.js';
import { config } from '../config.js';
import { closeDb, getDb } from '../db/index.js';
import {
  createDocument,
  deleteDocument,
  getDocumentIntegrity,
  listDocumentChunks,
} from '../documents/documents.repository.js';
import { setEmbeddingProvider, type EmbeddingProvider } from '../ingest/embeddings.js';
import { ingestDocument } from '../ingest/pipeline.js';
import { normalize } from '../lib/vectors.js';
import { sha256, type Hex } from './hash.js';
import { verifyMerkleProof } from './merkle.js';
import { attestChunks, proofForChunk } from './provenance.js';

const DIMENSIONS = 16;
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
    vector[hash % DIMENSIONS] = (vector[hash % DIMENSIONS] as number) + 1;
  }
  return normalize(vector);
}

const LEASE = [
  'LEASE AGREEMENT',
  '',
  'Rent is payable on the first day of each month.',
  'The notice period for termination is 60 days.',
  'Liability is capped at 50000 euros.',
].join('\n');

/** Long enough to chunk several times over, so trees have real depth. */
const manyClauses = (count = 200): string =>
  Array.from(
    { length: count },
    (_, i) =>
      `Clause ${i}: the supplier shall deliver the goods within the agreed window and notify the buyer in writing.`,
  ).join('\n');

let counter = 0;

function stageUpload(
  userId: string,
  options: { filename: string; content: string; familyId?: string },
) {
  counter += 1;
  const userDir = path.join(config.storageDir, userId);
  fs.mkdirSync(userDir, { recursive: true });
  const storagePath = path.join(userDir, `${counter}.txt`);
  fs.writeFileSync(storagePath, options.content);

  return createDocument({
    userId,
    ...(options.familyId ? { familyId: options.familyId } : {}),
    familyName: path.basename(options.filename, '.txt'),
    filename: options.filename,
    mimeType: 'text/plain',
    byteSize: Buffer.byteLength(options.content),
    sha256: sha256(options.content),
    storagePath,
  });
}

async function ingested(userId: string, content = LEASE, familyId?: string) {
  const document = stageUpload(userId, {
    filename: 'lease.txt',
    content,
    ...(familyId ? { familyId } : {}),
  });
  await ingestDocument(userId, document.id);
  return document;
}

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

describe('valid attestation', () => {
  it('verifies every chunk of a freshly ingested document', async () => {
    const document = await ingested(alice);
    const chunkIds = listDocumentChunks(alice, document.id).map((chunk) => chunk.id);

    const results = attestChunks(alice, chunkIds);

    expect(results.size).toBe(chunkIds.length);
    for (const chunkId of chunkIds) {
      const result = results.get(chunkId);
      expect(result?.attestation.state).toBe('verified');
      expect(result?.attestation.documentStatus).toBe('current');
      expect(result?.attestation.provesExcerptCameFromProcessedDocument).toBe(true);
      expect(result?.binding?.merkleRoot).toBe(getDocumentIntegrity(alice, document.id)?.merkleRoot);
    }
  });

  it('never claims to prove authenticity or correctness', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    const { attestation } = attestChunks(alice, [chunk!.id]).get(chunk!.id)!;

    expect(attestation.provesDocumentIsAuthentic).toBe(false);
    expect(attestation.provesAnswerIsCorrect).toBe(false);
    expect(attestation.note).toMatch(/committed Merkle root/);
  });

  it('stamps when the attestation was made', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    const { attestation } = attestChunks(alice, [chunk!.id]).get(chunk!.id)!;

    expect(Number.isNaN(Date.parse(attestation.attestedAt))).toBe(false);
  });

  it('returns a replayable proof from the verification endpoint path', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);

    const response = proofForChunk(alice, chunk!.id, { includeLeaf: true });

    expect(response.attestation.state).toBe('verified');
    expect(response.proof).not.toBeNull();
    expect(response.leaf?.content).toBe(chunk!.content);
    // Replayed independently, exactly as a third party would.
    expect(
      verifyMerkleProof({
        leafHash: chunk!.contentHash as Hex,
        proof: {
          leafIndex: response.proof!.leafIndex,
          leafCount: response.proof!.leafCount,
          path: response.proof!.path,
        },
        expectedRoot: response.binding!.merkleRoot as Hex,
      }),
    ).toBe(true);
  });

  it('omits the leaf text unless it is asked for', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);

    expect(proofForChunk(alice, chunk!.id).leaf).toBeUndefined();
  });

  it('handles a document of one chunk', async () => {
    const document = await ingested(alice, 'A single short clause.');
    const chunks = listDocumentChunks(alice, document.id);

    expect(chunks).toHaveLength(1);
    expect(attestChunks(alice, [chunks[0]!.id]).get(chunks[0]!.id)?.attestation.state).toBe(
      'verified',
    );
  });

  it('handles a document with an odd number of chunks', async () => {
    const document = await ingested(alice, manyClauses());
    const chunks = listDocumentChunks(alice, document.id);
    expect(chunks.length).toBeGreaterThan(2);

    const results = attestChunks(
      alice,
      chunks.map((chunk) => chunk.id),
    );
    expect([...results.values()].every((r) => r.attestation.state === 'verified')).toBe(true);
  });
});

describe('tampered chunks are caught', () => {
  it('reports mismatch when a chunk’s text was edited in the database', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    getDb()
      .prepare('UPDATE chunks SET content = ? WHERE id = ?')
      .run('Liability is capped at 5 euros.', chunk!.id);

    const result = attestChunks(alice, [chunk!.id]).get(chunk!.id);

    expect(result?.attestation.state).toBe('mismatch');
    expect(result?.attestation.provesExcerptCameFromProcessedDocument).toBe(false);
    expect(result?.binding).toBeNull();
    expect(result?.attestation.note).toMatch(/no longer matches/);
  });

  it('reports mismatch when a chunk’s page range was moved', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    getDb().prepare('UPDATE chunks SET page_start = 99 WHERE id = ?').run(chunk!.id);

    expect(attestChunks(alice, [chunk!.id]).get(chunk!.id)?.attestation.state).toBe('mismatch');
  });

  it('reports mismatch when the stored digest was rewritten to match edited text', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    // Self-consistent pair, but no longer under the committed root.
    getDb()
      .prepare('UPDATE chunks SET content = ?, content_hash = ? WHERE id = ?')
      .run('Forged clause text.', 'a'.repeat(64), chunk!.id);

    expect(attestChunks(alice, [chunk!.id]).get(chunk!.id)?.attestation.state).toBe('mismatch');
  });

  it('reports mismatch when the document’s recorded root was swapped', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    getDb().prepare('UPDATE documents SET merkle_root = ? WHERE id = ?').run('b'.repeat(64), document.id);

    expect(attestChunks(alice, [chunk!.id]).get(chunk!.id)?.attestation.state).toBe('mismatch');
  });

  it('reports mismatch when a chunk was removed, leaving the tree incomplete', async () => {
    const document = await ingested(alice, manyClauses());
    const chunks = listDocumentChunks(alice, document.id);
    expect(chunks.length).toBeGreaterThan(2);
    getDb().prepare('DELETE FROM chunks WHERE id = ?').run(chunks[1]!.id);

    const result = attestChunks(alice, [chunks[0]!.id]).get(chunks[0]!.id);
    expect(result?.attestation.state).toBe('mismatch');
    expect(result?.attestation.note).toMatch(/incomplete/);
  });
});

describe('deleted evidence is not a tamper', () => {
  it('reports evidence_deleted after the document is deleted', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);

    expect(deleteDocument(alice, document.id)).toBe(true);
    const result = attestChunks(alice, [chunk!.id]).get(chunk!.id);

    expect(result?.attestation.state).toBe('evidence_deleted');
    expect(result?.attestation.state).not.toBe('mismatch');
    expect(result?.attestation.note).toMatch(/not evidence of tampering/);
    expect(result?.binding).toBeNull();
  });

  it('reports evidence_deleted for a chunk id that never existed', () => {
    const result = attestChunks(alice, ['11111111-1111-1111-1111-111111111111']);
    expect(result.get('11111111-1111-1111-1111-111111111111')?.attestation.state).toBe(
      'evidence_deleted',
    );
  });

  it('returns no proof from the endpoint path once evidence is gone', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    deleteDocument(alice, document.id);

    const response = proofForChunk(alice, chunk!.id);
    expect(response.attestation.state).toBe('evidence_deleted');
    expect(response.proof).toBeNull();
    expect(response.binding).toBeNull();
  });

  it('re-reads current state rather than reusing an earlier result', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);

    expect(attestChunks(alice, [chunk!.id]).get(chunk!.id)?.attestation.state).toBe('verified');
    deleteDocument(alice, document.id);
    expect(attestChunks(alice, [chunk!.id]).get(chunk!.id)?.attestation.state).toBe(
      'evidence_deleted',
    );
  });
});

describe('legacy documents stay unattested', () => {
  it('reports unattested when the document has no integrity metadata', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    // A document ingested before Phase 4b looks exactly like this.
    getDb()
      .prepare(
        'UPDATE documents SET merkle_root = NULL, leaf_count = NULL, commitment = NULL WHERE id = ?',
      )
      .run(document.id);
    getDb()
      .prepare('UPDATE chunks SET content_hash = NULL, leaf_index = NULL WHERE document_id = ?')
      .run(document.id);

    const result = attestChunks(alice, [chunk!.id]).get(chunk!.id);

    expect(result?.attestation.state).toBe('unattested');
    expect(result?.attestation.provesExcerptCameFromProcessedDocument).toBe(false);
    expect(result?.binding).toBeNull();
    expect(result?.attestation.note).toMatch(/neither tampering nor authenticity/);
  });

  it('never infers verification from missing metadata', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    getDb().prepare('UPDATE documents SET merkle_root = NULL WHERE id = ?').run(document.id);

    const result = attestChunks(alice, [chunk!.id]).get(chunk!.id);
    expect(result?.attestation.state).toBe('unattested');
    expect(result?.attestation.state).not.toBe('verified');
  });

  it('returns no proof for an unattested document', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);
    getDb().prepare('UPDATE documents SET merkle_root = NULL WHERE id = ?').run(document.id);

    const response = proofForChunk(alice, chunk!.id);
    expect(response.attestation.state).toBe('unattested');
    expect(response.proof).toBeNull();
  });
});

describe('replaced versions', () => {
  it('verifies the new version as current', async () => {
    const v1 = await ingested(alice, 'The allowance is 40 euros per day.');
    const v2 = await ingested(alice, 'The allowance is 65 euros per day.', v1.familyId);
    const [chunk] = listDocumentChunks(alice, v2.id);

    const result = attestChunks(alice, [chunk!.id]).get(chunk!.id);
    expect(result?.attestation.state).toBe('verified');
    expect(result?.attestation.documentStatus).toBe('current');
  });

  it('keeps the old version verifiable, but labelled superseded', async () => {
    const v1 = await ingested(alice, 'The allowance is 40 euros per day.');
    const [oldChunk] = listDocumentChunks(alice, v1.id);
    await ingested(alice, 'The allowance is 65 euros per day.', v1.familyId);

    const result = attestChunks(alice, [oldChunk!.id]).get(oldChunk!.id);

    // Still true of v1, which is why state and version status are separate.
    expect(result?.attestation.state).toBe('verified');
    expect(result?.attestation.documentStatus).toBe('superseded');
  });

  it('binds each version to its own root', async () => {
    const v1 = await ingested(alice, 'The allowance is 40 euros per day.');
    const [oldChunk] = listDocumentChunks(alice, v1.id);
    const v2 = await ingested(alice, 'The allowance is 65 euros per day.', v1.familyId);
    const [newChunk] = listDocumentChunks(alice, v2.id);

    const results = attestChunks(alice, [oldChunk!.id, newChunk!.id]);
    const oldRoot = results.get(oldChunk!.id)?.binding?.merkleRoot;
    const newRoot = results.get(newChunk!.id)?.binding?.merkleRoot;

    expect(oldRoot).toBe(getDocumentIntegrity(alice, v1.id)?.merkleRoot);
    expect(newRoot).toBe(getDocumentIntegrity(alice, v2.id)?.merkleRoot);
    expect(oldRoot).not.toBe(newRoot);
    expect(results.get(oldChunk!.id)?.binding?.documentVersion).toBe(1);
    expect(results.get(newChunk!.id)?.binding?.documentVersion).toBe(2);
  });

  it('reports evidence_deleted once the superseded version is removed', async () => {
    const v1 = await ingested(alice, 'The allowance is 40 euros per day.');
    const [oldChunk] = listDocumentChunks(alice, v1.id);
    await ingested(alice, 'The allowance is 65 euros per day.', v1.familyId);

    deleteDocument(alice, v1.id);
    expect(attestChunks(alice, [oldChunk!.id]).get(oldChunk!.id)?.attestation.state).toBe(
      'evidence_deleted',
    );
  });
});

describe('isolation', () => {
  it('will not attest another user’s chunk', async () => {
    const document = await ingested(bob);
    const [chunk] = listDocumentChunks(bob, document.id);

    // Indistinguishable from a chunk that does not exist.
    expect(attestChunks(alice, [chunk!.id]).get(chunk!.id)?.attestation.state).toBe(
      'evidence_deleted',
    );
    expect(proofForChunk(alice, chunk!.id).proof).toBeNull();
  });

  it('attests the owner’s chunks normally', async () => {
    const document = await ingested(bob);
    const [chunk] = listDocumentChunks(bob, document.id);
    expect(attestChunks(bob, [chunk!.id]).get(chunk!.id)?.attestation.state).toBe('verified');
  });
});

describe('batching', () => {
  it('attests a mixed set in one pass', async () => {
    const good = await ingested(alice);
    const [goodChunk] = listDocumentChunks(alice, good.id);
    const legacy = await ingested(alice, 'Older document text that is long enough.');
    const [legacyChunk] = listDocumentChunks(alice, legacy.id);
    getDb().prepare('UPDATE documents SET merkle_root = NULL WHERE id = ?').run(legacy.id);

    const results = attestChunks(alice, [
      goodChunk!.id,
      legacyChunk!.id,
      '22222222-2222-2222-2222-222222222222',
    ]);

    expect(results.get(goodChunk!.id)?.attestation.state).toBe('verified');
    expect(results.get(legacyChunk!.id)?.attestation.state).toBe('unattested');
    expect(results.get('22222222-2222-2222-2222-222222222222')?.attestation.state).toBe(
      'evidence_deleted',
    );
  });

  it('deduplicates repeated chunk ids', async () => {
    const document = await ingested(alice);
    const [chunk] = listDocumentChunks(alice, document.id);

    expect(attestChunks(alice, [chunk!.id, chunk!.id, chunk!.id]).size).toBe(1);
  });

  it('returns an empty result for no input', () => {
    expect(attestChunks(alice, []).size).toBe(0);
  });
});
