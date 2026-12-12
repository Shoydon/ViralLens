import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assertHash,
  auditEntryHash,
  auditPayloadHash,
  canonicalize,
  Domain,
  documentCommitment,
  EMPTY_PAYLOAD_HASH,
  GENESIS_HASH,
  HashError,
  hashLeaf,
  hashNode,
  hashRoot,
  hashWithDomain,
  hashesEqual,
  isHash,
  keyIdFor,
  queryCommitment,
  sha256,
  versionTag,
} from './hash.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

describe('sha256 known-answer vectors', () => {
  it('matches the published NIST digests', () => {
    expect(sha256('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('hashes bytes and their utf-8 string equivalent identically', () => {
    expect(sha256(Buffer.from('abc', 'utf8'))).toBe(sha256('abc'));
  });
});

describe('hashWithDomain', () => {
  it('matches a hand-built tag ‖ length ‖ value encoding', () => {
    // Independent construction of the documented scheme, byte for byte.
    const expected = crypto
      .createHash('sha256')
      .update(Buffer.from([Domain.Query]))
      .update(Buffer.concat([lengthHeader(5), Buffer.from('hello', 'utf8')]))
      .digest('hex');

    expect(hashWithDomain(Domain.Query, 'hello')).toBe(expected);
  });

  it('separates domains: the same bytes under two tags differ', () => {
    expect(hashWithDomain(Domain.Leaf, 'x')).not.toBe(hashWithDomain(Domain.Node, 'x'));
    expect(hashWithDomain(Domain.AuditEntry, 'x')).not.toBe(
      hashWithDomain(Domain.AuditPayload, 'x'),
    );
  });

  it('resists concatenation ambiguity through length prefixes', () => {
    expect(hashWithDomain(Domain.Document, 'ab', 'c')).not.toBe(
      hashWithDomain(Domain.Document, 'a', 'bc'),
    );
    expect(hashWithDomain(Domain.Document, 'a', '')).not.toBe(
      hashWithDomain(Domain.Document, '', 'a'),
    );
    expect(hashWithDomain(Domain.Document, 'a')).not.toBe(
      hashWithDomain(Domain.Document, 'a', ''),
    );
  });

  it('is stable across calls', () => {
    expect(hashWithDomain(Domain.Leaf, 'repeatable')).toBe(
      hashWithDomain(Domain.Leaf, 'repeatable'),
    );
  });

  it('pins the scheme against accidental change', () => {
    // Regression vector: if this changes, every stored commitment is invalidated.
    expect(hashWithDomain(Domain.Leaf, 'virallens')).toBe(
      'a538bcb5054db074ee4996e078b47ddf8eeadc6626ccc11028284fa0f0f1c402',
    );
  });
});

describe('canonicalize', () => {
  it('ignores the order keys were written in', () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalize({ a: 2, b: 1 })).toBe(canonicalize({ b: 1, a: 2 }));
  });

  it('sorts nested keys too', () => {
    expect(canonicalize({ outer: { z: 1, a: { y: 2, b: 3 } } })).toBe(
      '{"outer":{"a":{"b":3,"y":2},"z":1}}',
    );
  });

  it('preserves array order, because order is meaningful', () => {
    expect(canonicalize([1, 2])).toBe('[1,2]');
    expect(canonicalize([1, 2])).not.toBe(canonicalize([2, 1]));
  });

  it('encodes primitives without ambiguity', () => {
    expect(canonicalize(null)).toBe('null');
    expect(canonicalize(true)).toBe('true');
    expect(canonicalize(0)).toBe('0');
    expect(canonicalize(-0)).toBe('0');
    expect(canonicalize(1.5)).toBe('1.5');
    expect(canonicalize('x')).toBe('"x"');
  });

  it('does not confuse a number with its string form', () => {
    expect(canonicalize({ v: 1 })).not.toBe(canonicalize({ v: '1' }));
  });

  it('normalises equivalent unicode encodings to one digest', () => {
    const composed = 'café'; // é as one code point
    const decomposed = 'café'; // e + combining acute
    expect(composed).not.toBe(decomposed);
    expect(canonicalize(composed)).toBe(canonicalize(decomposed));
  });

  it('rejects values whose encoding would be ambiguous', () => {
    expect(() => canonicalize(undefined)).toThrow(HashError);
    expect(() => canonicalize({ a: undefined })).toThrow(/undefined/);
    expect(() => canonicalize(Number.NaN)).toThrow(/non-finite/);
    expect(() => canonicalize(Number.POSITIVE_INFINITY)).toThrow(/non-finite/);
    expect(() => canonicalize(10n)).toThrow(/bigint/);
    expect(() => canonicalize(new Date(0))).toThrow(/plain object/);
    expect(() => canonicalize(new Map())).toThrow(/plain object/);
    expect(() => canonicalize(() => 1)).toThrow(/function/);
  });

  it('distinguishes an absent property from a null one', () => {
    expect(canonicalize({ a: 1 })).not.toBe(canonicalize({ a: 1, b: null }));
  });
});

