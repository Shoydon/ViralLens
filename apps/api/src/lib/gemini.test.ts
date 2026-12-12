import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LlmError, type LlmMessage } from './llm.js';

/**
 * The SDK is mocked so these tests never reach the network and need no key.
 * What is being checked is the translation into Gemini's request shape, the
 * streaming loop, and how failures are reported.
 */
const generateContent = vi.fn();
const generateContentStream = vi.fn();
const constructed: { apiKey?: string }[] = [];

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent, generateContentStream };
    constructor(options: { apiKey?: string }) {
      constructed.push(options);
    }
  },
}));

const { GeminiProvider } = await import('./gemini.js');

const provider = (model = 'gemini-2.5-flash', key = 'test-key') =>
  new GeminiProvider(model, key);

const request = (messages: LlmMessage[] = [{ role: 'user', content: 'What is the rent?' }]) => ({
  system: 'You answer only from the excerpts.',
  messages,
  maxOutputTokens: 1600,
});

async function* chunks(...texts: (string | undefined)[]) {
  for (const text of texts) yield { text };
}

const paramsOf = (spy: typeof generateContent) =>
  spy.mock.calls[0]?.[0] as {
    model: string;
    contents: { role: string; parts: { text: string }[] }[];
    config: { systemInstruction: string; maxOutputTokens: number; abortSignal?: AbortSignal };
  };

