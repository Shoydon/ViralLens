import { describe, expect, it } from 'vitest';
import { buildLines, extractPlainText } from './pdf.js';

/** pdf.js gives fragments with coordinates; these mimic a small table. */
const item = (text: string, x: number, y: number, width = text.length * 5) => ({
  text,
  x,
  y,
  width,
  height: 10,
});

describe('buildLines', () => {
  it('groups fragments on the same baseline into one line', () => {
    const lines = buildLines([
      item('The supplier', 50, 700),
      item('shall deliver', 115, 700),
      item('Next paragraph', 50, 660),
    ]);

    expect(lines).toHaveLength(2);
    expect(lines[0]?.text).toBe('The supplier shall deliver');
  });

  it('turns wide horizontal gaps into table cells instead of running text together', () => {
    const lines = buildLines([
      item('Region', 50, 600, 30),
      item('2023', 300, 600, 20),
      item('2024', 420, 600, 20),
      item('Change', 540, 600, 30),
    ]);

    expect(lines[0]?.isTableRow).toBe(true);
    expect(lines[0]?.cells).toEqual(['Region', '2023', '2024', 'Change']);
    expect(lines[0]?.text).toBe('Region | 2023 | 2024 | Change');
  });

  it('does not treat an ordinary sentence as a table row', () => {
    const lines = buildLines([
      item('This', 50, 500, 18),
      item('is', 70, 500, 8),
      item('prose.', 80, 500, 28),
    ]);
    expect(lines[0]?.isTableRow).toBe(false);
  });

  it('flags larger short lines as headings', () => {
    const lines = buildLines([
      { ...item('TERMINATION', 50, 700, 80), height: 16 },
      item('The agreement ends when either party gives notice.', 50, 670),
    ]);

    expect(lines[0]?.isHeading).toBe(true);
    expect(lines[1]?.isHeading).toBe(false);
  });

  it('ignores whitespace-only fragments', () => {
    expect(buildLines([item('   ', 50, 700)])).toHaveLength(0);
  });
});

describe('extractPlainText', () => {
  it('reads markdown headings and pipe tables', () => {
    const result = extractPlainText('# Policy\n\nA | B | C\nplain line');
    const lines = result.pages[0]?.lines ?? [];
    expect(lines.find((l) => l.text === '# Policy')?.isHeading).toBe(true);
    expect(lines.find((l) => l.text === 'A | B | C')?.isTableRow).toBe(true);
  });
});
