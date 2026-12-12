import { splitGroundedAnswer, UNSUPPORTED_PREFIX, type Citation } from '@virallens/shared';
import { config } from '../config.js';
import { getLlm } from '../lib/llm.js';
import type { RetrievedChunk } from '../retrieval/search.js';

export { splitGroundedAnswer, UNSUPPORTED_PREFIX };

export const SYSTEM_PROMPT = `You answer questions about the user's own documents. You are given numbered excerpts retrieved from those documents, and nothing else.

Rules, in priority order:

1. Use only the excerpts. You may combine facts, compare them, and do simple arithmetic (such as adding date ranges or calculating elapsed time) only when every number or date used is explicitly present in the excerpts. Do not use outside knowledge to add facts, employment history, or dates. For "Present", "Current", "Now" and "Ongoing", use the current date given below.
2. Cite every factual claim with the excerpt number it came from, in square brackets, like [2]. Put the marker immediately after the claim. A sentence may carry several markers: [1][3]. When you calculate from dates or numbers, cite every excerpt whose values you used.
3. Answer every part of the question that the excerpts support. If only some parts are supported, answer those parts first with citations. Then start a new paragraph with "I can't answer that from your documents." and briefly say what information is missing. Do not cite anything in that final paragraph.
4. If none of the excerpts support any part of the question, reply only with "I can't answer that from your documents." and what you would need. Begin the reply with that sentence. Do not guess, and do not offer a partial answer dressed up as a full one. A wrong answer is worse than no answer.
5. If the excerpts conflict with each other, say so and cite both sides rather than silently choosing one.
6. Quote exact figures, dates, names, and clause numbers as written. Do not round or invent source values. A calculated duration or total is allowed, but say it is approximate when appropriate.
7. If a calculation needs a date that is missing or ambiguous, say what is missing and do not assume it.
8. Keep the answer as short as the question allows. No preamble, no restating the question, no offers to help further.

Excerpts come from the current version of each document. Do not speculate about other versions or other documents.`;

export const buildSourceBlock = (chunks: RetrievedChunk[]): string =>
  chunks
    .map((chunk, index) => {
      const pages =
        chunk.pageStart === chunk.pageEnd
          ? `page ${chunk.pageStart}`
          : `pages ${chunk.pageStart}-${chunk.pageEnd}`;
      const heading = chunk.heading ? ` — ${chunk.heading}` : '';
      return `<excerpt id="${index + 1}" document="${chunk.documentFilename}" version="${chunk.documentVersion}" location="${pages}"${heading ? ` section="${chunk.heading}"` : ''}>
${chunk.content}
</excerpt>`;
    })
    .join('\n\n');

const MONTH_NUMBERS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const MONTH_LABELS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

const MONTH_FULL_LABELS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const MONTH_NAME_PATTERN =
  'Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|' +
  'Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?';

interface MonthYear {
  year: number;
  month: number;
}

export interface DateRangeNote {
  /** 1-based excerpt id, matching the numbered excerpt block. */
  excerpt: number;
  label: string;
  start: MonthYear;
  end: MonthYear;
  months: number;
  ongoing: boolean;
}

const parseMonthYear = (value: string): MonthYear | null => {
  const match = /^([A-Za-z]+)\.?\s+(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const month = MONTH_NUMBERS[(match[1] as string).slice(0, 3).toLowerCase()];
  const year = Number(match[2]);
  if (!month || !Number.isInteger(year) || year < 1900 || year > 2100) return null;
  return { year, month };
};

const formatMonthYear = ({ year, month }: MonthYear): string =>
  `${MONTH_LABELS[month - 1]} ${year}`;

const formatFullDate = (date: Date): string =>
  `${MONTH_FULL_LABELS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;

/**
 * Pulls explicit month-year ranges out of the excerpts and computes their
 * inclusive month counts. Anything missing or ambiguous is left out rather
 * than guessed at; the model is told to report those gaps instead.
 */
export function extractDateRanges(chunks: RetrievedChunk[], now: Date): DateRangeNote[] {
  const pattern = new RegExp(
    `(${MONTH_NAME_PATTERN})\\.?\\s+(\\d{4})\\s*(?:-|–|—|to)\\s*` +
      `(?:(${MONTH_NAME_PATTERN})\\.?\\s+(\\d{4})|Present|Current|Now|Ongoing)`,
    'gi',
  );
  const nowMonth = { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 };
  const notes: DateRangeNote[] = [];
  const seen = new Set<string>();

  chunks.forEach((chunk, index) => {
    for (const match of chunk.content.matchAll(pattern)) {
      const start = parseMonthYear(`${match[1]} ${match[2]}`);
      const ongoing = match[4] === undefined;
      const end = ongoing ? nowMonth : parseMonthYear(`${match[3]} ${match[4]}`);
      if (!start || !end) continue;

      const months = (end.year - start.year) * 12 + (end.month - start.month) + 1;
      if (months <= 0) continue;

      const label = (match[0] as string).replace(/\s+/g, ' ').trim();
      const key = `${label.toLowerCase()}|${start.year}-${start.month}|${end.year}-${end.month}`;
      if (seen.has(key)) continue;
      seen.add(key);

      notes.push({ excerpt: index + 1, label, start, end, months, ongoing });
    }
  });

  return notes;
}

export function buildDateRangeNotes(notes: DateRangeNote[], now: Date): string {
  if (notes.length === 0) return '';

  const lines = notes.map((note) => {
    const present = note.ongoing
      ? ` (Present read as ${formatMonthYear({
          year: now.getUTCFullYear(),
          month: now.getUTCMonth() + 1,
        })})`
      : '';
    return `- Excerpt ${note.excerpt}: ${note.label} = ${note.months} month${
      note.months === 1 ? '' : 's'
    }${present}.`;
  });

  if (notes.length > 1) {
    const total = notes.reduce((sum, note) => sum + note.months, 0);
    lines.push(
      `- Sum of the listed ranges if they are all relevant: ${total} months (${(
        total / 12
      ).toFixed(1)} years).`,
    );
  }

  return lines.join('\n');
}

export function buildSystemPrompt(now: Date = new Date()): string {
  return `${SYSTEM_PROMPT}

Today's date is ${formatFullDate(now)}. Treat "Present", "Current", "Now" and "Ongoing" in an excerpt as that date when calculating durations or totals.`;
}

