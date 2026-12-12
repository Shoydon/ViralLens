import type { CitationBinding } from '@virallens/shared';
import { describe, expect, it } from 'vitest';
import { bindingFor, verifyCitationProof, type CommittedChunk } from './citation-proof.js';
import { hashLeaf, type Hex, type LeafInput } from './hash.js';
import { createMerkleProof, merkleRootOf, type MerkleProof } from './merkle.js';

const leafOf = (ordinal: number, content: string): LeafInput => ({
  ordinal,
  pageStart: ordinal + 1,
  pageEnd: ordinal + 1,
  heading: null,
  content,
});

const CONTENTS = [
  'Rent is 1200 per month.',
  'Notice is 60 days.',
  'Liability is capped at 50000.',
  'Governing law is Irish law.',
  'Renewal is automatic unless cancelled.',
];

/** A document of five chunks, with the chunk at `index` under test. */
function fixture(index = 2, overrides: Partial<CommittedChunk> = {}) {
  const leaves = CONTENTS.map((content, i) => hashLeaf(leafOf(i, content)));
  const merkleRoot = merkleRootOf(leaves);
  const leaf = leafOf(index, CONTENTS[index] as string);

  const committed: CommittedChunk = {
    chunkId: `chunk-${index}`,
    documentId: 'doc-1',
    documentVersion: 2,
    leafIndex: index,
    leafCount: leaves.length,
    merkleRoot,
    storedChunkHash: leaves[index] as Hex,
    leaf,
    ...overrides,
  };

  return { committed, leaves, proof: createMerkleProof(leaves, index) };
}

const verify = (
  committed: CommittedChunk,
  proof: MerkleProof,
  claimed: CitationBinding = bindingFor(committed),
) => verifyCitationProof({ committed, claimed, proof });

describe('a sound proof verifies', () => {
  it('accepts the chunk it was issued for', () => {
    const { committed, proof } = fixture();
    expect(verify(committed, proof)).toEqual({ state: 'verified', reason: null });
  });

  it('accepts every position in the document', () => {
    for (let index = 0; index < CONTENTS.length; index += 1) {
      const { committed, proof } = fixture(index);
      expect(verify(committed, proof).state).toBe('verified');
    }
  });

  it('accepts a single-chunk document', () => {
    const leaf = leafOf(0, 'The only clause.');
    const leaves = [hashLeaf(leaf)];
    const committed: CommittedChunk = {
      chunkId: 'chunk-0',
      documentId: 'doc-1',
      documentVersion: 1,
      leafIndex: 0,
      leafCount: 1,
      merkleRoot: merkleRootOf(leaves),
      storedChunkHash: leaves[0] as Hex,
      leaf,
    };
    expect(verify(committed, createMerkleProof(leaves, 0)).state).toBe('verified');
  });

  it('builds a binding straight from the committed record', () => {
    const { committed } = fixture();
    expect(bindingFor(committed)).toEqual({
      chunkId: 'chunk-2',
      documentId: 'doc-1',
      documentVersion: 2,
      leafIndex: 2,
      leafCount: 5,
      merkleRoot: committed.merkleRoot,
      chunkHash: committed.storedChunkHash,
    });
  });
});

describe('tampered chunks are rejected', () => {
  it('rejects edited text', () => {
    const { committed, proof } = fixture();
    const tampered = {
      ...committed,
      leaf: { ...committed.leaf, content: 'Liability is capped at 500000.' },
    };
    const outcome = verify(tampered, proof, bindingFor(committed));

    expect(outcome.state).toBe('mismatch');
    expect(outcome.reason).toMatch(/no longer matches the text recorded/);
  });

  it('rejects a moved page range', () => {
    const { committed, proof } = fixture();
    const moved = { ...committed, leaf: { ...committed.leaf, pageStart: 99, pageEnd: 99 } };
    expect(verify(moved, proof, bindingFor(committed)).state).toBe('mismatch');
  });

  it('rejects a changed heading or ordinal', () => {
    const { committed, proof } = fixture();
    for (const leaf of [
      { ...committed.leaf, heading: 'Forged' },
      { ...committed.leaf, ordinal: 99 },
    ]) {
      expect(verify({ ...committed, leaf }, proof, bindingFor(committed)).state).toBe('mismatch');
    }
  });

  it('rejects a chunk whose stored digest was rewritten to match edited text', () => {
    // Both the text and its digest were changed, so the pair is self-consistent
    // but no longer sits under the document's committed root.
    const { committed, proof } = fixture();
    const content = 'Liability is capped at 500000.';
    const leaf = { ...committed.leaf, content };
    const rewritten: CommittedChunk = {
      ...committed,
      leaf,
      storedChunkHash: hashLeaf(leaf),
    };
    const outcome = verify(rewritten, proof, bindingFor(rewritten));

    expect(outcome.state).toBe('mismatch');
    expect(outcome.reason).toMatch(/does not reach this document/);
  });
});

