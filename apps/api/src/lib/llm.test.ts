import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProvider, LlmError, type LlmMessage } from './llm.js';
import { OllamaProvider } from './ollama.js';

/** Builds a streaming Ollama response from pre-split network chunks. */
function ndjsonResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

const line = (content: string, done = false) =>
  `${JSON.stringify({ message: { role: 'assistant', content }, done })}\n`;

const stubFetch = (handler: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  const spy = vi.fn(handler);
  vi.stubGlobal('fetch', spy as unknown as typeof fetch);
  return spy;
};

const bodyOf = (spy: ReturnType<typeof stubFetch>) =>
  JSON.parse((spy.mock.calls[0]?.[1] as RequestInit).body as string) as {
    model: string;
    stream: boolean;
    messages: { role: string; content: string }[];
    options: { num_predict: number };
  };

const request = (messages: LlmMessage[] = [{ role: 'user', content: 'What is the rent?' }]) => ({
  system: 'You answer only from the excerpts.',
  messages,
  maxOutputTokens: 1600,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('provider resolution', () => {
  it('defaults to a local provider that keeps excerpts on this machine', async () => {
    const provider = await createProvider('ollama');

    expect(provider.name).toBe('ollama');
    expect(provider.isExternal).toBe(false);
    expect(provider.isConfigured()).toBe(true);
  });

  it('disables answers when asked for none', async () => {
    const provider = await createProvider('none');

    expect(provider.isConfigured()).toBe(false);
    await expect(provider.complete(request())).rejects.toThrow(LlmError);
    await expect(
      provider.stream({ ...request(), onToken: () => undefined }),
    ).rejects.toThrow(/No language model is configured/);
  });

  it('rejects an unknown provider instead of choosing one', async () => {
    await expect(createProvider('openai' as 'ollama')).rejects.toThrow(/Unknown LLM_PROVIDER/);
  });

  it('builds Gemini only when it is explicitly named', async () => {
    const provider = await createProvider('gemini');

    expect(provider.name).toBe('gemini');
    // The whole point of the flag: this one sends excerpts off the machine.
    expect(provider.isExternal).toBe(true);
  });

  it('never reaches for an external provider on its own', async () => {
    // The default, an unknown value and "none" must all stay local. Only an
    // explicit LLM_PROVIDER=gemini may route document excerpts off-machine.
    expect((await createProvider('ollama')).isExternal).toBe(false);
    expect((await createProvider('none')).isExternal).toBe(false);
    await expect(createProvider('' as 'ollama')).rejects.toThrow(/Unknown LLM_PROVIDER/);
  });
});

describe('request shaping', () => {
  it('sends the system prompt as a leading system message', async () => {
    const spy = stubFetch(() => Response.json({ message: { content: 'ok' }, done: true }));
    await new OllamaProvider('llama3.1:8b', 'http://127.0.0.1:11434').complete(request());

    const body = bodyOf(spy);
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: 'You answer only from the excerpts.',
    });
    expect(body.messages[1]).toEqual({ role: 'user', content: 'What is the rent?' });
  });

  it('preserves conversation roles and order', async () => {
    const spy = stubFetch(() => Response.json({ message: { content: 'ok' }, done: true }));
    await new OllamaProvider().complete(
      request([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'second' },
        { role: 'user', content: 'third' },
      ]),
    );

    expect(bodyOf(spy).messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
  });

  it('omits an empty system message rather than sending a blank one', async () => {
    const spy = stubFetch(() => Response.json({ message: { content: 'ok' }, done: true }));
    await new OllamaProvider().complete({ ...request(), system: '   ' });

    expect(bodyOf(spy).messages[0]?.role).toBe('user');
  });

  it('passes the token budget and the configured model', async () => {
    const spy = stubFetch(() => Response.json({ message: { content: 'ok' }, done: true }));
    await new OllamaProvider('qwen2.5:7b').complete(request());

    const body = bodyOf(spy);
    expect(body.model).toBe('qwen2.5:7b');
    expect(body.options.num_predict).toBe(1600);
    expect(body.stream).toBe(false);
  });

  it('posts to the chat endpoint without doubling the slash', async () => {
    const spy = stubFetch(() => Response.json({ message: { content: 'ok' }, done: true }));
    await new OllamaProvider('llama3.1:8b', 'http://127.0.0.1:11434/').complete(request());

    expect(spy.mock.calls[0]?.[0]).toBe('http://127.0.0.1:11434/api/chat');
  });
});

