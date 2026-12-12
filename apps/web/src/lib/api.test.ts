import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatStreamEvent } from '@virallens/shared';
import { api, ApiError, askStream } from './api';

/**
 * Covers the two places this module can be wrong in ways a type checker
 * cannot see: the hand-written SSE frame parser, and what each request puts
 * on the wire. Both are pure enough to test in Node with a stubbed `fetch`;
 * rendering is checked against the running app.
 */

type FetchCall = { url: string; init: RequestInit };

let calls: FetchCall[] = [];
const fetchMock = vi.fn();

beforeEach(() => {
  calls = [];
  fetchMock.mockReset();
  vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return fetchMock(url, init);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const lastCall = (): FetchCall => {
  const call = calls[calls.length - 1];
  if (!call) throw new Error('fetch was not called');
  return call;
};

const bodyOf = (call: FetchCall): string => String(call.init.body);

const headersOf = (call: FetchCall): Record<string, string> =>
  (call.init.headers ?? {}) as Record<string, string>;

/** A streaming response whose body arrives as the given chunks, in order. */
function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

const frame = (event: ChatStreamEvent): string => `data: ${JSON.stringify(event)}\n\n`;

async function collect(chunks: string[]): Promise<ChatStreamEvent[]> {
  fetchMock.mockResolvedValue(sseResponse(chunks));
  const events: ChatStreamEvent[] = [];
  for await (const event of askStream({ question: 'why?' })) events.push(event);
  return events;
}

describe('askStream frame parsing', () => {
  it('reassembles a frame split across chunk boundaries', async () => {
    const events = await collect(['data: {"type":"to', 'ken","text":"hel', 'lo"}\n\n']);

    expect(events).toEqual([{ type: 'token', text: 'hello' }]);
  });

  it('emits every frame when several arrive in one chunk', async () => {
    const events = await collect([
      frame({ type: 'conversation', conversationId: 'c1', title: 'Leases' }) +
        frame({ type: 'token', text: 'a' }) +
        frame({ type: 'token', text: 'b' }),
    ]);

    expect(events).toHaveLength(3);
    expect(events.map((event) => event.type)).toEqual(['conversation', 'token', 'token']);
  });

  it('splits a boundary that straddles two chunks', async () => {
    // The blank line separating two frames is itself divided.
    const events = await collect([
      'data: {"type":"token","text":"a"}\n',
      '\ndata: {"type":"token","text":"b"}\n\n',
    ]);

    expect(events).toEqual([
      { type: 'token', text: 'a' },
      { type: 'token', text: 'b' },
    ]);
  });

  it('ignores heartbeat comment frames', async () => {
    // What the server's keep-alive actually looks like on the wire.
    const events = await collect([
      ': keep-alive\n\n',
      frame({ type: 'token', text: 'still here' }),
      ': keep-alive\n\n',
    ]);

    expect(events).toEqual([{ type: 'token', text: 'still here' }]);
  });

  it('skips a malformed frame without killing the stream', async () => {
    const events = await collect([
      'data: {this is not json}\n\n',
      frame({ type: 'token', text: 'after' }),
    ]);

    expect(events).toEqual([{ type: 'token', text: 'after' }]);
  });

  it('reads the data line out of a multi-line frame', async () => {
    const events = await collect([
      'event: message\nid: 7\ndata: {"type":"token","text":"x"}\n\n',
    ]);

    expect(events).toEqual([{ type: 'token', text: 'x' }]);
  });

  it('drops a trailing frame that never terminated', async () => {
    // A half-written frame is not an event. The server always ends with \n\n.
    const events = await collect([
      frame({ type: 'token', text: 'complete' }),
      'data: {"type":"token","text":"cut off"',
    ]);

    expect(events).toEqual([{ type: 'token', text: 'complete' }]);
  });

  it('yields nothing for an empty stream', async () => {
    expect(await collect([])).toEqual([]);
  });

  it('passes a done event through with its stored message', async () => {
    const events = await collect([
      frame({
        type: 'done',
        message: {
          id: 'm1',
          conversationId: 'c1',
          role: 'assistant',
          content: 'Seven years [1].',
          citations: [],
          unsupported: false,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    ]);

    expect(events[0]).toMatchObject({ type: 'done', message: { id: 'm1' } });
  });
});

describe('askStream request and failures', () => {
  it('posts the question with same-origin credentials', async () => {
    fetchMock.mockResolvedValue(sseResponse([]));
    for await (const _event of askStream({
      question: 'why?',
      conversationId: 'c1',
      documentIds: ['d1'],
    })) {
      // Drained for its side effect on the stub.
    }

    const call = lastCall();
    expect(call.url).toBe('/api/chat/ask');
    expect(call.init.method).toBe('POST');
    expect(call.init.credentials).toBe('same-origin');
    expect(JSON.parse(bodyOf(call))).toEqual({
      question: 'why?',
      conversationId: 'c1',
      documentIds: ['d1'],
    });
  });

  it('reports the server message from a JSON error', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'No language model is configured' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const iterator = askStream({ question: 'why?' });
    await expect(iterator.next()).rejects.toThrow(/No language model is configured/);
  });

  it('names rate limiting even though the limiter answers in plain text', async () => {
    // express-rate-limit replies text/html, so there is no error field to read.
    fetchMock.mockResolvedValue(
      new Response('Too many requests, please try again later.', {
        status: 429,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    const iterator = askStream({ question: 'why?' });
    await expect(iterator.next()).rejects.toMatchObject({
      status: 429,
      message: 'Too many requests in a short time. Wait a moment and try again.',
    });
  });

  it('falls back to a generic message for an unreadable failure', async () => {
    fetchMock.mockResolvedValue(new Response('<html>502</html>', { status: 502 }));

    const iterator = askStream({ question: 'why?' });
    await expect(iterator.next()).rejects.toMatchObject({
      status: 502,
      message: 'Could not reach the answer service',
    });
  });

  it('fails rather than hanging when a 200 arrives with no body', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));

    const iterator = askStream({ question: 'why?' });
    await expect(iterator.next()).rejects.toBeInstanceOf(ApiError);
  });

  it('forwards the abort signal and lets an abort propagate', async () => {
    const controller = new AbortController();
    const aborted = new DOMException('The operation was aborted.', 'AbortError');
    fetchMock.mockRejectedValue(aborted);

    const iterator = askStream({ question: 'why?' }, controller.signal);
    await expect(iterator.next()).rejects.toBe(aborted);
    // The caller's signal reaches fetch, so an abort actually cancels the request.
    expect(lastCall().init.signal).toBe(controller.signal);
  });
});

describe('request helper', () => {
  it('resolves without parsing a body on 204', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await expect(api.logout()).resolves.toBeUndefined();
    expect(lastCall().init.method).toBe('POST');
  });

  it('throws ApiError carrying the status and the server message', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    await expect(api.me()).rejects.toMatchObject({ status: 401, message: 'Unauthorized' });
    await expect(api.me()).rejects.toBeInstanceOf(ApiError);
  });

  it('falls back to a generic message when the error body is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('<html>500</html>', { status: 500 }));

    await expect(api.listDocuments()).rejects.toMatchObject({
      status: 500,
      message: 'Something went wrong',
    });
  });

  it('names rate limiting on a plain-text 429', async () => {
    fetchMock.mockResolvedValue(new Response('Too many requests', { status: 429 }));

    await expect(api.listDocuments()).rejects.toMatchObject({
      status: 429,
      message: 'Too many requests in a short time. Wait a moment and try again.',
    });
  });

  it('prefers the server’s own message on a 429 that sends one', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Too many attempts. Try again in a few minutes.' }), {
        status: 429,
      }),
    );

    await expect(api.login('a@b.com', 'secret1234')).rejects.toMatchObject({
      message: 'Too many attempts. Try again in a few minutes.',
    });
  });

  it('sends JSON requests with a JSON content type', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ user: null }), { status: 200 }));

    await api.login('a@b.com', 'secret1234');

    const call = lastCall();
    expect(headersOf(call)['Content-Type']).toBe('application/json');
    expect(call.init.credentials).toBe('same-origin');
    expect(JSON.parse(bodyOf(call))).toEqual({ email: 'a@b.com', password: 'secret1234' });
  });

  it('leaves FormData uploads without a content type so the boundary survives', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ document: {} }), { status: 202 }));
    const file = new File(['policy'], 'policy.txt', { type: 'text/plain' });

    await api.uploadDocument(file);

    const call = lastCall();
    expect(call.init.body).toBeInstanceOf(FormData);
    expect(headersOf(call)['Content-Type']).toBeUndefined();
    expect(call.url).toBe('/api/documents');
  });

  it('attaches a replacement to its family through the query string', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ document: {} }), { status: 202 }));
    const file = new File(['v2'], 'policy.txt', { type: 'text/plain' });

    await api.uploadDocument(file, 'fam 1/2');

    expect(lastCall().url).toBe('/api/documents?familyId=fam%201%2F2');
  });
});

describe('verifyCitation', () => {
  const proofResponse = () =>
    new Response(JSON.stringify({ chunkId: 'c1', attestation: {}, binding: null, proof: null }), {
      status: 200,
    });

  it('sends only the chunk id, with no includeLeaf field at all', async () => {
    fetchMock.mockResolvedValue(proofResponse());

    await api.verifyCitation('c1');

    const body = bodyOf(lastCall());
    // Asserted on the raw body: the excerpt must not be requested by accident,
    // and an explicit `includeLeaf: false` would still be a request for it.
    expect(JSON.parse(body)).toEqual({ chunkId: 'c1' });
    expect(body).not.toContain('includeLeaf');
  });

  it('omits includeLeaf when it is explicitly false', async () => {
    fetchMock.mockResolvedValue(proofResponse());

    await api.verifyCitation('c1', false);

    expect(bodyOf(lastCall())).not.toContain('includeLeaf');
  });

  it('asks for the excerpt only when opted in', async () => {
    fetchMock.mockResolvedValue(proofResponse());

    await api.verifyCitation('c1', true);

    expect(JSON.parse(bodyOf(lastCall()))).toEqual({ chunkId: 'c1', includeLeaf: true });
    expect(lastCall().url).toBe('/api/verify/citation');
  });
});
