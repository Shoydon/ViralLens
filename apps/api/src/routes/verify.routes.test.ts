import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CitationProofResponse } from '@virallens/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createSessionToken, SESSION_COOKIE } from '../auth/session.js';
import { createUser } from '../auth/users.repository.js';
import { config } from '../config.js';
import { closeDb, getDb } from '../db/index.js';
import { setEmbeddingProvider, type EmbeddingProvider } from '../ingest/embeddings.js';
import { resetQueueForTests, waitForIdle } from '../ingest/queue.js';

let server: Server;
let baseUrl: string;
let alice: string;
let bob: string;

const CONTENTS = 'Retention policy is seven years. Exceptions need written approval.';

const embeddingProvider: EmbeddingProvider = {
  id: 'verify-route-test',
  dimensions: 8,
  async embedDocuments(texts) {
    return texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]);
  },
  async embedQuery() {
    return [1, 0, 0, 0, 0, 0, 0, 0];
  },
};

const authCookie = (userId: string): string => `${SESSION_COOKIE}=${createSessionToken(userId)}`;

async function upload(userId: string, filename: string, contents: string): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([contents], { type: 'text/plain' }), filename);
  const response = await fetch(`${baseUrl}/api/documents`, {
    method: 'POST',
    headers: { cookie: authCookie(userId) },
    body: form,
  });
  expect(response.status).toBe(202);
  const body = (await response.json()) as { document: { id: string } };
  await waitForIdle();
  return body.document.id;
}

const chunkIdsOf = (documentId: string): string[] =>
  (
    getDb()
      .prepare('SELECT id FROM chunks WHERE document_id = ? ORDER BY ordinal ASC')
      .all(documentId) as { id: string }[]
  ).map((row) => row.id);

