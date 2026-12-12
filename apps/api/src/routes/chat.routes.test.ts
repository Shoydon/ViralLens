import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatMessage, ChatStreamEvent, Conversation } from '@virallens/shared';
import { UNSUPPORTED_PREFIX } from '@virallens/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createSessionToken, SESSION_COOKIE } from '../auth/session.js';
import { createUser } from '../auth/users.repository.js';
import { config } from '../config.js';
import { closeDb, getDb } from '../db/index.js';
import { setEmbeddingProvider, type EmbeddingProvider } from '../ingest/embeddings.js';
import { resetQueueForTests, waitForIdle } from '../ingest/queue.js';
import { setLlmProvider, type LlmProvider } from '../lib/llm.js';

let server: Server;
let baseUrl: string;
let alice: string;
let bob: string;

const ANSWER = `The retention policy is seven years [1].\n\n${UNSUPPORTED_PREFIX}. The documents do not say who approves exceptions.`;

const embeddingProvider: EmbeddingProvider = {
  id: 'chat-route-test',
  dimensions: 8,
  async embedDocuments(texts) {
    return texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]);
  },
  async embedQuery() {
    return [1, 0, 0, 0, 0, 0, 0, 0];
  },
};

const llmProvider: LlmProvider = {
  name: 'ollama',
  model: 'test-model',
  isExternal: false,
  isConfigured: () => true,
  async complete() {
    return '';
  },
  async stream(request) {
    request.onToken(ANSWER);
    return ANSWER;
  },
};

const authCookie = (userId: string): string => `${SESSION_COOKIE}=${createSessionToken(userId)}`;

async function upload(filename: string, contents: string): Promise<Response> {
  const form = new FormData();
  form.append('file', new Blob([contents], { type: 'text/plain' }), filename);
  return fetch(`${baseUrl}/api/documents`, {
    method: 'POST',
    headers: { cookie: authCookie(alice) },
    body: form,
  });
}

async function ask(question: string, cookie: string): Promise<Response> {
  return fetch(`${baseUrl}/api/chat/ask`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ question }),
  });
}

const parseSse = (body: string): ChatStreamEvent[] =>
  body
    .split('\n\n')
    .map((block) =>
      block
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('\n'),
    )
    .filter((data) => data.length > 0)
    .map((data) => JSON.parse(data) as ChatStreamEvent);

function eventOf<T extends ChatStreamEvent['type']>(
  events: ChatStreamEvent[],
  type: T,
): Extract<ChatStreamEvent, { type: T }> {
  const event = events.find((candidate) => candidate.type === type);
  if (!event) throw new Error(`Missing ${type} SSE event`);
  return event as Extract<ChatStreamEvent, { type: T }>;
}

beforeAll(async () => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${config.databasePath}${suffix}`, { force: true });
  }
  fs.rmSync(config.storageDir, { recursive: true, force: true });
  getDb();
  setEmbeddingProvider(embeddingProvider);
  setLlmProvider(llmProvider);

  server = createApp().listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await waitForIdle();
  setEmbeddingProvider(null);
  setLlmProvider(null);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
});

beforeEach(() => {
  resetQueueForTests();
  getDb().exec(
    'DELETE FROM messages; DELETE FROM conversations; DELETE FROM chunks; DELETE FROM documents; DELETE FROM document_families; DELETE FROM audit_log; DELETE FROM users;',
  );
  fs.rmSync(config.storageDir, { recursive: true, force: true });
  alice = createUser(`alice-${crypto.randomUUID()}@example.com`, 'hash').id;
  bob = createUser(`bob-${crypto.randomUUID()}@example.com`, 'hash').id;
});

afterEach(async () => {
  await waitForIdle();
  resetQueueForTests();
});

describe('chat routes', () => {
  it('streams a grounded partial answer, cites verified excerpts, and persists the conversation', async () => {
    const created = await upload('policy.txt', 'The retention policy is seven years.');
    expect(created.status).toBe(202);
    await waitForIdle();

    const response = await ask('How long is the retention policy?', authCookie(alice));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type') ?? '').toContain('text/event-stream');
    expect(response.headers.get('cache-control') ?? '').toContain('no-store');

    const events = parseSse(await response.text());
    const conversation = eventOf(events, 'conversation');
    const sources = eventOf(events, 'sources');
    const done = eventOf(events, 'done');

    expect(sources.citations).toHaveLength(1);
    expect(sources.citations[0]).toMatchObject({
      marker: 1,
      documentFilename: 'policy.txt',
      pageStart: 1,
      pageEnd: 1,
    });
    expect(sources.citations[0]?.attestation?.state).toBe('verified');

    expect(events.filter((event) => event.type === 'token').map((event) => event.text).join('')).toBe(
      ANSWER,
    );
    expect(done.message).toMatchObject({
      conversationId: conversation.conversationId,
      role: 'assistant',
      unsupported: false,
    });
    expect(done.message.citations).toHaveLength(1);
    expect(done.message.citations[0]?.attestation?.state).toBe('verified');
    expect(done.message.content).toContain(UNSUPPORTED_PREFIX);

    const listed = await fetch(`${baseUrl}/api/chat/conversations`, {
      headers: { cookie: authCookie(alice) },
    });
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as { conversations: Conversation[] };
    expect(listBody.conversations.map((item) => item.id)).toContain(conversation.conversationId);

    const detail = await fetch(
      `${baseUrl}/api/chat/conversations/${conversation.conversationId}`,
      { headers: { cookie: authCookie(alice) } },
    );
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      conversation: Conversation;
      messages: ChatMessage[];
    };
    expect(detailBody.messages).toHaveLength(2);
    expect(detailBody.messages[0]).toMatchObject({
      role: 'user',
      content: 'How long is the retention policy?',
    });
    expect(detailBody.messages[1]).toMatchObject({ role: 'assistant', unsupported: false });
    expect(detailBody.messages[1]?.citations).toHaveLength(1);

    const bobDetail = await fetch(
      `${baseUrl}/api/chat/conversations/${conversation.conversationId}`,
      { headers: { cookie: authCookie(bob) } },
    );
    expect(bobDetail.status).toBe(404);

    const bobDelete = await fetch(
      `${baseUrl}/api/chat/conversations/${conversation.conversationId}`,
      { method: 'DELETE', headers: { cookie: authCookie(bob) } },
    );
    expect(bobDelete.status).toBe(404);

    const deleted = await fetch(
      `${baseUrl}/api/chat/conversations/${conversation.conversationId}`,
      { method: 'DELETE', headers: { cookie: authCookie(alice) } },
    );
    expect(deleted.status).toBe(204);

    const after = await fetch(`${baseUrl}/api/chat/conversations`, {
      headers: { cookie: authCookie(alice) },
    });
    const afterBody = (await after.json()) as { conversations: Conversation[] };
    expect(afterBody.conversations).toHaveLength(0);
  });

  it('records an unsupported answer when no excerpts match', async () => {
    const response = await ask('What is the capital of France?', authCookie(alice));
    expect(response.status).toBe(200);

    const events = parseSse(await response.text());
    expect(events.some((event) => event.type === 'sources')).toBe(false);

    const done = eventOf(events, 'done');
    expect(done.message.unsupported).toBe(true);
    expect(done.message.citations).toEqual([]);
    expect(done.message.content).toContain(UNSUPPORTED_PREFIX);
  });
});
