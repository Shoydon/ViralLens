import { describe, expect, it } from 'vitest';
import { fuse, toFtsQuery } from './search.js';

const row = (id: string) => ({
  chunk_id: id,
  document_id: 'doc',
  filename: 'f.pdf',
  version: 1,
  family_name: 'f',
  page_start: 1,
  page_end: 1,
  heading: null,
  content: 'c',
});

describe('toFtsQuery', () => {
  it('keeps meaningful terms and drops stop words', () => {
    expect(toFtsQuery('What is the termination notice period?')).toBe(
      '"termination" OR "notice" OR "period"',
    );
  });

  it('preserves clause references that embeddings tend to miss', () => {
    expect(toFtsQuery('section 4.2 indemnity')).toBe('"section" OR "4.2" OR "indemnity"');
  });

  it('strips characters FTS5 would read as operators', () => {
    expect(toFtsQuery('cost "overrun" AND (risk)')).not.toMatch(/[()]/);
  });

  it('returns empty for a query with nothing searchable', () => {
    expect(toFtsQuery('is it ok?')).toBe('');
  });
});

describe('fuse', () => {
  it('ranks a chunk found by both methods above one found by either alone', () => {
    const fused = fuse([row('a'), row('b')], [row('c'), row('a')]);
    expect(fused[0]?.chunkId).toBe('a');
    expect(fused[0]?.vectorRank).toBe(1);
    expect(fused[0]?.keywordRank).toBe(2);
  });

  it('includes keyword-only hits that vector search missed entirely', () => {
    const fused = fuse([row('a')], [row('exact-term-match')]);
    expect(fused.map((r) => r.chunkId)).toContain('exact-term-match');
  });

  it('deduplicates the same chunk appearing in both lists', () => {
    expect(fuse([row('a')], [row('a')])).toHaveLength(1);
  });
});