describe('proofs cannot be reused across documents', () => {
  it('rejects a binding naming a different document', () => {
    const { committed, proof } = fixture();
    const outcome = verify(committed, proof, {
      ...bindingFor(committed),
      documentId: 'doc-other',
    });

    expect(outcome.state).toBe('mismatch');
    expect(outcome.reason).toMatch(/different document/);
  });

  it('rejects a proof replayed against another document’s root', () => {
    const { committed, proof } = fixture();
    const otherLeaves = ['Totally different text.', 'And more of it.', 'And a third.'].map(
      (content, i) => hashLeaf(leafOf(i, content)),
    );
    const outcome = verify(
      { ...committed, merkleRoot: merkleRootOf(otherLeaves) },
      proof,
      bindingFor(committed),
    );

    expect(outcome.state).toBe('mismatch');
    expect(outcome.reason).toMatch(/different document root/);
  });
});

describe('proofs cannot be reused across versions', () => {
  it('rejects a binding naming a different version', () => {
    const { committed, proof } = fixture();
    const outcome = verify(committed, proof, {
      ...bindingFor(committed),
      documentVersion: 1,
    });

    expect(outcome.state).toBe('mismatch');
    expect(outcome.reason).toMatch(/issued for version 1/);
  });

  it('rejects a v1 proof against v2, even when the chunk text is identical', () => {
    // v2 has the same text in the same position but one extra chunk. Only the
    // leaf count bound into the root separates the two roots.
    const v1Leaves = CONTENTS.slice(0, 4).map((content, i) => hashLeaf(leafOf(i, content)));
    const v2Leaves = CONTENTS.map((content, i) => hashLeaf(leafOf(i, content)));
    const index = 2;

    const v1Proof = createMerkleProof(v1Leaves, index);
    const committedInV2: CommittedChunk = {
      chunkId: 'chunk-2',
      documentId: 'doc-1',
      documentVersion: 2,
      leafIndex: index,
      leafCount: v2Leaves.length,
      merkleRoot: merkleRootOf(v2Leaves),
      storedChunkHash: v2Leaves[index] as Hex,
      leaf: leafOf(index, CONTENTS[index] as string),
    };

    expect(merkleRootOf(v1Leaves)).not.toBe(merkleRootOf(v2Leaves));
    const outcome = verify(committedInV2, v1Proof, bindingFor(committedInV2));
    expect(outcome.state).toBe('mismatch');
    expect(outcome.reason).toMatch(/does not match the excerpt it claims to cover/);
  });

  it('still accepts a v1 proof against v1 after v2 exists', () => {
    const v1Leaves = CONTENTS.slice(0, 4).map((content, i) => hashLeaf(leafOf(i, content)));
    const index = 2;
    const committedInV1: CommittedChunk = {
      chunkId: 'chunk-2',
      documentId: 'doc-1',
      documentVersion: 1,
      leafIndex: index,
      leafCount: v1Leaves.length,
      merkleRoot: merkleRootOf(v1Leaves),
      storedChunkHash: v1Leaves[index] as Hex,
      leaf: leafOf(index, CONTENTS[index] as string),
    };

    expect(verify(committedInV1, createMerkleProof(v1Leaves, index)).state).toBe('verified');
  });
});

describe('binding is checked before any Merkle work', () => {
  it('rejects a mismatched chunk id', () => {
    const { committed, proof } = fixture();
    const outcome = verify(committed, proof, { ...bindingFor(committed), chunkId: 'chunk-other' });
    expect(outcome.reason).toMatch(/different excerpt/);
  });

  it('rejects a mismatched leaf index or leaf count', () => {
    const { committed, proof } = fixture();
    for (const patch of [{ leafIndex: 1 }, { leafCount: 9 }]) {
      const outcome = verify(committed, proof, { ...bindingFor(committed), ...patch });
      expect(outcome.state).toBe('mismatch');
      expect(outcome.reason).toMatch(/different position/);
    }
  });

  it('rejects a mismatched excerpt digest', () => {
    const { committed, proof } = fixture();
    const outcome = verify(committed, proof, {
      ...bindingFor(committed),
      chunkHash: 'f'.repeat(64),
    });
    expect(outcome.reason).toMatch(/different excerpt text/);
  });

  it('rejects a proof path for a different position', () => {
    const { committed, leaves } = fixture(2);
    const outcome = verify(committed, createMerkleProof(leaves, 4), bindingFor(committed));
    expect(outcome.state).toBe('mismatch');
  });

  it('rejects a tampered or truncated proof path', () => {
    const { committed, proof } = fixture();
    expect(verify(committed, { ...proof, path: [] }).state).toBe('mismatch');
    expect(verify(committed, { ...proof, path: [...proof.path].reverse() }).state).toBe('mismatch');
    expect(
      verify(committed, {
        ...proof,
        path: proof.path.map((step, i) => (i === 0 ? { ...step, hash: 'a'.repeat(64) } : step)),
      }).state,
    ).toBe('mismatch');
  });

  it('returns a state rather than throwing on malformed input', () => {
    const { committed, proof } = fixture();
    expect(
      verify({ ...committed, merkleRoot: 'not-a-hash' as Hex }, proof, bindingFor(committed)).state,
    ).toBe('mismatch');
    expect(
      verify(committed, proof, { ...bindingFor(committed), merkleRoot: 'not-a-hash' }).state,
    ).toBe('mismatch');
  });
});
