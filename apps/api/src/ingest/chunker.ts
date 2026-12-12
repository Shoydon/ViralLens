import { versionTag } from '../crypto/hash.js';
import type { ExtractedPdf } from './pdf.js';

export interface Chunk {
  ordinal: number;
  content: string;
  pageStart: number;
  pageEnd: number;
  heading: string | null;
}

export interface ChunkOptions {
  /** Rough target size. We count characters and assume ~4 chars per token. */
  targetChars?: number;
  maxChars?: number;
  minChars?: number;
  overlapChars?: number;
}

interface Unit {
  text: string;
  page: number;
  isHeading: boolean;
  isTableRow: boolean;
}

export const CHUNKER_DEFAULTS = {
  targetChars: 3200,
  maxChars: 4200,
  minChars: 600,
  overlapChars: 480,
} satisfies Required<ChunkOptions>;

/**
 * Resolves caller options against the defaults. Shared by `chunkDocument` and
 * `chunkerVersionFor` so the recorded version always describes the settings
 * that actually ran, with no `undefined` holes reaching the hasher.
 */
export function resolveChunkOptions(options: ChunkOptions = {}): Required<ChunkOptions> {
  return {
    targetChars: options.targetChars ?? CHUNKER_DEFAULTS.targetChars,
    maxChars: options.maxChars ?? CHUNKER_DEFAULTS.maxChars,
    minChars: options.minChars ?? CHUNKER_DEFAULTS.minChars,
    overlapChars: options.overlapChars ?? CHUNKER_DEFAULTS.overlapChars,
  };
}

export const chunkerVersionFor = (options: ChunkOptions = {}): string =>
  versionTag('structure-chunker', '1', resolveChunkOptions(options));

/**
 * Chunks follow the document's own structure rather than a fixed character
 * stride: we break at headings and paragraph boundaries, never mid-table-row,
 * and carry a short overlap so an answer that straddles a boundary still has
 * both halves available. Every chunk records the page range it came from,
 * which is what makes a citation clickable.
 */
export function chunkDocument(extracted: ExtractedPdf, options: ChunkOptions = {}): Chunk[] {
  const { targetChars, maxChars, minChars, overlapChars } = resolveChunkOptions(options);

  const units: Unit[] = [];
  for (const page of extracted.pages) {
    for (const line of page.lines) {
      if (line.text.trim().length === 0) continue;
      units.push({
        text: line.text,
        page: page.pageNumber,
        isHeading: line.isHeading,
        isTableRow: line.isTableRow,
      });
    }
  }

  const chunks: Chunk[] = [];
  let buffer: Unit[] = [];
  let bufferChars = 0;
  let heading: string | null = null;
  let headingForBuffer: string | null = null;

  const flush = (): void => {
    const content = buffer
      .map((unit) => unit.text)
      .join('\n')
      .trim();
    if (content.length === 0) {
      buffer = [];
      bufferChars = 0;
      return;
    }

    const pages = buffer.map((unit) => unit.page);
    chunks.push({
      ordinal: chunks.length,
      content,
      pageStart: Math.min(...pages),
      pageEnd: Math.max(...pages),
      heading: headingForBuffer,
    });

    // Keep the tail of this chunk as the head of the next one.
    const carried: Unit[] = [];
    let carriedChars = 0;
    for (let i = buffer.length - 1; i >= 0; i -= 1) {
      const unit = buffer[i] as Unit;
      if (carriedChars + unit.text.length > overlapChars) break;
      carried.unshift(unit);
      carriedChars += unit.text.length + 1;
    }
    buffer = carried;
    bufferChars = carriedChars;
    headingForBuffer = heading;
  };

  for (const unit of units) {
    if (unit.isHeading) {
      // A new section starts: close the current chunk if it is big enough to
      // stand alone, then let the new heading label whatever follows.
      if (bufferChars >= minChars) flush();
      heading = unit.text;
      headingForBuffer = unit.text;
    }

    const projected = bufferChars + unit.text.length + 1;
    if (projected > maxChars && bufferChars >= minChars) {
      flush();
    } else if (projected > targetChars && bufferChars >= minChars && !unit.isTableRow) {
      flush();
    }

    if (headingForBuffer === null) headingForBuffer = heading;
    buffer.push(unit);
    bufferChars += unit.text.length + 1;
  }

  if (buffer.length > 0) {
    const content = buffer.map((unit) => unit.text).join('\n').trim();
    if (content.length > 0) {
      const pages = buffer.map((unit) => unit.page);
      chunks.push({
        ordinal: chunks.length,
        content,
        pageStart: Math.min(...pages),
        pageEnd: Math.max(...pages),
        heading: headingForBuffer,
      });
    }
  }

  return dropDuplicateTail(chunks);
}

/** Overlap can make the final chunk a strict subset of the previous one. */
function dropDuplicateTail(chunks: Chunk[]): Chunk[] {
  if (chunks.length < 2) return chunks;
  const last = chunks[chunks.length - 1] as Chunk;
  const previous = chunks[chunks.length - 2] as Chunk;
  if (previous.content.includes(last.content)) {
    return chunks.slice(0, -1);
  }
  return chunks;
}

/** What actually gets embedded: heading context improves recall on short chunks. */
export const embeddingTextFor = (chunk: Pick<Chunk, 'content' | 'heading'>): string =>
  chunk.heading ? `${chunk.heading}\n\n${chunk.content}` : chunk.content;
