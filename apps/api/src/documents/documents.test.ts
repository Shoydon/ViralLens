import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../config.js';
import { closeDb, getDb } from '../db/index.js';
import { createUser } from '../auth/users.repository.js';
import { setEmbeddingProvider, type EmbeddingProvider } from '../ingest/embeddings.js';
import { normalize } from '../lib/vectors.js';
import { searchChunks } from '../retrieval/search.js';
import { computeDocumentIntegrity } from '../crypto/document-integrity.js';
import { sha256 } from '../crypto/hash.js';
import {
  commitIngestedDocument,
  createDocument,
  deleteDocument,
  findDocumentBySha,
  getDocument,
  listDocuments,
  setDocumentStatus,
} from './documents.repository.js';

/** Deterministic bag-of-words embedder: no model download, stable ranking. */
const DIMENSIONS = 64;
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
function seedDocument(
  userId: string,
  options: { filename: string; content: string; familyId?: string; ready?: boolean },
) {
  counter += 1;
  const storagePath = path.join(config.storageDir, userId, `${counter}.txt`);
  fs.mkdirSync(path.dirname(storagePath), { recursive: true });
  fs.writeFileSync(storagePath, options.content);

  const document = createDocument({
    userId,
    familyId: options.familyId,
    familyName: path.basename(options.filename, path.extname(options.filename)),
    filename: options.filename,
    mimeType: 'text/plain',
    byteSize: options.content.length,
    sha256: `sha-${counter}`,
    storagePath,
  });

  if (options.ready !== false) {
    const chunks = [
      { ordinal: 0, content: options.content, pageStart: 1, pageEnd: 1, heading: null },
    ];
    commitIngestedDocument(userId, document.id, {
      chunks,
      embeddings: [embedText(options.content)],
      integrity: computeDocumentIntegrity({
        fileSha256: sha256(options.content),
        extractedText: options.content,
        chunks,
        extractorVersion: 'test-extractor@1+000000000000',
        chunkerVersion: 'test-chunker@1+000000000000',
      }),
      pageCount: 1,
      hasScannedPages: false,
      overview: null,
      suggestedQuestions: [],
    });
  }

  return { ...document, storagePath };
}

let alice: string;
let bob: string;

beforeAll(() => {
  closeDb();
  fs.rmSync(config.databasePath, { force: true });
  fs.rmSync(`${config.databasePath}-wal`, { force: true });
  fs.rmSync(`${config.databasePath}-shm`, { force: true });
  fs.rmSync(config.storageDir, { recursive: true, force: true });
  getDb();
  setEmbeddingProvider(stubProvider);
});

beforeEach(() => {
  const db = getDb();
  db.exec('DELETE FROM chunks; DELETE FROM documents; DELETE FROM document_families; DELETE FROM users;');
  alice = createUser(`alice-${Math.random()}@example.com`, 'hash').id;
  bob = createUser(`bob-${Math.random()}@example.com`, 'hash').id;
});

describe('per-user isolation', () => {
  it('never retrieves another user’s chunk, even on an exact text match', async () => {
    const secret = 'The acquisition price is 4.2 million euros.';
    seedDocument(bob, { filename: 'bob-deal.txt', content: secret });
    seedDocument(alice, { filename: 'alice-notes.txt', content: 'Office stationery budget notes.' });

    const results = await searchChunks(alice, 'acquisition price million euros');

    expect(results.every((r) => r.content !== secret)).toBe(true);
    expect(results.some((r) => r.documentFilename === 'bob-deal.txt')).toBe(false);
  });

  it('does not list or expose another user’s document', () => {
    const bobDoc = seedDocument(bob, { filename: 'bob.txt', content: 'private' });

    expect(getDocument(alice, bobDoc.id)).toBeNull();
    expect(listDocuments(alice)).toHaveLength(0);
    expect(findDocumentBySha(alice, 'sha-1')).toBeNull();
  });

  it('refuses to delete another user’s document', () => {
    const bobDoc = seedDocument(bob, { filename: 'bob.txt', content: 'private' });

    expect(deleteDocument(alice, bobDoc.id)).toBe(false);
    expect(getDocument(bob, bobDoc.id)).not.toBeNull();
    expect(fs.existsSync(bobDoc.storagePath)).toBe(true);
  });
});