describe('hashLeaf', () => {
  const leaf = {
    ordinal: 3,
    pageStart: 7,
    pageEnd: 8,
    heading: 'Payment terms',
    content: 'Rent is payable on the first day of each month.',
  };

  it('is stable for the same chunk', () => {
    expect(hashLeaf(leaf)).toBe(hashLeaf({ ...leaf }));
  });

  it('changes when the text changes by one character', () => {
    expect(hashLeaf({ ...leaf, content: `${leaf.content} ` })).not.toBe(hashLeaf(leaf));
  });

  it('changes when the page range changes, so citations cannot be moved', () => {
    expect(hashLeaf({ ...leaf, pageStart: 9 })).not.toBe(hashLeaf(leaf));
    expect(hashLeaf({ ...leaf, pageEnd: 9 })).not.toBe(hashLeaf(leaf));
  });

  it('changes when the heading or position changes', () => {
    expect(hashLeaf({ ...leaf, heading: null })).not.toBe(hashLeaf(leaf));
    expect(hashLeaf({ ...leaf, ordinal: 4 })).not.toBe(hashLeaf(leaf));
  });

  it('is never equal to an internal node digest for the same input', () => {
    // The property that makes promotion safe: a leaf cannot stand in for a subtree.
    expect(hashLeaf(leaf)).not.toBe(hashNode(A, B));
    expect(hashWithDomain(Domain.Leaf, 'x')).not.toBe(hashWithDomain(Domain.Node, 'x'));
  });

  it('pins the leaf scheme against accidental change', () => {
    expect(hashLeaf(leaf)).toBe('94de03373ad9c769844e00407d22278a9d1ba19dec92f53ed945650306e93fbd');
  });
});

describe('hashNode', () => {
  it('is order-sensitive', () => {
    expect(hashNode(A, B)).not.toBe(hashNode(B, A));
  });

  it('hashes digests as bytes, not as hex text', () => {
    expect(hashNode(A, B)).not.toBe(hashWithDomain(Domain.Node, A, B));
  });

  it('rejects anything that is not a digest', () => {
    expect(() => hashNode('nope', B)).toThrow(HashError);
    expect(() => hashNode(A.toUpperCase(), B)).toThrow(HashError);
    expect(() => hashNode(A.slice(0, 63), B)).toThrow(HashError);
  });
});

describe('hashRoot', () => {
  it('binds the leaf count, so same-shape trees of different sizes differ', () => {
    expect(hashRoot(A, 3)).not.toBe(hashRoot(A, 2));
    expect(hashRoot(A, 1)).not.toBe(A);
  });

  it('is stable and depends on the node it finalises', () => {
    expect(hashRoot(A, 4)).toBe(hashRoot(A, 4));
    expect(hashRoot(A, 4)).not.toBe(hashRoot(B, 4));
  });

  it('refuses counts a tree cannot have', () => {
    expect(() => hashRoot(A, 0)).toThrow(/at least one leaf/);
    expect(() => hashRoot(A, -1)).toThrow(HashError);
    expect(() => hashRoot(A, 1.5)).toThrow(HashError);
  });
});

describe('versionTag', () => {
  const config = { targetChars: 3200, overlapChars: 480 };

  it('reads as a human-legible name plus a configuration digest', () => {
    expect(versionTag('chunker', '1', config)).toMatch(/^chunker@1\+[0-9a-f]{12}$/);
  });

  it('changes when any configuration value changes', () => {
    expect(versionTag('chunker', '1', { ...config, targetChars: 3000 })).not.toBe(
      versionTag('chunker', '1', config),
    );
  });

  it('ignores the order configuration keys were declared in', () => {
    expect(versionTag('chunker', '1', { overlapChars: 480, targetChars: 3200 })).toBe(
      versionTag('chunker', '1', config),
    );
  });

  it('changes when the version is bumped with identical configuration', () => {
    expect(versionTag('chunker', '2', config)).not.toBe(versionTag('chunker', '1', config));
  });
});

describe('documentCommitment', () => {
  const input = {
    fileSha256: sha256('file bytes'),
    textSha256: sha256('extracted text'),
    merkleRoot: A,
    leafCount: 12,
    extractorVersion: 'pdf@1+aaaaaaaaaaaa',
    chunkerVersion: 'chunker@1+bbbbbbbbbbbb',
  };

  it('is stable for identical inputs', () => {
    expect(documentCommitment(input)).toBe(documentCommitment({ ...input }));
  });

  it('changes when any bound value changes', () => {
    for (const patch of [
      { fileSha256: sha256('other bytes') },
      { textSha256: sha256('other text') },
      { merkleRoot: B },
      { leafCount: 13 },
      { extractorVersion: 'pdf@2+aaaaaaaaaaaa' },
      { chunkerVersion: 'chunker@2+bbbbbbbbbbbb' },
    ]) {
      expect(documentCommitment({ ...input, ...patch })).not.toBe(documentCommitment(input));
    }
  });

  it('cannot be built from a malformed digest', () => {
    expect(() => documentCommitment({ ...input, merkleRoot: 'short' })).toThrow(HashError);
  });
});