/** Pull the excerpt numbers the model actually used out of the answer text. */
export function extractUsedMarkers(answer: string, sourceCount: number): number[] {
  const used = new Set<number>();
  for (const match of answer.matchAll(/\[(\d{1,2})\]/g)) {
    const value = Number(match[1]);
    if (value >= 1 && value <= sourceCount) used.add(value);
  }
  return [...used].sort((a, b) => a - b);
}

const QUOTE_LENGTH = 420;

/** Attestations keyed by chunk id, produced by the provenance layer. */
export type AttestationLookup = Map<
  string,
  { attestation: Citation['attestation']; binding: Citation['binding'] }
>;

/**
 * Builds one citation from a retrieved chunk. The attestation is looked up by
 * chunk id, never derived from anything the model produced.
 */
export function toCitation(
  chunk: RetrievedChunk,
  marker: number,
  attestations?: AttestationLookup,
): Citation {
  const attested = attestations?.get(chunk.chunkId);
  const citation: Citation = {
    marker,
    chunkId: chunk.chunkId,
    documentId: chunk.documentId,
    documentFilename: chunk.documentFilename,
    documentVersion: chunk.documentVersion,
    pageStart: chunk.pageStart,
    pageEnd: chunk.pageEnd,
    quote:
      chunk.content.length > QUOTE_LENGTH
        ? `${chunk.content.slice(0, QUOTE_LENGTH).trimEnd()}…`
        : chunk.content,
  };
  if (attested?.attestation) citation.attestation = attested.attestation;
  if (attested?.binding) citation.binding = attested.binding;
  return citation;
}

export function buildCitations(
  answer: string,
  chunks: RetrievedChunk[],
  attestations?: AttestationLookup,
): Citation[] {
  return extractUsedMarkers(answer, chunks.length).map((marker) =>
    toCitation(chunks[marker - 1] as RetrievedChunk, marker, attestations),
  );
}

export const isUnsupportedAnswer = (answer: string, citations: Citation[]): boolean =>
  citations.length === 0 ||
  answer.trim().toLowerCase().startsWith(UNSUPPORTED_PREFIX.toLowerCase());

export interface HistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Follow-ups like "and what about the renewal clause?" are meaningless to a
 * retriever on their own. One cheap call rewrites them into a standalone
 * question before search; the original question is still what we answer.
 */
export async function standaloneQuestion(
  question: string,
  history: HistoryTurn[],
): Promise<string> {
  if (history.length === 0) return question;
  try {
    const llm = await getLlm();
    const text = (
      await llm.complete({
        system:
          'Rewrite the final user question so it stands alone without the conversation, preserving its exact meaning and any named sections, figures or documents. Reply with the rewritten question only. If it already stands alone, repeat it unchanged.',
        maxOutputTokens: 200,
        messages: [
          {
            role: 'user',
            content: `${history
              .slice(-6)
              .map((turn) => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.content}`)
              .join('\n')}\nUser: ${question}`,
          },
        ],
      })
    ).trim();
    return text.length > 0 && text.length < 600 ? text : question;
  } catch {
    return question;
  }
}

export interface StreamAnswerOptions {
  question: string;
  chunks: RetrievedChunk[];
  history: HistoryTurn[];
  onToken: (text: string) => void;
  /** Injectable clock for deterministic date calculations in tests. */
  now?: Date;
}

export async function streamAnswer(options: StreamAnswerOptions): Promise<string> {
  const llm = await getLlm();
  const now = options.now ?? new Date();
  const dateNotes = buildDateRangeNotes(extractDateRanges(options.chunks, now), now);
  const dateBlock = dateNotes
    ? `\n\nDerived date arithmetic from the excerpts (cite the excerpt ids whose dates you use):\n${dateNotes}`
    : '';

  // The prompt, the excerpt block and the citation format are unchanged by
  // which provider runs them; only the transport below this call differs.
  return llm.stream({
    system: buildSystemPrompt(now),
    maxOutputTokens: 1600,
    messages: [
      ...options.history.slice(-6).map((turn) => ({
        role: turn.role,
        content: turn.content,
      })),
      {
        role: 'user' as const,
        content: `Excerpts from my documents:\n\n${buildSourceBlock(options.chunks)}${dateBlock}\n\nMy question: ${options.question}`,
      },
    ],
    onToken: options.onToken,
  });
}