describe('versioning', () => {
  it('answers from the new version and stops using the old one', async () => {
    const v1 = seedDocument(alice, {
      filename: 'policy.txt',
      content: 'The travel allowance is 40 euros per day.',
    });
    const v2 = seedDocument(alice, {
      filename: 'policy.txt',
      familyId: v1.familyId,
      content: 'The travel allowance is 65 euros per day.',
    });

    expect(getDocument(alice, v1.id)?.isActive).toBe(false);
    expect(getDocument(alice, v2.id)?.isActive).toBe(true);
    expect(getDocument(alice, v2.id)?.supersedesVersion).toBe(1);

    const results = await searchChunks(alice, 'travel allowance per day euros');
    expect(results).toHaveLength(1);
    expect(results[0]?.content).toContain('65 euros');
  });

  it('keeps the old version active while a new upload is still processing', () => {
    const v1 = seedDocument(alice, { filename: 'manual.txt', content: 'Version one text.' });
    const v2 = seedDocument(alice, {
      filename: 'manual.txt',
      familyId: v1.familyId,
      content: 'Version two text.',
      ready: false,
    });

    expect(getDocument(alice, v1.id)?.isActive).toBe(true);
    expect(getDocument(alice, v2.id)?.isActive).toBe(false);
    expect(getDocument(alice, v2.id)?.status).toBe('queued');
  });

  it('leaves the old version serving answers when the new upload fails', async () => {
    const v1 = seedDocument(alice, {
      filename: 'manual.txt',
      content: 'Shutdown requires two operators.',
    });
    const v2 = seedDocument(alice, {
      filename: 'manual.txt',
      familyId: v1.familyId,
      content: '',
      ready: false,
    });
    setDocumentStatus(alice, v2.id, 'failed', 'No readable text found in this file.');

    expect(getDocument(alice, v1.id)?.isActive).toBe(true);
    const results = await searchChunks(alice, 'shutdown requires operators');
    expect(results[0]?.content).toContain('two operators');
  });
});

describe('deletion', () => {
  it('removes the content from retrieval and the file from disk', async () => {
    const doc = seedDocument(alice, {
      filename: 'secret.txt',
      content: 'The penalty clause caps liability at 50000.',
    });
    expect((await searchChunks(alice, 'penalty clause liability')).length).toBe(1);

    expect(deleteDocument(alice, doc.id)).toBe(true);

    expect(await searchChunks(alice, 'penalty clause liability')).toHaveLength(0);
    expect(getDocument(alice, doc.id)).toBeNull();
    expect(fs.existsSync(doc.storagePath)).toBe(false);
    const orphans = getDb().prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number };
    expect(orphans.n).toBe(0);
  });

  it('clears the keyword index too, not just the vectors', () => {
    const doc = seedDocument(alice, { filename: 'x.txt', content: 'indemnification obligations' });
    deleteDocument(alice, doc.id);

    const hits = getDb()
      .prepare('SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?')
      .get('"indemnification"') as { n: number };
    expect(hits.n).toBe(0);
  });

  it('promotes the previous version when the active one is deleted', () => {
    const v1 = seedDocument(alice, { filename: 'handbook.txt', content: 'First edition rules.' });
    const v2 = seedDocument(alice, {
      filename: 'handbook.txt',
      familyId: v1.familyId,
      content: 'Second edition rules.',
    });

    deleteDocument(alice, v2.id);

    expect(getDocument(alice, v1.id)?.isActive).toBe(true);
  });
});
