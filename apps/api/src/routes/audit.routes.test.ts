import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createSessionToken, SESSION_COOKIE } from '../auth/session.js';
import { createUser } from '../auth/users.repository.js';
import { config } from '../config.js';
import {
  appendAuditEntry,
  AUDIT_EVENTS,
  redactSubjectPayloads,
  type AuditEntryRecord,
  type ChainVerification,
} from '../crypto/audit.js';
import { auditPayloadHash, filenameCommitment } from '../crypto/hash.js';
import { closeDb, getDb } from '../db/index.js';
import { auditLimitOf } from './audit.routes.js';

let server: Server;
let baseUrl: string;
let alice: string;
let bob: string;

const authCookie = (userId: string): string => `${SESSION_COOKIE}=${createSessionToken(userId)}`;

const append = (userId: string, subjectId: string | null) =>
  appendAuditEntry({
    userId,
    eventType: AUDIT_EVENTS.DocumentUploaded,
    subjectId,
    payload: { filenameHash: filenameCommitment('lease.pdf'), byteSize: 2048 },
  });

async function listEntries(userId: string, query = ''): Promise<AuditEntryRecord[]> {
  const response = await fetch(`${baseUrl}/api/audit${query}`, {
    headers: { cookie: authCookie(userId) },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { entries: AuditEntryRecord[] };
  return body.entries;
}

async function verifyChain(userId: string): Promise<ChainVerification> {
  const response = await fetch(`${baseUrl}/api/audit/verify`, {
    headers: { cookie: authCookie(userId) },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as ChainVerification;
}

beforeAll(async () => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${config.databasePath}${suffix}`, { force: true });
  }
  getDb();

  server = createApp().listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
});

beforeEach(() => {
  // audit_keys is left alone: the active signing key stays the one this
  // process resolved, so verification can still find its public half.
  getDb().exec('DELETE FROM audit_log; DELETE FROM users;');
  alice = createUser(`alice-${Math.random()}@example.com`, 'hash').id;
  bob = createUser(`bob-${Math.random()}@example.com`, 'hash').id;
});

describe('audit route authentication', () => {
  it('rejects anonymous callers on both endpoints', async () => {
    for (const path of ['/api/audit', '/api/audit/verify']) {
      const response = await fetch(`${baseUrl}${path}`);
      expect(response.status).toBe(401);
    }
  });

  it('returns 404 for an unknown path under the mounted router', async () => {
    const response = await fetch(`${baseUrl}/api/audit/not-a-real-endpoint`, {
      headers: { cookie: authCookie(alice) },
    });
    expect(response.status).toBe(404);
  });
});

describe('listing audit entries', () => {
  it('returns only its own chain, in sequence order', async () => {
    append(alice, 'doc-1');
    append(alice, 'doc-2');

    const entries = await listEntries(alice);

    expect(entries.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(entries[0]?.eventType).toBe(AUDIT_EVENTS.DocumentUploaded);
    expect(entries[1]?.prevHash).toBe(entries[0]?.entryHash);
  });

  it('never exposes another user’s entries', async () => {
    append(bob, 'doc-bob');

    expect(await listEntries(alice)).toEqual([]);
    // Naming Bob's subject explicitly must not reach across the boundary.
    expect(await listEntries(alice, '?subjectId=doc-bob')).toEqual([]);
  });

  it('filters by subject', async () => {
    append(alice, 'doc-1');
    append(alice, 'doc-2');
    append(alice, 'doc-1');

    const entries = await listEntries(alice, '?subjectId=doc-1');

    expect(entries.map((entry) => entry.seq)).toEqual([1, 3]);
  });

  it('serves payload digests rather than document content', async () => {
    append(alice, 'doc-1');

    const [entry] = await listEntries(alice);

    expect(entry?.payload).toEqual({
      filenameHash: filenameCommitment('lease.pdf'),
      byteSize: 2048,
    });
    expect(JSON.stringify(entry)).not.toContain('lease.pdf');
    expect(entry?.payloadHash).toBe(
      auditPayloadHash({ filenameHash: filenameCommitment('lease.pdf'), byteSize: 2048 }),
    );
  });

  it('reports a redacted payload without removing the chain fields', async () => {
    append(alice, 'doc-1');
    expect(redactSubjectPayloads(alice, 'doc-1')).toBe(1);

    const [entry] = await listEntries(alice);

    expect(entry?.payload).toBeNull();
    expect(entry?.redactedAt).not.toBeNull();
    expect(entry?.entryHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await verifyChain(alice)).status).toBe('verified');
  });

  it('honours a positive limit', async () => {
    append(alice, 'doc-1');
    append(alice, 'doc-2');
    append(alice, 'doc-3');

    expect((await listEntries(alice, '?limit=2')).map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it('falls back to the default when the limit is unusable', async () => {
    append(alice, 'doc-1');
    append(alice, 'doc-2');

    // SQLite reads a negative LIMIT as "no limit", so these must not be
    // forwarded: the request still succeeds, bounded by the default.
    for (const query of ['?limit=-1', '?limit=0', '?limit=not-a-number', '?limit=']) {
      expect((await listEntries(alice, query)).map((entry) => entry.seq)).toEqual([1, 2]);
    }
  });
});

describe('audit limit clamping', () => {
  it('bounds every input into [1, 500]', () => {
    expect(auditLimitOf(undefined)).toBe(200);
    expect(auditLimitOf('')).toBe(200);
    expect(auditLimitOf('not-a-number')).toBe(200);
    expect(auditLimitOf('0')).toBe(200);
    // A negative value must never survive as a negative LIMIT.
    expect(auditLimitOf('-1')).toBe(200);
    expect(auditLimitOf('-100000')).toBe(200);
    expect(auditLimitOf('1')).toBe(1);
    expect(auditLimitOf('10.9')).toBe(10);
    expect(auditLimitOf('500')).toBe(500);
    expect(auditLimitOf('501')).toBe(500);
    expect(auditLimitOf('100000')).toBe(500);
    // Not a usable count, so it takes the default rather than the maximum.
    expect(auditLimitOf(Number.POSITIVE_INFINITY)).toBe(200);
    expect(auditLimitOf(Number.NaN)).toBe(200);
    // Express hands repeated query parameters over as an array.
    expect(auditLimitOf(['-1', '900'])).toBe(200);
  });
});

describe('verifying the chain over HTTP', () => {
  it('reports an empty chain for a user with no activity', async () => {
    const result = await verifyChain(alice);

    expect(result).toMatchObject({ status: 'empty', entryCount: 0, firstProblemSeq: null });
    expect(result.head).toBeNull();
    expect(result.truncation.detectable).toBe(false);
  });

  it('verifies a sound chain and returns a head to record externally', async () => {
    append(alice, 'doc-1');
    const second = append(alice, 'doc-1');

    const result = await verifyChain(alice);

    expect(result.status).toBe('verified');
    expect(result.entryCount).toBe(2);
    expect(result.firstProblemSeq).toBeNull();
    expect(result.head).toEqual({ seq: second.seq, entryHash: second.entryHash });
    expect(result.entries.map((entry) => entry.status)).toEqual(['valid', 'valid']);
    expect(result.entries.map((entry) => entry.evidence)).toEqual(['present', 'present']);
    // The response must keep saying what a verified chain does not prove.
    expect(result.truncation.detectable).toBe(false);
    expect(result.truncation.note).toMatch(/removed from the end/i);
  });

  it('reports the first edited entry as broken', async () => {
    append(alice, 'doc-1');
    const second = append(alice, 'doc-1');
    getDb()
      .prepare('UPDATE audit_log SET payload = ? WHERE id = ?')
      .run(JSON.stringify({ filenameHash: filenameCommitment('other.pdf') }), second.id);

    const result = await verifyChain(alice);

    expect(result.status).toBe('broken');
    expect(result.firstProblemSeq).toBe(2);
    expect(result.entries.map((entry) => entry.status)).toEqual(['valid', 'payload_mismatch']);
  });

  it('scopes verification to the caller', async () => {
    append(alice, 'doc-1');
    append(bob, 'doc-bob');
    getDb()
      .prepare("UPDATE audit_log SET event_type = 'document.deleted' WHERE user_id = ?")
      .run(bob);

    const result = await verifyChain(alice);

    expect(result.userId).toBe(alice);
    expect(result.status).toBe('verified');
    expect(result.entryCount).toBe(1);
  });
});
