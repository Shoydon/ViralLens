import fs from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUser } from '../auth/users.repository.js';
import { config } from '../config.js';
import { AUDIT_EVENTS, listAuditEntries, verifyAuditChain } from '../crypto/audit.js';
import { sha256 } from '../crypto/hash.js';
import { closeDb, getDb } from '../db/index.js';
import { createDocument, getDocument } from '../documents/documents.repository.js';

const state = vi.hoisted(() => ({
  calls: [] as { userId: string; documentId: string }[],
  resolvers: [] as (() => void)[],
  rejections: [] as Error[],
}));

vi.mock('./pipeline.js', () => ({
  ingestDocument: vi.fn(async (userId: string, documentId: string) => {
    state.calls.push({ userId, documentId });
    const rejection = state.rejections.shift();
    if (rejection) throw rejection;
    await new Promise<void>((resolve) => {
      state.resolvers.push(resolve);
    });
  }),
}));

import {
  beginShutdown,
  enqueueIngest,
  queueDepth,
  resetQueueForTests,
  SHUTDOWN_INGEST_REASON,
  waitForIdle,
} from './queue.js';

async function waitForStarted(count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(state.calls).toHaveLength(count);
  });
}

let alice: string;

function seedQueued(filename: string) {
  return createDocument({
    userId: alice,
    familyName: filename.replace(/\.[^.]+$/, ''),
    filename,
    mimeType: 'text/plain',
    byteSize: 1,
    sha256: sha256(filename),
    storagePath: `/tmp/${filename}`,
  });
}

beforeAll(() => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${config.databasePath}${suffix}`, { force: true });
  }
  getDb();
});

describe('ingestion queue shutdown', () => {
  beforeEach(() => {
    resetQueueForTests();
    state.calls.length = 0;
    state.resolvers.length = 0;
    state.rejections.length = 0;
    getDb().exec(
      'DELETE FROM chunks; DELETE FROM documents; DELETE FROM document_families; DELETE FROM audit_log; DELETE FROM users;',
    );
    alice = createUser(`alice-${Math.random()}@example.com`, 'hash').id;
  });

  afterEach(async () => {
    for (const resolve of state.resolvers.splice(0)) resolve();
    await waitForIdle();
    resetQueueForTests();
  });

  it('rejects new jobs once shutdown starts', () => {
    beginShutdown();

    expect(enqueueIngest('user-1', 'doc-1')).toBe(false);
    expect(queueDepth()).toBe(0);
    expect(state.calls).toHaveLength(0);
  });

  it('discards pending jobs but lets the active job finish', async () => {
    const failAttempt = vi.fn();

    expect(enqueueIngest('user-1', 'doc-1')).toBe(true);
    await waitForStarted(1);
    expect(enqueueIngest('user-1', 'doc-2')).toBe(true);
    expect(enqueueIngest('user-1', 'doc-3')).toBe(true);
    expect(queueDepth()).toBe(2);

    beginShutdown(failAttempt);
    expect(queueDepth()).toBe(0);
    expect(enqueueIngest('user-1', 'doc-4')).toBe(false);

    expect(failAttempt.mock.calls).toEqual([
      ['user-1', 'doc-2', SHUTDOWN_INGEST_REASON],
      ['user-1', 'doc-3', SHUTDOWN_INGEST_REASON],
    ]);

    state.resolvers.shift()?.();
    await waitForIdle();

    expect(state.calls).toEqual([{ userId: 'user-1', documentId: 'doc-1' }]);
  });

  it('contains an unexpected job rejection and continues with the next job', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      state.rejections.push(new Error('unexpected pipeline failure'));

      expect(enqueueIngest('user-1', 'doc-1')).toBe(true);
      expect(enqueueIngest('user-1', 'doc-2')).toBe(true);

      await vi.waitFor(() => {
        expect(state.calls.map((call) => call.documentId)).toEqual(['doc-1', 'doc-2']);
      });

      expect(errors).toHaveBeenCalled();

      state.resolvers.shift()?.();
      await waitForIdle();
    } finally {
      errors.mockRestore();
    }
  });

  it('marks discarded pending jobs failed with a shutdown reason and audit entry', async () => {
    const active = seedQueued('active.txt');
    const pending = seedQueued('pending.txt');

    expect(enqueueIngest(alice, active.id)).toBe(true);
    await waitForStarted(1);
    expect(enqueueIngest(alice, pending.id)).toBe(true);
    expect(queueDepth()).toBe(1);

    beginShutdown();

    expect(getDocument(alice, active.id)?.status).toBe('queued');
    const failed = getDocument(alice, pending.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.statusDetail).toBe(SHUTDOWN_INGEST_REASON);

    const failure = listAuditEntries(alice).find(
      (entry) =>
        entry.subjectId === pending.id &&
        entry.eventType === AUDIT_EVENTS.DocumentIngestFailed,
    );
    expect(failure?.payload).toEqual({ reason: SHUTDOWN_INGEST_REASON });
    expect(verifyAuditChain(alice).status).toBe('verified');

    state.resolvers.shift()?.();
    await waitForIdle();
  });

  it('is idempotent when shutdown is requested more than once', () => {
    beginShutdown();
    beginShutdown();

    expect(enqueueIngest('user-1', 'doc-1')).toBe(false);
  });
});
