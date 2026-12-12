import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLlmProvider, type LlmProvider, type LlmStreamRequest } from '../lib/llm.js';
import {
  buildCitations,
  buildDateRangeNotes,
  buildSystemPrompt,
  standaloneQuestion,
  buildSourceBlock,
  extractDateRanges,
  extractUsedMarkers,
  isUnsupportedAnswer,
  splitGroundedAnswer,
  streamAnswer,
  UNSUPPORTED_PREFIX,
} from './answer.js';
import type { RetrievedChunk } from '../retrieval/search.js';

const NOW = new Date('2026-12-12T12:00:00.000Z');

const chunk = (overrides: Partial<RetrievedChunk> = {}): RetrievedChunk => ({
  chunkId: 'chunk-1',
  documentId: 'doc-1',
  documentFilename: 'lease.pdf',
  documentVersion: 2,
  familyName: 'lease',
  pageStart: 7,
  pageEnd: 7,
  heading: 'Rent',
  content: 'Rent is payable on the first day of each month.',
  vectorRank: 1,
  keywordRank: null,
  score: 0.5,
  ...overrides,
});

describe('extractUsedMarkers', () => {
  it('collects each cited excerpt once, in order', () => {
    expect(extractUsedMarkers('Yes [2]. Also [1] and again [2].', 3)).toEqual([1, 2]);
  });

  it('ignores markers that point past the excerpts we supplied', () => {
    expect(extractUsedMarkers('Claim [9] and [1]', 2)).toEqual([1]);
  });

  it('finds nothing in an uncited answer', () => {
    expect(extractUsedMarkers('No citations here.', 3)).toEqual([]);
  });
});

describe('buildCitations', () => {
  it('maps markers back to the document and page they came from', () => {
    const chunks = [chunk(), chunk({ chunkId: 'chunk-2', pageStart: 12, pageEnd: 13 })];
    const citations = buildCitations('Rent is monthly [1], reviewed annually [2].', chunks);

    expect(citations).toHaveLength(2);
    expect(citations[0]).toMatchObject({ marker: 1, chunkId: 'chunk-1', pageStart: 7 });
    expect(citations[1]).toMatchObject({ marker: 2, chunkId: 'chunk-2', pageEnd: 13 });
  });

  it('leaves out excerpts the answer never cited', () => {
    const chunks = [chunk(), chunk({ chunkId: 'chunk-2' })];
    expect(buildCitations('Only the first [1].', chunks).map((c) => c.chunkId)).toEqual(['chunk-1']);
  });

  it('truncates long quotes but keeps them verbatim up to the cut', () => {
    const long = 'x'.repeat(1000);
    const [citation] = buildCitations('See [1]', [chunk({ content: long })]);
    expect(citation?.quote.endsWith('…')).toBe(true);
    expect(citation?.quote.length).toBeLessThan(long.length);
  });
});

describe('isUnsupportedAnswer', () => {
  it('treats an answer with no citations as unsupported', () => {
    expect(isUnsupportedAnswer('The deadline is in March.', [])).toBe(true);
  });

  it('treats the refusal opening as unsupported even if something got cited', () => {
    const citations = buildCitations('See [1]', [chunk()]);
    expect(isUnsupportedAnswer(`${UNSUPPORTED_PREFIX}. See [1]`, citations)).toBe(true);
  });

  it('accepts a cited answer', () => {
    const citations = buildCitations('Rent is monthly [1].', [chunk()]);
    expect(isUnsupportedAnswer('Rent is monthly [1].', citations)).toBe(false);
  });

  it('accepts a cited answer that calculates across excerpts', () => {
    const answer = 'Approximately 3 years as of December 2026 [1][2].';
    const citations = buildCitations(answer, [chunk(), chunk({ chunkId: 'chunk-2' })]);

    expect(citations).toHaveLength(2);
    expect(isUnsupportedAnswer(answer, citations)).toBe(false);
  });
});

describe('splitGroundedAnswer', () => {
  it('keeps a fully grounded answer as one supported segment', () => {
    const answer = 'Rent is monthly [1].';

    expect(splitGroundedAnswer(answer)).toEqual({ supported: answer, unsupported: null });
    expect(isUnsupportedAnswer(answer, buildCitations(answer, [chunk()]))).toBe(false);
  });

  it('separates supported and unsupported segments', () => {
    const answer = `Rent is monthly [1].\n\n${UNSUPPORTED_PREFIX}. The documents do not mention late fees.`;
    const { supported, unsupported } = splitGroundedAnswer(answer);
    const citations = buildCitations(supported, [chunk()]);

    expect(supported).toBe('Rent is monthly [1].');
    expect(unsupported).toBe(`${UNSUPPORTED_PREFIX}. The documents do not mention late fees.`);
    expect(citations).toHaveLength(1);
    expect(isUnsupportedAnswer(answer, citations)).toBe(false);
  });

  it('treats a refusal-only answer as fully ungrounded', () => {
    const answer = `${UNSUPPORTED_PREFIX}. Nothing in your documents covers that.`;
    const { supported, unsupported } = splitGroundedAnswer(answer);

    expect(supported).toBe('');
    expect(unsupported).toBe(answer);
    expect(isUnsupportedAnswer(answer, buildCitations(supported, [chunk()]))).toBe(true);
  });
});

describe('buildSourceBlock', () => {
  it('labels every excerpt with its document, version and page range', () => {
    const block = buildSourceBlock([chunk({ pageStart: 3, pageEnd: 4 })]);
    expect(block).toContain('id="1"');
    expect(block).toContain('document="lease.pdf"');
    expect(block).toContain('version="2"');
    expect(block).toContain('location="pages 3-4"');
  });
});