beforeEach(() => {
  generateContent.mockReset();
  generateContentStream.mockReset();
  constructed.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('provider identity', () => {
  it('declares itself external, because excerpts leave this machine', () => {
    expect(provider().isExternal).toBe(true);
    expect(provider().name).toBe('gemini');
  });

  it('is configured only with both a key and a model', () => {
    expect(provider().isConfigured()).toBe(true);
    expect(provider('gemini-2.5-flash', '').isConfigured()).toBe(false);
    expect(provider('gemini-2.5-flash', '   ').isConfigured()).toBe(false);
    expect(provider('', 'test-key').isConfigured()).toBe(false);
  });

  it('refuses to run without a key, naming the local alternative', async () => {
    const withoutKey = provider('gemini-2.5-flash', '');

    await expect(withoutKey.complete(request())).rejects.toThrow(/requires GEMINI_API_KEY/);
    await expect(withoutKey.complete(request())).rejects.toThrow(/LLM_PROVIDER=ollama/);
    await expect(
      withoutKey.stream({ ...request(), onToken: () => undefined }),
    ).rejects.toThrow(LlmError);
  });

  it('never constructs a client without a key', async () => {
    await provider('gemini-2.5-flash', '')
      .complete(request())
      .catch(() => undefined);
    expect(constructed).toHaveLength(0);
  });

  it('passes the key to the SDK and reuses the client', async () => {
    generateContent.mockResolvedValue({ text: 'ok' });
    const instance = provider('gemini-2.5-flash', 'secret-key');

    await instance.complete(request());
    await instance.complete(request());

    expect(constructed).toEqual([{ apiKey: 'secret-key' }]);
  });
});

describe('request shaping', () => {
  it('sends the system prompt as configuration, not as a message', async () => {
    generateContent.mockResolvedValue({ text: 'ok' });
    await provider().complete(request());

    const params = paramsOf(generateContent);
    expect(params.config.systemInstruction).toBe('You answer only from the excerpts.');
    expect(params.contents.every((c) => c.role !== 'system')).toBe(true);
  });

  it('carries the token budget and the model', async () => {
    generateContent.mockResolvedValue({ text: 'ok' });
    await provider('gemini-2.0-flash').complete(request());

    const params = paramsOf(generateContent);
    expect(params.model).toBe('gemini-2.0-flash');
    expect(params.config.maxOutputTokens).toBe(1600);
  });

  it('renames assistant turns to model turns', async () => {
    generateContent.mockResolvedValue({ text: 'ok' });
    await provider().complete(
      request([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'second' },
        { role: 'user', content: 'third' },
      ]),
    );

    expect(paramsOf(generateContent).contents).toEqual([
      { role: 'user', parts: [{ text: 'first' }] },
      { role: 'model', parts: [{ text: 'second' }] },
      { role: 'user', parts: [{ text: 'third' }] },
    ]);
  });

  it('omits the abort signal when none was given', async () => {
    generateContent.mockResolvedValue({ text: 'ok' });
    await provider().complete(request());

    expect('abortSignal' in paramsOf(generateContent).config).toBe(false);
  });

  it('forwards an abort signal while streaming', async () => {
    generateContentStream.mockResolvedValue(chunks('x'));
    const controller = new AbortController();

    await provider().stream({
      ...request(),
      onToken: () => undefined,
      signal: controller.signal,
    });

    expect(paramsOf(generateContentStream).config.abortSignal).toBe(controller.signal);
  });
});

describe('user-first history requirement', () => {
  it('drops leading model turns, which Gemini will not accept', () => {
    const contents = GeminiProvider.toContents([
      { role: 'assistant', content: 'an earlier answer' },
      { role: 'user', content: 'the follow-up' },
    ]);

    expect(contents).toEqual([{ role: 'user', parts: [{ text: 'the follow-up' }] }]);
  });

  it('drops several leading model turns', () => {
    const contents = GeminiProvider.toContents([
      { role: 'assistant', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
      { role: 'assistant', content: 'four' },
    ]);

    expect(contents.map((c) => c.role)).toEqual(['user', 'model']);
  });

  it('leaves a history that already starts with a user turn alone', () => {
    const contents = GeminiProvider.toContents([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
    ]);

    expect(contents.map((c) => c.role)).toEqual(['user', 'model']);
  });

  it('skips empty messages, which Gemini rejects as empty parts', () => {
    const contents = GeminiProvider.toContents([
      { role: 'user', content: '   ' },
      { role: 'user', content: 'real question' },
    ]);

    expect(contents).toHaveLength(1);
    expect(contents[0]?.parts?.[0]?.text).toBe('real question');
  });

  it('fails clearly rather than sending an empty conversation', async () => {
    await expect(
      provider().complete(request([{ role: 'assistant', content: 'only an answer' }])),
    ).rejects.toThrow(/no user message/);
    expect(generateContent).not.toHaveBeenCalled();
  });
});

describe('single-shot completion', () => {
  it('returns the response text', async () => {
    generateContent.mockResolvedValue({ text: 'Rent is 1200 per month [1].' });

    expect(await provider().complete(request())).toBe('Rent is 1200 per month [1].');
  });

  it('returns an empty string when the model produced no text', async () => {
    generateContent.mockResolvedValue({ text: undefined });

    expect(await provider().complete(request())).toBe('');
  });
});

describe('streaming', () => {
  it('emits each piece and returns the whole answer', async () => {
    generateContentStream.mockResolvedValue(chunks('Rent is ', '1200 ', 'per month [1].'));

    const tokens: string[] = [];
    const answer = await provider().stream({
      ...request(),
      onToken: (text) => tokens.push(text),
    });

    expect(tokens).toEqual(['Rent is ', '1200 ', 'per month [1].']);
    expect(answer).toBe('Rent is 1200 per month [1].');
  });

  it('ignores chunks carrying no text', async () => {
    generateContentStream.mockResolvedValue(chunks('kept', undefined, '', ' more'));

    const tokens: string[] = [];
    const answer = await provider().stream({ ...request(), onToken: (t) => tokens.push(t) });

    expect(tokens).toEqual(['kept', ' more']);
    expect(answer).toBe('kept more');
  });

  it('returns an empty answer for an empty stream without throwing', async () => {
    generateContentStream.mockResolvedValue(chunks());

    expect(await provider().stream({ ...request(), onToken: () => undefined })).toBe('');
  });

  it('propagates a failure part-way through instead of truncating silently', async () => {
    generateContentStream.mockResolvedValue(
      (async function* () {
        yield { text: 'partial' };
        throw new Error('stream broke');
      })(),
    );

    await expect(
      provider().stream({ ...request(), onToken: () => undefined }),
    ).rejects.toThrow(/stream broke/);
  });
});

describe('errors are explained', () => {
  const failWith = (error: unknown) => {
    generateContent.mockRejectedValue(error);
    generateContentStream.mockRejectedValue(error);
  };

  it('names a transient overload separately from a real failure', async () => {
    failWith(
      Object.assign(new Error('This model is currently experiencing high demand.'), {
        status: 503,
      }),
    );

    // Observed repeatedly against the live API: the request is fine, the model
    // is busy. Reporting it as a generic failure sends the operator hunting.
    await expect(provider().complete(request())).rejects.toThrow(/temporarily overloaded/);
    await expect(provider().complete(request())).rejects.not.toThrow(/request failed/);
  });

  it('recognises an overload message without a status code', async () => {
    failWith(new Error('503 UNAVAILABLE: The model is overloaded. Please try again later.'));

    await expect(provider().complete(request())).rejects.toThrow(/temporarily overloaded/);
  });

  it('names a rate limit, with the local alternative', async () => {
    failWith(Object.assign(new Error('Resource has been exhausted'), { status: 429 }));

    await expect(provider().complete(request())).rejects.toThrow(/rate limit or quota/);
    await expect(provider().complete(request())).rejects.toThrow(/LLM_PROVIDER=ollama/);
  });

  it('recognises a quota message without a status code', async () => {
    failWith(new Error('429 Too Many Requests: quota exceeded for this project'));

    await expect(provider().complete(request())).rejects.toThrow(/rate limit or quota/);
  });

  it('names a rejected key', async () => {
    failWith(Object.assign(new Error('API key not valid'), { status: 400 }));

    await expect(provider().complete(request())).rejects.toThrow(/rejected the API key/);
  });

  it('names an unknown model', async () => {
    failWith(Object.assign(new Error('models/nope is not found'), { status: 404 }));

    await expect(provider('nope').complete(request())).rejects.toThrow(/no model named "nope"/);
  });

  it('reports anything else as a plain failure, never as success', async () => {
    failWith(new Error('upstream exploded'));

    await expect(provider().complete(request())).rejects.toThrow(
      /Gemini request failed: upstream exploded/,
    );
    await expect(
      provider().stream({ ...request(), onToken: () => undefined }),
    ).rejects.toThrow(LlmError);
  });

  it('wraps every failure as an LlmError', async () => {
    failWith(new Error('whatever'));

    await expect(provider().complete(request())).rejects.toBeInstanceOf(LlmError);
  });
});
