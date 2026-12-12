import { describe, expect, it } from 'vitest';
import {
  computeDocumentIntegrity,
  IntegrityError,
  recomputeIntegrity,
  verifyChunkHash,
  type IntegrityChunk,
} from './document-integrity.js';
import { documentCommitment, hashLeaf, sha256 } from './hash.js';
import { merkleRootOf } from './merkle.js';

const chunk = (ordinal: number, content: string): IntegrityChunk => ({
  ordinal,
  pageStart: ordinal + 1,
  pageEnd: ordinal + 1,
  heading: null,
  content,
});

const input = (chunks: IntegrityChunk[], text = 'extracted text') => ({
  fileSha256: sha256('file bytes'),
  extractedText: text,
  chunks,
  extractorVersion: 'pdf-layout@1+aaaaaaaaaaaa',
  chunkerVersion: 'structure-chunker@1+bbbbbbbbbbbb',
});

describe('computeDocumentIntegrity', () => {
  const chunks = [chunk(0, 'Rent is 1200 per month.'), chunk(1, 'Notice is 60 days.')];

  it('produces one leaf per chunk, in chunk order', () => {
    const integrity = computeDocumentIntegrity(input(chunks));

    expect(integrity.leafHashes).toHaveLength(2);
    expect(integrity.leafHashes[0]).toBe(hashLeaf(chunks[0] as IntegrityChunk));
    expect(integrity.leafHashes[1]).toBe(hashLeaf(chunks[1] as IntegrityChunk));
    expect(integrity.leafCount).toBe(2);
  });

  it('roots the tree over exactly those leaves', () => {
    const integrity = computeDocumentIntegrity(input(chunks));
    expect(integrity.merkleRoot).toBe(merkleRootOf(integrity.leafHashes));
  });

  it('commits to the file bytes, the text, the root and both versions', () => {
    const integrity = computeDocumentIntegrity(input(chunks));

    expect(integrity.textSha256).toBe(sha256('extracted text'));
    expect(integrity.commitment).toBe(
      documentCommitment({
        fileSha256: sha256('file bytes'),
        textSha256: sha256('extracted text'),
        merkleRoot: integrity.merkleRoot,
        leafCount: 2,
        extractorVersion: 'pdf-layout@1+aaaaaaaaaaaa',
        chunkerVersion: 'structure-chunker@1+bbbbbbbbbbbb',
      }),
    );
  });

  it('is deterministic for identical input', () => {
    expect(computeDocumentIntegrity(input(chunks))).toEqual(computeDocumentIntegrity(input(chunks)));
  });

  it('changes the commitment when any bound input changes', () => {
    const base = computeDocumentIntegrity(input(chunks));

    const variants = [
      computeDocumentIntegrity({ ...input(chunks), fileSha256: sha256('other bytes') }),
      computeDocumentIntegrity(input(chunks, 'different extraction')),
      computeDocumentIntegrity(input([chunk(0, 'Rent is 1300 per month.'), chunks[1] as IntegrityChunk])),
      computeDocumentIntegrity({ ...input(chunks), extractorVersion: 'pdf-layout@2+aaaaaaaaaaaa' }),
      computeDocumentIntegrity({ ...input(chunks), chunkerVersion: 'structure-chunker@2+b' }),
    ];

    for (const variant of variants) {
      expect(variant.commitment).not.toBe(base.commitment);
    }
  });

  it('changes the root when chunk order changes, even with the same text', () => {
    const reordered = [chunk(1, 'Notice is 60 days.'), chunk(0, 'Rent is 1200 per month.')];
    expect(computeDocumentIntegrity(input(reordered)).merkleRoot).not.toBe(
      computeDocumentIntegrity(input(chunks)).merkleRoot,
    );
  });

  it('refuses a document with no chunks', () => {
    expect(() => computeDocumentIntegrity(input([]))).toThrow(IntegrityError);
  });

  it('refuses a malformed file digest', () => {
    expect(() => computeDocumentIntegrity({ ...input(chunks), fileSha256: 'nope' })).toThrow(
      /file digest/,
    );
  });

  it('handles unusual chunk counts', () => {
    for (const count of [1, 2, 3, 7, 8, 9, 64, 65]) {
      const many = Array.from({ length: count }, (_, i) => chunk(i, `Clause ${i}.`));
      const integrity = computeDocumentIntegrity(input(many));

      expect(integrity.leafCount).toBe(count);
      expect(integrity.leafHashes).toHaveLength(count);
      expect(integrity.merkleRoot).toHaveLength(64);
      expect(integrity.merkleRoot).toBe(merkleRootOf(integrity.leafHashes));
    }
  });

  it('gives a single-chunk document a root distinct from its only leaf', () => {
    const integrity = computeDocumentIntegrity(input([chunk(0, 'Only clause.')]));
    expect(integrity.merkleRoot).not.toBe(integrity.leafHashes[0]);
  });
});

