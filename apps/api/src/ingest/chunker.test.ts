import { describe, expect, it } from 'vitest';
import { chunkDocument, embeddingTextFor } from './chunker.js';
import type { ExtractedLine, ExtractedPdf } from './pdf.js';

const line = (text: string, overrides: Partial<ExtractedLine> = {}): ExtractedLine => ({
  text,
  cells: [text],
  isTableRow: false,
  isHeading: false,
  fontSize: 10,
  ...overrides,
});

const doc = (pages: { pageNumber: number; lines: ExtractedLine[] }[]): ExtractedPdf => ({
  pageCount: pages.length,
  pages: pages.map((page) => ({
    ...page,
    text: page.lines.map((l) => l.text).join('\n'),
    isLikelyScanned: false,
  })),
  hasScannedPages: false,
  title: null,
});

describe('chunkDocument', () => {
  it('records the page range each chunk came from', () => {
    const chunks = chunkDocument(
      doc([
        { pageNumber: 4, lines: [line('Payment terms are net 30 days.')] },
        { pageNumber: 5, lines: [line('Late payments accrue 1.5% monthly interest.')] },
      ]),
    );

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.pageStart).toBe(4);
    expect(chunks[0]?.pageEnd).toBe(5);
  });

  it('keeps table rows intact rather than splitting mid-row', () => {
    const rows = Array.from({ length: 200 }, (_, i) =>
      line(`Region ${i} | ${i * 1000} | ${i * 2000} | ${i * 3000}`, { isTableRow: true }),
    );
    const chunks = chunkDocument(doc([{ pageNumber: 1, lines: rows }]));

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      for (const contentLine of chunk.content.split('\n')) {
        // Every line that looks like a row still has all four of its columns.
        expect(contentLine.split(' | ')).toHaveLength(4);
      }
    }
  });

  it('starts a new chunk at a heading once the current one can stand alone', () => {
    const body = (label: string) =>
      Array.from({ length: 30 }, (_, i) => line(`${label} sentence number ${i} with filler text.`));
    const chunks = chunkDocument(
      doc([
        {
          pageNumber: 1,
          lines: [
            line('Section 1 Termination', { isHeading: true }),
            ...body('first'),
            line('Section 2 Indemnity', { isHeading: true }),
            ...body('second'),
          ],
        },
      ]),
    );

    const headings = chunks.map((chunk) => chunk.heading);
    expect(headings).toContain('Section 1 Termination');
    expect(headings).toContain('Section 2 Indemnity');
  });

  it('overlaps consecutive chunks so answers spanning a boundary survive', () => {
    const lines = Array.from({ length: 120 }, (_, i) =>
      line(`Clause ${i}: the supplier shall deliver within the agreed window.`),
    );
    const chunks = chunkDocument(doc([{ pageNumber: 1, lines }]));

    expect(chunks.length).toBeGreaterThan(1);
    const firstTail = chunks[0]?.content.split('\n').slice(-1)[0] as string;
    expect(chunks[1]?.content).toContain(firstTail);
  });

  it('returns nothing for an empty document instead of an empty chunk', () => {
    expect(chunkDocument(doc([{ pageNumber: 1, lines: [line('   ')] }]))).toHaveLength(0);
  });

  it('prepends the heading only to the embedded text, leaving quotes faithful', () => {
    const chunk = { content: 'Net 30 days.', heading: 'Payment' };
    expect(embeddingTextFor(chunk)).toBe('Payment\n\nNet 30 days.');
    expect(embeddingTextFor({ content: 'Net 30 days.', heading: null })).toBe('Net 30 days.');
  });
});
