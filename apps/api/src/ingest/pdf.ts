import { getDocument, type TextItem } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { versionTag } from '../crypto/hash.js';

/**
 * Every threshold that changes what extraction produces. It lives in one
 * object so the version tag below actually describes the behaviour: tune a
 * number here and the tag changes, which changes every document commitment
 * made afterwards. A tag derived from a version string alone would quietly
 * keep claiming to describe output it no longer matches.
 */
export const EXTRACTION_CONFIG = {
  /** Fraction of glyph height within which fragments count as one line. */
  lineToleranceFactor: 0.6,
  minLineTolerancePx: 2,
  /** A gap this many character-widths wide starts a new table cell. */
  columnGapCharFactor: 3,
  columnGapHeightFactor: 1.2,
  minColumnGapPx: 8,
  /** A smaller gap is just a word break. */
  wordGapCharFactor: 0.3,
  /** Cells needed before a line is treated as tabular. */
  tableMinCells: 3,
  /** How much larger than body text a line must be to read as a heading. */
  headingFontRatio: 1.15,
  headingMaxChars: 120,
  /** Below this many non-whitespace characters, a page is treated as scanned. */
  scannedCharThreshold: 40,
} as const;

export const PDF_EXTRACTOR_VERSION = versionTag('pdf-layout', '1', { ...EXTRACTION_CONFIG });

export const PLAIN_TEXT_EXTRACTOR_VERSION = versionTag('plain-text', '1', {
  markdownHeadings: true,
  pipeTables: true,
  tableMinCells: EXTRACTION_CONFIG.tableMinCells,
});

export interface ExtractedLine {
  text: string;
  /** Cells detected from horizontal gaps; length > 1 means a tabular row. */
  cells: string[];
  isTableRow: boolean;
  isHeading: boolean;
  fontSize: number;
}

export interface ExtractedPage {
  pageNumber: number;
  lines: ExtractedLine[];
  text: string;
  /** Almost no extractable text but visible content: an image-only page. */
  isLikelyScanned: boolean;
}

export interface ExtractedPdf {
  pageCount: number;
  pages: ExtractedPage[];
  hasScannedPages: boolean;
  title: string | null;
}

interface PositionedItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * pdf.js hands back loose text fragments with coordinates, not lines. Naive
 * extractors concatenate `item.str` and destroy every table in the document.
 * We rebuild lines from the y-coordinates, then split each line into cells
 * wherever the horizontal gap is much wider than that line's own character
 * width, and render those as `a | b | c`. Rows stay aligned and an LLM can
 * still read the table.
 */
export function buildLines(items: PositionedItem[]): ExtractedLine[] {
  const usable = items.filter((item) => item.text.trim().length > 0);
  if (usable.length === 0) return [];

  const sorted = [...usable].sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const groups: PositionedItem[][] = [];

  for (const item of sorted) {
    const current = groups[groups.length - 1];
    const reference = current?.[0];
    const tolerance = Math.max(
      EXTRACTION_CONFIG.minLineTolerancePx,
      (reference?.height ?? item.height) * EXTRACTION_CONFIG.lineToleranceFactor,
    );
    if (current && reference && Math.abs(reference.y - item.y) <= tolerance) {
      current.push(item);
    } else {
      groups.push([item]);
    }
  }

  // Median weighted by character count, not by fragment count: headings are
  // short and body text is long, so weighting by characters makes this track
  // the body font size instead of being dragged up by a few large fragments.
  const bodyFontSize = characterWeightedMedianHeight(usable);

  return groups.map((group) => {
    const ordered = [...group].sort((a, b) => a.x - b.x);
    const cells: string[] = [];
    let currentCell = '';
    let previous: PositionedItem | null = null;

    for (const item of ordered) {
      if (previous) {
        const gap = item.x - (previous.x + previous.width);
        // Width per character of the fragment we just placed.
        const charWidth = previous.width / Math.max(1, previous.text.length);
        const columnGap = Math.max(
          charWidth * EXTRACTION_CONFIG.columnGapCharFactor,
          previous.height * EXTRACTION_CONFIG.columnGapHeightFactor,
          EXTRACTION_CONFIG.minColumnGapPx,
        );
        if (gap > columnGap) {
          cells.push(currentCell.trim());
          currentCell = '';
        } else if (gap > charWidth * EXTRACTION_CONFIG.wordGapCharFactor && !currentCell.endsWith(' ')) {
          currentCell += ' ';
        }
      }
      currentCell += item.text;
      previous = item;
    }
    if (currentCell.trim().length > 0) cells.push(currentCell.trim());

    const cleanCells = cells.filter((cell) => cell.length > 0);
    const isTableRow = cleanCells.length >= EXTRACTION_CONFIG.tableMinCells;
    const text = isTableRow ? cleanCells.join(' | ') : cleanCells.join(' ');
    const fontSize = Math.max(...group.map((item) => item.height));
    const isHeading =
      !isTableRow &&
      text.length > 0 &&
      text.length <= EXTRACTION_CONFIG.headingMaxChars &&
      fontSize > bodyFontSize * EXTRACTION_CONFIG.headingFontRatio &&
      !text.endsWith('.');

    return { text, cells: cleanCells, isTableRow, isHeading, fontSize };
  });
}