async function verifyCitation(
  userId: string,
  body: unknown,
): Promise<{ status: number; body: CitationProofResponse }> {
  const response = await fetch(`${baseUrl}/api/verify/citation`, {
    method: 'POST',
    headers: { cookie: authCookie(userId), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as CitationProofResponse };
}

beforeAll(async () => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${config.databasePath}${suffix}`, { force: true });
  }
  fs.rmSync(config.storageDir, { recursive: true, force: true });
  getDb();
  setEmbeddingProvider(embeddingProvider);

  server = createApp().listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await waitForIdle();
  setEmbeddingProvider(null);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
});

beforeEach(() => {
  resetQueueForTests();
  // audit_keys is left alone so the signing key this process resolved stays
  // the one the chain is verified against.
  getDb().exec(
    'DELETE FROM chunks; DELETE FROM documents; DELETE FROM document_families; DELETE FROM audit_log; DELETE FROM users;',
  );
  fs.rmSync(config.storageDir, { recursive: true, force: true });
  alice = createUser(`alice-${Math.random()}@example.com`, 'hash').id;
  bob = createUser(`bob-${Math.random()}@example.com`, 'hash').id;
});

afterEach(async () => {
  await waitForIdle();
  resetQueueForTests();
});

describe('citation verification route', () => {
  it('rejects an anonymous caller', async () => {
    const response = await fetch(`${baseUrl}/api/verify/citation`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chunkId: crypto.randomUUID() }),
    });

    expect(response.status).toBe(401);
  });

  it('returns 404 for an unknown path under the mounted router', async () => {
    const response = await fetch(`${baseUrl}/api/verify/not-a-real-endpoint`, {
      headers: { cookie: authCookie(alice) },
    });

    expect(response.status).toBe(404);
  });

  it('rejects a malformed body', async () => {
    for (const body of [{}, { chunkId: 'not-a-uuid' }, { chunkId: 42 }, { chunkId: null }]) {
      const { status } = await verifyCitation(alice, body);
      expect(status).toBe(400);
    }
  });

  it('rejects a caller-supplied proof instead of trusting it', async () => {
    // The endpoint derives the proof itself; an extra field must not be able
    // to introduce one.
    const documentId = await upload(alice, 'policy.txt', CONTENTS);
    const [chunkId] = chunkIdsOf(documentId);

    const { status, body } = await verifyCitation(alice, {
      chunkId,
      proof: { leafIndex: 0, leafCount: 1, path: [] },
      binding: { merkleRoot: 'f'.repeat(64) },
    });

    expect(status).toBe(200);
    expect(body.binding?.merkleRoot).not.toBe('f'.repeat(64));
    expect(body.attestation.state).toBe('verified');
  });

  it('verifies a freshly ingested citation and returns a replayable proof', async () => {
    const documentId = await upload(alice, 'policy.txt', CONTENTS);
    const chunkIds = chunkIdsOf(documentId);
    expect(chunkIds.length).toBeGreaterThan(0);
    const chunkId = chunkIds[0] as string;

    const { status, body } = await verifyCitation(alice, { chunkId });

    expect(status).toBe(200);
    expect(body.chunkId).toBe(chunkId);
    expect(body.attestation).toMatchObject({
      state: 'verified',
      documentStatus: 'current',
      provesExcerptCameFromProcessedDocument: true,
      // What a valid proof still does not say, stated in the response itself.
      provesDocumentIsAuthentic: false,
      provesAnswerIsCorrect: false,
    });
    expect(body.binding).toMatchObject({ chunkId, documentId, documentVersion: 1, leafIndex: 0 });
    expect(body.binding?.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
    expect(body.proof).toMatchObject({ leafIndex: 0, leafCount: chunkIds.length });
    for (const step of body.proof?.path ?? []) {
      expect(step.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(['left', 'right']).toContain(step.position);
    }
    // The excerpt is not returned unless it is asked for.
    expect(body.leaf).toBeUndefined();
  });

  it('returns the leaf fields only when asked', async () => {
    const documentId = await upload(alice, 'policy.txt', CONTENTS);
    const chunkId = chunkIdsOf(documentId)[0] as string;

    const { body } = await verifyCitation(alice, { chunkId, includeLeaf: true });

    expect(body.attestation.state).toBe('verified');
    expect(body.leaf).toMatchObject({ ordinal: 0 });
    expect(body.leaf?.content).toContain('Retention policy');
  });

  it('still verifies a superseded version, and says it is superseded', async () => {
    const first = await upload(alice, 'handbook.txt', 'First edition rules.');
    const chunkId = chunkIdsOf(first)[0] as string;
    await upload(alice, 'handbook.txt', 'Second edition rules.');

    const { body } = await verifyCitation(alice, { chunkId });

    expect(body.attestation.state).toBe('verified');
    expect(body.attestation.documentStatus).toBe('superseded');
  });

  it('reports a chunk edited in the database as a mismatch, not as verified', async () => {
    const documentId = await upload(alice, 'policy.txt', CONTENTS);
    const chunkId = chunkIdsOf(documentId)[0] as string;
    getDb()
      .prepare('UPDATE chunks SET content = ? WHERE id = ?')
      .run('Retention policy is seven days.', chunkId);

    const { body } = await verifyCitation(alice, { chunkId });

    expect(body.attestation.state).toBe('mismatch');
    expect(body.attestation.provesExcerptCameFromProcessedDocument).toBe(false);
    expect(body.attestation.note).toMatch(/unreliable/i);
    // The claimed binding and proof still come back, so the caller can replay
    // the failure instead of taking this verdict on trust.
    expect(body.binding).toMatchObject({ chunkId });
    expect(body.proof).not.toBeNull();
  });

  it('reports a deleted document as evidence_deleted rather than tampering', async () => {
    const documentId = await upload(alice, 'policy.txt', CONTENTS);
    const chunkId = chunkIdsOf(documentId)[0] as string;

    const deleted = await fetch(`${baseUrl}/api/documents/${documentId}`, {
      method: 'DELETE',
      headers: { cookie: authCookie(alice) },
    });
    expect(deleted.status).toBe(204);

    const { body } = await verifyCitation(alice, { chunkId });

    expect(body.attestation.state).toBe('evidence_deleted');
    expect(body.attestation.note).toMatch(/not evidence of tampering/i);
    expect(body.binding).toBeNull();
    expect(body.proof).toBeNull();
  });

  it('makes another user’s chunk indistinguishable from a deleted one', async () => {
    const documentId = await upload(alice, 'policy.txt', CONTENTS);
    const chunkId = chunkIdsOf(documentId)[0] as string;

    const foreign = await verifyCitation(bob, { chunkId });
    const absent = await verifyCitation(bob, { chunkId: crypto.randomUUID() });

    expect(foreign.status).toBe(200);
    expect(foreign.body.attestation.state).toBe('evidence_deleted');
    expect(foreign.body.binding).toBeNull();
    expect(foreign.body.proof).toBeNull();
    expect(foreign.body.leaf).toBeUndefined();
    // Same answer, right down to the note: ownership is not leaked by shape.
    expect({ ...foreign.body, chunkId: '', attestation: { ...foreign.body.attestation, attestedAt: '' } }).toEqual({
      ...absent.body,
      chunkId: '',
      attestation: { ...absent.body.attestation, attestedAt: '' },
    });
  });

  it('refuses to leak the excerpt to a non-owner even with includeLeaf', async () => {
    const documentId = await upload(alice, 'policy.txt', CONTENTS);
    const chunkId = chunkIdsOf(documentId)[0] as string;

    const { body } = await verifyCitation(bob, { chunkId, includeLeaf: true });

    expect(body.leaf).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('Retention policy');
  });
});