describe('streaming', () => {
  it('emits each piece and returns the whole answer', async () => {
    stubFetch(() =>
      ndjsonResponse([line('Rent is '), line('1200 '), line('per month [1].'), line('', true)]),
    );

    const tokens: string[] = [];
    const answer = await new OllamaProvider().stream({
      ...request(),
      onToken: (text) => tokens.push(text),
    });

    expect(tokens).toEqual(['Rent is ', '1200 ', 'per month [1].']);
    expect(answer).toBe('Rent is 1200 per month [1].');
  });

  it('reassembles lines split across network chunks', async () => {
    const whole = line('Notice is 60 days.');
    stubFetch(() =>
      ndjsonResponse([
        whole.slice(0, 12),
        whole.slice(12, 30),
        whole.slice(30),
        line('', true),
      ]),
    );

    const answer = await new OllamaProvider().stream({ ...request(), onToken: () => undefined });
    expect(answer).toBe('Notice is 60 days.');
  });

  it('handles several objects arriving in one chunk', async () => {
    stubFetch(() => ndjsonResponse([line('a') + line('b') + line('c') + line('', true)]));

    const answer = await new OllamaProvider().stream({ ...request(), onToken: () => undefined });
    expect(answer).toBe('abc');
  });

  it('stops at the done marker and ignores anything after it', async () => {
    stubFetch(() => ndjsonResponse([line('kept'), line('', true), line('ignored')]));

    const answer = await new OllamaProvider().stream({ ...request(), onToken: () => undefined });
    expect(answer).toBe('kept');
  });

  it('accepts a final line with no trailing newline', async () => {
    stubFetch(() =>
      ndjsonResponse([line('first'), JSON.stringify({ message: { content: ' last' } })]),
    );

    const answer = await new OllamaProvider().stream({ ...request(), onToken: () => undefined });
    expect(answer).toBe('first last');
  });

  it('skips a malformed line rather than losing the answer', async () => {
    stubFetch(() => ndjsonResponse([line('good '), 'not json\n', line('parts'), line('', true)]));

    const answer = await new OllamaProvider().stream({ ...request(), onToken: () => undefined });
    expect(answer).toBe('good parts');
  });

  it('surfaces an error reported mid-stream', async () => {
    stubFetch(() => ndjsonResponse([line('partial'), `${JSON.stringify({ error: 'out of memory' })}\n`]));

    await expect(
      new OllamaProvider().stream({ ...request(), onToken: () => undefined }),
    ).rejects.toThrow(/out of memory/);
  });

  it('requests streaming mode', async () => {
    const spy = stubFetch(() => ndjsonResponse([line('x'), line('', true)]));
    await new OllamaProvider().stream({ ...request(), onToken: () => undefined });

    expect(bodyOf(spy).stream).toBe(true);
  });
});

describe('failures are explained, never hidden', () => {
  it('tells the operator how to install a missing model', async () => {
    stubFetch(() => new Response('model "llama3.1:8b" not found, try pulling it first', { status: 404 }));

    await expect(new OllamaProvider('llama3.1:8b').complete(request())).rejects.toThrow(
      /ollama pull llama3\.1:8b/,
    );
  });

  it('tells the operator how to start a daemon that is not running', async () => {
    stubFetch(() => {
      throw new TypeError('fetch failed');
    });

    await expect(new OllamaProvider().complete(request())).rejects.toThrow(/ollama serve/);
  });

  it('reports an unexpected status with its detail', async () => {
    stubFetch(() => new Response('upstream exploded', { status: 500 }));

    await expect(new OllamaProvider().complete(request())).rejects.toThrow(
      /Ollama returned 500: upstream exploded/,
    );
  });

  it('never resolves to an empty answer when the call failed', async () => {
    stubFetch(() => new Response('nope', { status: 503 }));

    await expect(new OllamaProvider().complete(request())).rejects.toThrow(LlmError);
  });

  it('is not configured without an address or a model', () => {
    expect(new OllamaProvider('llama3.1:8b', '').isConfigured()).toBe(false);
    expect(new OllamaProvider('', 'http://127.0.0.1:11434').isConfigured()).toBe(false);
  });
});
