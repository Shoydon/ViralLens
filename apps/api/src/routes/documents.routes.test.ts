import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { DocumentSummary } from '@virallens/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createSessionToken, SESSION_COOKIE } from '../auth/session.js';
import { createUser } from '../auth/users.repository.js';
import { config } from '../config.js';
import { AUDIT_EVENTS, listAuditEntries, verifyAuditChain } from '../crypto/audit.js';
import { closeDb, getDb } from '../db/index.js';
import { listDocuments } from '../documents/documents.repository.js';
import { setEmbeddingProvider, type EmbeddingProvider } from '../ingest/embeddings.js';
import { beginShutdown, resetQueueForTests, waitForIdle } from '../ingest/queue.js';

let server: Server;
let baseUrl: string;
let alice: string;

const embeddingProvider: EmbeddingProvider = {
  id: 'route-test',
  dimensions: 8,
  async embedDocuments(texts) {
    return texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]);
  },
  async embedQuery() {
    return [1, 0, 0, 0, 0, 0, 0, 0];
  },
};

const authCookie = (): string => `${SESSION_COOKIE}=${createSessionToken(alice)}`;

async function upload(
  filename: string,
  contents: string,
  familyId?: string,
): Promise<Response> {
  const form = new FormData();
  const type = filename.endsWith('.md') ? 'text/markdown' : 'text/plain';
  form.append('file', new Blob([contents], { type }), filename);
  const query = familyId ? `?familyId=${encodeURIComponent(familyId)}` : '';

  return fetch(`${baseUrl}/api/documents${query}`, {
    method: 'POST',
    headers: { cookie: authCookie() },
    body: form,
  });
}

async function list(): Promise<DocumentSummary[]> {
  const response = await fetch(`${baseUrl}/api/documents`, {
    headers: { cookie: authCookie() },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { documents: DocumentSummary[] };
  return body.documents;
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
  getDb().exec(
    'DELETE FROM chunks; DELETE FROM documents; DELETE FROM document_families; DELETE FROM audit_log; DELETE FROM users;',
  );
  fs.rmSync(config.storageDir, { recursive: true, force: true });
  alice = createUser(`alice-${Math.random()}@example.com`, 'hash').id;
});

afterEach(async () => {
  await waitForIdle();
  resetQueueForTests();
});

describe('document routes', () => {
  it('uploads, lists, downloads and deletes a document', async () => {
    const contents = 'Retention policy is seven years.';
    const created = await upload('policy.txt', contents);
    expect(created.status).toBe(202);

    const createdBody = (await created.json()) as { document: { id: string; status: string } };
    expect(createdBody.document.status).toBe('queued');

    await waitForIdle();

    const documents = await list();
    const ready = documents.find((document) => document.id === createdBody.document.id);
    expect(ready).toMatchObject({
      status: 'ready',
      version: 1,
      isActive: true,
    });
    expect(ready?.chunkCount).toBeGreaterThan(0);

    const download = await fetch(
      `${baseUrl}/api/documents/${createdBody.document.id}/file`,
      { headers: { cookie: authCookie() } },
    );
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(contents);

    const deleted = await fetch(`${baseUrl}/api/documents/${createdBody.document.id}`, {
      method: 'DELETE',
      headers: { cookie: authCookie() },
    });
    expect(deleted.status).toBe(204);
    expect(await list()).toHaveLength(0);
  });

  it('keeps version history and activates the replacement', async () => {
    const firstUpload = await upload('handbook.txt', 'First edition rules.');
    expect(firstUpload.status).toBe(202);
    const first = (await firstUpload.json()) as { document: { id: string; familyId: string } };
    await waitForIdle();

    const secondUpload = await upload('handbook.txt', 'Second edition rules.');
    expect(secondUpload.status).toBe(202);
    const second = (await secondUpload.json()) as { document: { id: string } };
    await waitForIdle();

    const documents = await list();
    const firstVersion = documents.find((document) => document.id === first.document.id);
    const secondVersion = documents.find((document) => document.id === second.document.id);

    expect(firstVersion).toMatchObject({
      familyId: first.document.familyId,
      version: 1,
      isActive: false,
      status: 'ready',
    });
    expect(secondVersion).toMatchObject({
      familyId: first.document.familyId,
      version: 2,
      isActive: true,
      status: 'ready',
      supersedesVersion: 1,
    });
  });

  it('rejects unsupported file types', async () => {
    const form = new FormData();
    form.append('file', new Blob(['not a document'], { type: 'application/octet-stream' }), 'notes.exe');

    const response = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { cookie: authCookie() },
      body: form,
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/Only PDF, \.txt and \.md/);
  });
});

describe('POST /api/documents during shutdown', () => {
  it('returns 503 and removes the uploaded row and file when enqueue is rejected', async () => {
    beginShutdown();

    const response = await upload('note.txt', 'shutdown upload');

    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/shutting down/i);

    expect(listDocuments(alice)).toHaveLength(0);
    expect(fs.readdirSync(path.join(config.storageDir, alice))).toHaveLength(0);

    const audit = listAuditEntries(alice);
    expect(audit.some((entry) => entry.eventType === AUDIT_EVENTS.DocumentUploaded)).toBe(true);
    expect(audit.some((entry) => entry.eventType === AUDIT_EVENTS.DocumentDeleted)).toBe(true);
    expect(verifyAuditChain(alice).status).toBe('verified');
  });
});