describe('date range reasoning', () => {
  it('calculates one employment period', () => {
    const notes = extractDateRanges(
      [chunk({ content: 'Blockchain Developer – Ignitus Networks (Jan 2024 – Dec 2024)' })],
      NOW,
    );

    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ excerpt: 1, months: 12, ongoing: false });
    expect(buildDateRangeNotes(notes, NOW)).toContain('Jan 2024 – Dec 2024 = 12 months');
  });

  it('adds multiple consecutive employment periods', () => {
    const notes = extractDateRanges(
      [
        chunk({
          content:
            'Blockchain Developer – Ignitus Networks (Jan 2024 – Dec 2024)\n' +
            'Software Engineer – DZap (Jan 2025 – Present)',
        }),
      ],
      NOW,
    );

    expect(notes.map((note) => note.months)).toEqual([12, 24]);
    expect(notes[1]?.end).toEqual({ year: 2026, month: 12 });
    expect(buildDateRangeNotes(notes, NOW)).toContain(
      'Sum of the listed ranges if they are all relevant: 36 months (3.0 years)',
    );
  });

  it('reads Present using the current date', () => {
    const notes = extractDateRanges(
      [chunk({ content: 'Software Engineer – DZap (Jan 2025 – Present)' })],
      NOW,
    );

    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ months: 24, ongoing: true, end: { year: 2026, month: 12 } });
    expect(buildDateRangeNotes(notes, NOW)).toContain('Present read as Dec 2026');
  });

  it('does not calculate missing or ambiguous dates', () => {
    const notes = extractDateRanges(
      [
        chunk({
          content:
            'Software Engineer – DZap (Jan 2024 –)\n' +
            'Blockchain Developer – Ignitus Networks (2024 – 2025)\n' +
            'Consultant – Independent (Present)',
        }),
      ],
      NOW,
    );

    expect(notes).toEqual([]);
  });

  it('does not invent dates for unsupported employment claims', () => {
    const notes = extractDateRanges(
      [chunk({ content: 'Software Engineer at Acme\nBlockchain Developer at Ignitus Networks' })],
      NOW,
    );

    expect(notes).toEqual([]);
  });

  it('gives the model the current date and allows bounded arithmetic', () => {
    const prompt = buildSystemPrompt(NOW);

    expect(prompt).toContain("Today's date is December 12, 2026");
    expect(prompt).toContain('simple arithmetic');
    expect(prompt).toContain('Cite every factual claim');
  });

  it('passes the current date and date notes into the model request', async () => {
    let request: LlmStreamRequest | undefined;
    setLlmProvider({
      name: 'none',
      model: 'spy',
      isExternal: false,
      isConfigured: () => true,
      async complete() {
        return '';
      },
      async stream(input) {
        request = input;
        return '';
      },
    });

    await streamAnswer({
      question: 'How many years have I worked?',
      chunks: [
        chunk({
          content:
            'Blockchain Developer – Ignitus Networks (Jan 2024 – Dec 2024)\n' +
            'Software Engineer – DZap (Jan 2025 – Present)',
        }),
      ],
      history: [],
      onToken: () => undefined,
      now: NOW,
    });

    expect(request?.system).toContain("Today's date is December 12, 2026");
    expect(request?.messages.at(-1)?.content).toContain('Derived date arithmetic');
    expect(request?.messages.at(-1)?.content).toContain('36 months (3.0 years)');
  });
});

/** Records whether anything reached the model. */
function spyProvider(): { provider: LlmProvider; calls: () => number } {
  let calls = 0;
  const provider: LlmProvider = {
    name: 'none',
    model: 'spy',
    isExternal: false,
    isConfigured: () => true,
    async complete() {
      calls += 1;
      return 'rewritten question';
    },
    async stream() {
      calls += 1;
      return '';
    },
  };
  return { provider, calls: () => calls };
}

afterEach(() => {
  setLlmProvider(null);
  vi.restoreAllMocks();
});

describe('standaloneQuestion', () => {
  it('makes no model call at all when there is no history', async () => {
    const { provider, calls } = spyProvider();
    setLlmProvider(provider);

    const question = 'What is the termination notice period?';
    expect(await standaloneQuestion(question, [])).toBe(question);
    // The first question of a conversation has nothing to disambiguate, so
    // paying for a rewrite would be waste — and on a rate-limited free tier,
    // waste that costs the next real answer.
    expect(calls()).toBe(0);
  });

  it('rewrites once there is history to resolve against', async () => {
    const { provider, calls } = spyProvider();
    setLlmProvider(provider);

    const rewritten = await standaloneQuestion('and the renewal clause?', [
      { role: 'user', content: 'What is the notice period?' },
      { role: 'assistant', content: 'Sixty days [1].' },
    ]);

    expect(rewritten).toBe('rewritten question');
    expect(calls()).toBe(1);
  });

  it('falls back to the original question when the rewrite fails', async () => {
    setLlmProvider({
      name: 'none',
      model: 'broken',
      isExternal: false,
      isConfigured: () => true,
      async complete() {
        throw new Error('model unavailable');
      },
      async stream() {
        return '';
      },
    });

    const question = 'and the renewal clause?';
    expect(
      await standaloneQuestion(question, [{ role: 'user', content: 'earlier' }]),
    ).toBe(question);
  });

  it('keeps the original question when the rewrite comes back unusable', async () => {
    setLlmProvider({
      name: 'none',
      model: 'chatty',
      isExternal: false,
      isConfigured: () => true,
      async complete() {
        return 'x'.repeat(900);
      },
      async stream() {
        return '';
      },
    });

    const question = 'and the renewal clause?';
    expect(
      await standaloneQuestion(question, [{ role: 'user', content: 'earlier' }]),
    ).toBe(question);
  });
});