describe('audit entry hashing', () => {
  const entry = {
    seq: 1,
    userId: 'user-1',
    eventType: 'document.uploaded',
    subjectId: 'doc-1',
    payloadHash: auditPayloadHash({ filename: 'lease.pdf' }),
    prevHash: GENESIS_HASH,
    keyId: 'f'.repeat(16),
    createdAt: '2026-12-10T12:00:00.000Z',
  };

  it('is stable for the same entry', () => {
    expect(auditEntryHash(entry)).toBe(auditEntryHash({ ...entry }));
  });

  it('changes when any field is edited', () => {
    for (const patch of [
      { seq: 2 },
      { userId: 'user-2' },
      { eventType: 'document.deleted' },
      { subjectId: 'doc-2' },
      { subjectId: null },
      { payloadHash: auditPayloadHash({ filename: 'other.pdf' }) },
      { prevHash: A },
      { keyId: 'e'.repeat(16) },
      { createdAt: '2026-12-10T12:00:01.000Z' },
    ]) {
      expect(auditEntryHash({ ...entry, ...patch })).not.toBe(auditEntryHash(entry));
    }
  });

  it('breaks every later entry when an earlier one is altered', () => {
    const second = { ...entry, seq: 2, prevHash: auditEntryHash(entry) };
    const tamperedFirst = auditEntryHash({ ...entry, eventType: 'document.viewed' });
    expect(auditEntryHash({ ...second, prevHash: tamperedFirst })).not.toBe(
      auditEntryHash(second),
    );
  });

  it('keeps the payload digest independent of key order', () => {
    expect(auditPayloadHash({ a: 1, b: 2 })).toBe(auditPayloadHash({ b: 2, a: 1 }));
  });

  it('exposes the redacted-payload digest, so deletion can keep the chain intact', () => {
    // After redaction the payload column is null; the chain re-hashes against
    // the stored payload_hash, which is unchanged by redaction.
    expect(EMPTY_PAYLOAD_HASH).toBe(auditPayloadHash({}));
    expect(EMPTY_PAYLOAD_HASH).not.toBe(auditPayloadHash({ filename: 'lease.pdf' }));
  });
});

describe('queryCommitment', () => {
  it('records a question without revealing it', () => {
    const commitment = queryCommitment('What is the termination notice period?');
    expect(commitment).toHaveLength(64);
    expect(commitment).not.toContain('termination');
  });

  it('ignores surrounding whitespace only', () => {
    expect(queryCommitment('  same question  ')).toBe(queryCommitment('same question'));
    expect(queryCommitment('Same question')).not.toBe(queryCommitment('same question'));
  });
});

describe('keyIdFor', () => {
  it('derives a short, stable identifier from the public key', () => {
    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const raw = publicKey.export({ type: 'spki', format: 'der' });

    expect(keyIdFor(raw)).toHaveLength(16);
    expect(keyIdFor(raw)).toBe(keyIdFor(raw));
  });

  it('gives different keys different identifiers', () => {
    const first = crypto.generateKeyPairSync('ed25519').publicKey.export({
      type: 'spki',
      format: 'der',
    });
    const second = crypto.generateKeyPairSync('ed25519').publicKey.export({
      type: 'spki',
      format: 'der',
    });
    expect(keyIdFor(first)).not.toBe(keyIdFor(second));
  });
});

describe('digest helpers', () => {
  it('recognises well-formed digests only', () => {
    expect(isHash(A)).toBe(true);
    expect(isHash(A.toUpperCase())).toBe(false);
    expect(isHash(A.slice(0, 63))).toBe(false);
    expect(isHash(`${A}0`)).toBe(false);
    expect(isHash('z'.repeat(64))).toBe(false);
    expect(isHash(null)).toBe(false);
    expect(isHash(123)).toBe(false);
  });

  it('assertHash names what it was given', () => {
    expect(assertHash(A)).toBe(A);
    expect(() => assertHash('bad', 'leaf hash')).toThrow(/leaf hash/);
  });

  it('compares digests without leaking on length or type', () => {
    expect(hashesEqual(A, A)).toBe(true);
    expect(hashesEqual(A, B)).toBe(false);
    expect(hashesEqual(A, 'short')).toBe(false);
    expect(hashesEqual(undefined, A)).toBe(false);
    expect(hashesEqual(null, null)).toBe(false);
  });

  it('starts chains from an all-zero predecessor', () => {
    expect(GENESIS_HASH).toBe('0'.repeat(64));
    expect(isHash(GENESIS_HASH)).toBe(true);
  });
});

function lengthHeader(length: number): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(length, 0);
  return header;
}