describe('verifyChunkHash', () => {
  const one = chunk(3, 'Liability is capped at 50000.');
  const hash = hashLeaf(one);

  it('accepts the chunk it was computed from', () => {
    expect(verifyChunkHash(one, hash)).toBe(true);
  });

  it('rejects edited text', () => {
    expect(verifyChunkHash({ ...one, content: 'Liability is capped at 500000.' }, hash)).toBe(false);
  });

  it('rejects a moved page range', () => {
    expect(verifyChunkHash({ ...one, pageStart: 9 }, hash)).toBe(false);
    expect(verifyChunkHash({ ...one, pageEnd: 9 }, hash)).toBe(false);
  });

  it('rejects a changed heading or position', () => {
    expect(verifyChunkHash({ ...one, heading: 'Forged' }, hash)).toBe(false);
    expect(verifyChunkHash({ ...one, ordinal: 4 }, hash)).toBe(false);
  });

  it('rejects a missing or malformed stored digest', () => {
    expect(verifyChunkHash(one, null)).toBe(false);
    expect(verifyChunkHash(one, undefined)).toBe(false);
    expect(verifyChunkHash(one, 'not-a-hash')).toBe(false);
  });
});

describe('recomputeIntegrity', () => {
  const chunks = [chunk(0, 'First.'), chunk(1, 'Second.'), chunk(2, 'Third.')];
  const integrity = computeDocumentIntegrity(input(chunks));

  const stored = {
    leafHashes: integrity.leafHashes,
    fileSha256: sha256('file bytes'),
    textSha256: integrity.textSha256,
    extractorVersion: integrity.extractorVersion,
    chunkerVersion: integrity.chunkerVersion,
    storedMerkleRoot: integrity.merkleRoot,
    storedCommitment: integrity.commitment,
  };

  it('confirms an untouched document', () => {
    const result = recomputeIntegrity(stored);
    expect(result.rootMatches).toBe(true);
    expect(result.commitmentMatches).toBe(true);
  });

  it('reports a root mismatch when a leaf was altered', () => {
    const result = recomputeIntegrity({
      ...stored,
      leafHashes: [hashLeaf(chunk(0, 'Tampered.')), ...integrity.leafHashes.slice(1)],
    });
    expect(result.rootMatches).toBe(false);
    expect(result.commitmentMatches).toBe(false);
  });

  it('reports a commitment mismatch when only the processing version differs', () => {
    const result = recomputeIntegrity({ ...stored, chunkerVersion: 'structure-chunker@2+zzz' });
    expect(result.rootMatches).toBe(true);
    expect(result.commitmentMatches).toBe(false);
  });

  it('reports a commitment mismatch when the file digest differs', () => {
    const result = recomputeIntegrity({ ...stored, fileSha256: sha256('swapped bytes') });
    expect(result.rootMatches).toBe(true);
    expect(result.commitmentMatches).toBe(false);
  });
});
