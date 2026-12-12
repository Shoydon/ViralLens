import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { config } from './config.js';
import { closeDb, getDb } from './db/index.js';
import { LATEST_VERSION } from './db/migrations.js';

let server: Server;
let baseUrl: string;

const expectNoStore = (response: Response): void => {
  const cacheControl = response.headers.get('cache-control') ?? '';
  expect(cacheControl).toContain('private');
  expect(cacheControl).toContain('no-store');
};

const credentials = () => ({
  email: `foundation-${crypto.randomUUID()}@example.com`,
  password: 'correct horse battery',
});

async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${config.databasePath}${suffix}`, { force: true });
  }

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
  getDb().exec('DELETE FROM users;');
});

describe('API foundation', () => {
  it('applies all migrations at startup', () => {
    const version = getDb().pragma('user_version', { simple: true }) as number;
    expect(version).toBe(LATEST_VERSION);
  });

  it('serves a no-store health response', async () => {
    const response = await fetch(`${baseUrl}/api/health`);

    expect(response.status).toBe(200);
    expectNoStore(response);

    const body = (await response.json()) as {
      ok: boolean;
      vectorExtension: string;
      embeddingProvider: string;
      answersEnabled: boolean;
      llm: { provider: string; model: string; external: boolean; configured: boolean };
    };
    expect(body.ok).toBe(true);
    expect(body.vectorExtension).toMatch(/^(sqlite-vec|js-fallback)$/);
    expect(body.embeddingProvider).toMatch(/^(local|voyage)$/);
    expect(body.answersEnabled).toBe(body.llm.configured);
    expect(body.llm.provider).toMatch(/^(ollama|gemini|none)$/);
    expect(body.llm).not.toHaveProperty('apiKey');
  });

  it('rejects unauthenticated access without caching the error', async () => {
    const response = await fetch(`${baseUrl}/api/auth/me`);

    expect(response.status).toBe(401);
    expectNoStore(response);
  });

  it('signs up, reads the session, and logs out', async () => {
    const account = credentials();
    const signup = await postJson('/api/auth/signup', account);

    expect(signup.status).toBe(201);
    expectNoStore(signup);

    const setCookie = signup.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('vl_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    const cookie = setCookie.split(';')[0] ?? '';

    const created = (await signup.json()) as { user: { id: string; email: string } };
    expect(created.user.email).toBe(account.email.toLowerCase());

    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } });
    expect(me.status).toBe(200);
    expectNoStore(me);

    const current = (await me.json()) as { user: { id: string; email: string } };
    expect(current.user).toMatchObject(created.user);

    const logout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie },
    });
    expect(logout.status).toBe(204);
    expect(logout.headers.get('set-cookie') ?? '').toContain('vl_session=;');
  });

  it('rejects a bad password on login', async () => {
    const account = credentials();
    await postJson('/api/auth/signup', account);

    const response = await postJson('/api/auth/login', {
      ...account,
      password: 'not-the-password',
    });

    expect(response.status).toBe(401);
    expectNoStore(response);
  });

  it('mounts document routes behind authentication', async () => {
    const response = await fetch(`${baseUrl}/api/documents`);

    expect(response.status).toBe(401);
    expectNoStore(response);
  });

  it('mounts chat routes behind authentication', async () => {
    const response = await fetch(`${baseUrl}/api/chat/conversations`);

    expect(response.status).toBe(401);
    expectNoStore(response);
  });

  it('mounts the audit and citation-verification routes behind authentication', async () => {
    const probes = [
      { path: '/api/audit', method: 'GET' },
      { path: '/api/audit/verify', method: 'GET' },
      { path: '/api/verify/citation', method: 'POST' },
    ];

    for (const probe of probes) {
      const response = await fetch(`${baseUrl}${probe.path}`, {
        method: probe.method,
        ...(probe.method === 'POST'
          ? { headers: { 'content-type': 'application/json' }, body: '{}' }
          : {}),
      });
      // 401, not 404: the router is mounted, and an anonymous caller is
      // rejected before any owner-scoped read happens.
      expect(response.status).toBe(401);
      expectNoStore(response);
    }
  });

  it('serves the provenance routes to an authenticated caller', async () => {
    const signup = await postJson('/api/auth/signup', credentials());
    expect(signup.status).toBe(201);
    const cookie = (signup.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    const entries = await fetch(`${baseUrl}/api/audit`, { headers: { cookie } });
    expect(entries.status).toBe(200);
    expect((await entries.json()) as { entries: unknown[] }).toEqual({ entries: [] });

    const chain = await fetch(`${baseUrl}/api/audit/verify`, { headers: { cookie } });
    expect(chain.status).toBe(200);
    expect((await chain.json()) as { status: string }).toMatchObject({ status: 'empty' });

    // Reaches the router's own validation rather than the 404 handler.
    const citation = await fetch(`${baseUrl}/api/verify/citation`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(citation.status).toBe(400);
  });

  it('returns no-store for unknown API routes', async () => {
    const response = await fetch(`${baseUrl}/api/does-not-exist`);

    expect(response.status).toBe(404);
    expectNoStore(response);
  });
});