function characterWeightedMedianHeight(items: PositionedItem[]): number {
  const sorted = [...items].sort((a, b) => a.height - b.height);
  const totalChars = sorted.reduce((sum, item) => sum + item.text.trim().length, 0);
  if (totalChars === 0) return 10;
  let seen = 0;
  for (const item of sorted) {
    seen += item.text.trim().length;
    if (seen >= totalChars / 2) return item.height;
  }
  return sorted[sorted.length - 1]?.height ?? 10;
}

const isTextItem = (item: unknown): item is TextItem =>
  typeof (item as TextItem)?.str === 'string';

export async function extractPdf(data: Uint8Array): Promise<ExtractedPdf> {
  const pdf = await getDocument({
    data,
    useSystemFonts: true,
    isEvalSupported: false,
    useWorkerFetch: false,
  }).promise;

  const pages: ExtractedPage[] = [];
  let title: string | null = null;

  try {
    const metadata = await pdf.getMetadata().catch(() => null);
    const rawTitle = metadata?.info?.['Title'];
    if (typeof rawTitle === 'string' && rawTitle.trim().length > 2) title = rawTitle.trim();

    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent({ includeMarkedContent: false });

      const items: PositionedItem[] = content.items.filter(isTextItem).map((item) => ({
        text: item.str,
        x: item.transform[4] ?? 0,
        y: item.transform[5] ?? 0,
        width: item.width,
        height: item.height || Math.abs(item.transform[3] ?? 10),
      }));

      const lines = buildLines(items);
      const text = lines
        .map((line) => line.text)
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

      pages.push({
        pageNumber,
        lines,
        text,
        isLikelyScanned:
          text.replace(/\s/g, '').length < EXTRACTION_CONFIG.scannedCharThreshold,
      });
      page.cleanup();
    }
  } finally {
    await pdf.destroy().catch(() => undefined);
  }

  return {
    pageCount: pdf.numPages,
    pages,
    hasScannedPages: pages.some((page) => page.isLikelyScanned),
    title,
  };
}

/** Plain-text files and markdown go through the same chunker as one long page. */
export function extractPlainText(text: string): ExtractedPdf {
  const lines = text.split(/\r?\n/).map((raw) => {
    const value = raw.trim();
    const cells = value.includes('|')
      ? value.split('|').map((cell) => cell.trim()).filter(Boolean)
      : [value];
    return {
      text: value,
      cells,
      isTableRow: cells.length >= EXTRACTION_CONFIG.tableMinCells,
      isHeading: /^#{1,6}\s/.test(raw) || (value.length > 0 && value.length < 80 && value === value.toUpperCase() && /[A-Z]/.test(value)),
      fontSize: 10,
    } satisfies ExtractedLine;
  });

  return {
    pageCount: 1,
    pages: [
      {
        pageNumber: 1,
        lines,
        text: text.trim(),
        isLikelyScanned: false,
      },
    ],
    hasScannedPages: false,
    title: null,
  };
}
