import { describe, expect, it } from 'vitest';
import { hashLeaf, hashNode, hashRoot, sha256, type Hex } from './hash.js';
import {
  buildMerkleTree,
  computeRootFromProof,
  createMerkleProof,
  MerkleError,
  merkleRootOf,
  verifyMerkleProof,
  type MerkleProof,
} from './merkle.js';

/** Stand-in leaf digests, shaped like real ones but readable in failures. */
const leaf = (label: string): Hex => sha256(`leaf:${label}`);

const leaves = (count: number): Hex[] =>
  Array.from({ length: count }, (_, index) => leaf(`chunk-${index}`));

const chunk = (index: number, content: string) =>
  hashLeaf({ ordinal: index, pageStart: index + 1, pageEnd: index + 1, heading: null, content });

describe('buildMerkleTree', () => {
  it('builds a one-leaf tree whose root is distinct from the leaf itself', () => {
    const [only] = leaves(1) as [Hex];
    const tree = buildMerkleTree([only]);

    expect(tree.topNode).toBe(only);
    expect(tree.root).toBe(hashRoot(only, 1));
    expect(tree.root).not.toBe(only);
    expect(tree.leafCount).toBe(1);
    expect(tree.levels).toEqual([[only]]);
  });

  it('pairs two leaves under one node', () => {
    const [a, b] = leaves(2) as [Hex, Hex];
    const tree = buildMerkleTree([a, b]);

    expect(tree.topNode).toBe(hashNode(a, b));
    expect(tree.root).toBe(hashRoot(hashNode(a, b), 2));
  });

  it('binds the leaf count into the published root', () => {
    const tree = buildMerkleTree(leaves(4));
    expect(tree.root).toBe(hashRoot(tree.topNode, 4));
    expect(tree.root).not.toBe(hashRoot(tree.topNode, 5));
  });

  it('promotes the unpaired leaf of an odd tree instead of duplicating it', () => {
    const [a, b, c] = leaves(3) as [Hex, Hex, Hex];
    const tree = buildMerkleTree([a, b, c]);

    expect(tree.levels[1]).toEqual([hashNode(a, b), c]);
    expect(tree.topNode).toBe(hashNode(hashNode(a, b), c));
    // The duplicate-last variant would be H(H(a,b), H(c,c)).
    expect(tree.topNode).not.toBe(hashNode(hashNode(a, b), hashNode(c, c)));
  });

  it('is not malleable: [a,b,c] and [a,b,c,c] have different roots', () => {
    const [a, b, c] = leaves(3) as [Hex, Hex, Hex];
    expect(merkleRootOf([a, b, c])).not.toBe(merkleRootOf([a, b, c, c]));
  });

  it('builds the expected shape for four leaves', () => {
    const [a, b, c, d] = leaves(4) as [Hex, Hex, Hex, Hex];
    const tree = buildMerkleTree([a, b, c, d]);

    expect(tree.levels).toHaveLength(3);
    expect(tree.topNode).toBe(hashNode(hashNode(a, b), hashNode(c, d)));
  });

  it('builds the expected shape for five leaves, promoting across two levels', () => {
    const [a, b, c, d, e] = leaves(5) as [Hex, Hex, Hex, Hex, Hex];
    const tree = buildMerkleTree([a, b, c, d, e]);

    expect(tree.levels.map((level) => level.length)).toEqual([5, 3, 2, 1]);
    expect(tree.topNode).toBe(hashNode(hashNode(hashNode(a, b), hashNode(c, d)), e));
  });

  it('has log2-shaped depth for every leaf count up to 64', () => {
    for (let count = 1; count <= 64; count += 1) {
      const tree = buildMerkleTree(leaves(count));
      expect(tree.levels).toHaveLength(Math.ceil(Math.log2(count)) + 1);
      expect(tree.leafCount).toBe(count);
    }
  });

  it('refuses an empty tree', () => {
    expect(() => buildMerkleTree([])).toThrow(MerkleError);
  });

  it('refuses malformed leaf digests, naming the offending index', () => {
    expect(() => buildMerkleTree([leaf('a'), 'not-a-hash'])).toThrow(/index 1/);
    expect(() => buildMerkleTree([leaf('a').toUpperCase()])).toThrow(MerkleError);
  });
});

describe('ordering and content sensitivity', () => {
  it('gives a different root when two leaves are swapped', () => {
    const [a, b, c, d] = leaves(4) as [Hex, Hex, Hex, Hex];
    expect(merkleRootOf([a, b, c, d])).not.toBe(merkleRootOf([b, a, c, d]));
    expect(merkleRootOf([a, b, c, d])).not.toBe(merkleRootOf([a, b, d, c]));
  });

  it('gives a different root when the leaf order is reversed', () => {
    const set = leaves(7);
    expect(merkleRootOf(set)).not.toBe(merkleRootOf([...set].reverse()));
  });

  it('gives a different root when one chunk of text is modified', () => {
    const original = [chunk(0, 'Rent is 1200 per month.'), chunk(1, 'Notice is 60 days.')];
    const modified = [chunk(0, 'Rent is 1300 per month.'), chunk(1, 'Notice is 60 days.')];
    expect(merkleRootOf(original)).not.toBe(merkleRootOf(modified));
  });

  it('gives a different root when a chunk is removed', () => {
    const set = leaves(5);
    expect(merkleRootOf(set)).not.toBe(merkleRootOf(set.slice(0, 4)));
  });

  it('gives a different root when a chunk is appended', () => {
    const set = leaves(5);
    expect(merkleRootOf(set)).not.toBe(merkleRootOf([...set, leaf('extra')]));
  });

  it('gives the same root for the same leaves built twice', () => {
    expect(merkleRootOf(leaves(9))).toBe(merkleRootOf(leaves(9)));
  });
});

describe('createMerkleProof and verifyMerkleProof', () => {
  it('verifies every leaf of every tree size from 1 to 33', () => {
    for (let count = 1; count <= 33; count += 1) {
      const set = leaves(count);
      const root = merkleRootOf(set);

      for (let index = 0; index < count; index += 1) {
        const proof = createMerkleProof(set, index);
        expect(
          verifyMerkleProof({ leafHash: set[index] as Hex, proof, expectedRoot: root }),
        ).toBe(true);
      }
    }
  });

  it('produces an empty path for a single-leaf tree', () => {
    const set = leaves(1);
    const proof = createMerkleProof(set, 0);

    expect(proof.path).toEqual([]);
    expect(computeRootFromProof(set[0] as Hex, proof)).toBe(merkleRootOf(set));
  });

  it('omits a step at levels where the node is promoted', () => {
    // Five leaves: index 4 is promoted twice, so one sibling is enough.
    const proof = createMerkleProof(leaves(5), 4);
    expect(proof.path).toHaveLength(1);
    expect(proof.path[0]?.position).toBe('left');
  });

  it('records which side each sibling sits on', () => {
    const set = leaves(4);
    expect(createMerkleProof(set, 0).path.map((step) => step.position)).toEqual([
      'right',
      'right',
    ]);
    expect(createMerkleProof(set, 3).path.map((step) => step.position)).toEqual(['left', 'left']);
  });

  it('keeps proofs small: at most ceil(log2(n)) steps', () => {
    for (const count of [8, 16, 100, 1000]) {
      const proof = createMerkleProof(leaves(count), count - 1);
      expect(proof.path.length).toBeLessThanOrEqual(Math.ceil(Math.log2(count)));
    }
  });

  it('refuses to prove a leaf index outside the tree', () => {
    expect(() => createMerkleProof(leaves(4), 4)).toThrow(/outside this tree/);
    expect(() => createMerkleProof(leaves(4), -1)).toThrow(MerkleError);
    expect(() => createMerkleProof(leaves(4), 1.5)).toThrow(MerkleError);
  });
});

describe('invalid proofs are rejected', () => {
  const set = leaves(8);
  const root = merkleRootOf(set);
  const index = 3;
  const leafHash = set[index] as Hex;
  const valid = createMerkleProof(set, index);

  const fails = (proof: MerkleProof, hash: Hex = leafHash, expectedRoot: Hex = root): void => {
    expect(verifyMerkleProof({ leafHash: hash, proof, expectedRoot })).toBe(false);
  };

  it('rejects a proof for a different leaf', () => {
    fails(valid, set[4] as Hex);
  });

  it('rejects a proof whose leaf content was modified', () => {
    const original = chunk(0, 'Liability is capped at 50000.');
    const tampered = chunk(0, 'Liability is capped at 500000.');
    const withTampered = [original, ...leaves(3)];
    const proof = createMerkleProof(withTampered, 0);

    expect(
      verifyMerkleProof({ leafHash: original, proof, expectedRoot: merkleRootOf(withTampered) }),
    ).toBe(true);
    expect(
      verifyMerkleProof({ leafHash: tampered, proof, expectedRoot: merkleRootOf(withTampered) }),
    ).toBe(false);
  });

  it('rejects a tampered sibling', () => {
    const path = valid.path.map((step, i) => (i === 0 ? { ...step, hash: leaf('forged') } : step));
    fails({ ...valid, path });
  });

  it('rejects a reordered path', () => {
    fails({ ...valid, path: [...valid.path].reverse() });
  });

  it('rejects a flipped sibling position', () => {
    const path = valid.path.map((step, i) =>
      i === 0 ? { ...step, position: step.position === 'left' ? 'right' : 'left' } : step,
    );
    fails({ ...valid, path } as MerkleProof);
  });

  it('rejects a truncated path', () => {
    fails({ ...valid, path: valid.path.slice(0, -1) });
    fails({ ...valid, path: [] });
  });

  it('rejects an extended path', () => {
    fails({ ...valid, path: [...valid.path, { hash: leaf('extra'), position: 'right' }] });
  });

  it('rejects a proof replayed against a different root', () => {
    fails(valid, leafHash, merkleRootOf(leaves(9)));
  });

  it('rejects a proof whose claimed index does not match its path', () => {
    fails({ ...valid, leafIndex: 2 });
    fails({ ...valid, leafIndex: 4 });
  });

  it('rejects a proof whose claimed leaf count does not match its path', () => {
    fails({ ...valid, leafCount: 9 });
    fails({ ...valid, leafCount: 4 });
  });

  it('rejects structurally impossible proofs', () => {
    fails({ ...valid, leafIndex: -1 });
    fails({ ...valid, leafIndex: 99, leafCount: 8 });
    fails({ ...valid, leafCount: 0 });
    fails({ ...valid, leafIndex: 1.5 });
  });

  it('rejects malformed digests rather than throwing at the caller', () => {
    fails(valid, 'not-a-hash' as Hex);
    fails({ ...valid, path: [{ hash: 'nope' as Hex, position: 'right' }] });
    expect(verifyMerkleProof({ leafHash, proof: valid, expectedRoot: 'nope' as Hex })).toBe(false);
  });

  it('cannot pass a subtree off as a leaf, because the leaf count is bound in', () => {
    // Without the count bound into the root these two would collide: the top
    // node of [L0, L1, L2] is exactly H(H(L0,L1), L2).
    const subtree = hashNode(set[0] as Hex, set[1] as Hex);
    const threeLeaf = [set[0] as Hex, set[1] as Hex, set[2] as Hex];
    const substituted = [subtree, set[2] as Hex];

    expect(buildMerkleTree(threeLeaf).topNode).toBe(buildMerkleTree(substituted).topNode);
    expect(merkleRootOf(threeLeaf)).not.toBe(merkleRootOf(substituted));
  });

  it('cannot forge a leaf that collides with an internal node', () => {
    // The second line of defence: leaves and nodes live in different domains,
    // so no chunk content can ever hash to an internal node's digest.
    const node = hashNode(set[0] as Hex, set[1] as Hex);
    for (const content of ['', 'a', 'Rent is 1200 per month.', node]) {
      expect(chunk(0, content)).not.toBe(node);
    }
  });
});

describe('computeRootFromProof', () => {
  it('reports why a malformed proof cannot be replayed', () => {
    const set = leaves(4);
    const proof = createMerkleProof(set, 0);
    const leafHash = set[0] as Hex;

    expect(() => computeRootFromProof(leafHash, { ...proof, path: proof.path.slice(0, 1) })).toThrow(
      /missing steps/,
    );
    expect(() =>
      computeRootFromProof(leafHash, {
        ...proof,
        path: [...proof.path, { hash: leaf('x'), position: 'right' }],
      }),
    ).toThrow(/more steps/);
    expect(() =>
      computeRootFromProof(leafHash, {
        ...proof,
        path: [{ ...(proof.path[0] as { hash: Hex; position: 'left' | 'right' }), position: 'left' }],
      }),
    ).toThrow(/must be on the right/);
    expect(() => computeRootFromProof(leafHash, { ...proof, leafCount: 0 })).toThrow(
      /invalid leaf count/,
    );
  });

  it('round-trips against the tree it came from for a large document', () => {
    const set = leaves(1000);
    const root = merkleRootOf(set);

    for (const index of [0, 1, 499, 500, 998, 999]) {
      const proof = createMerkleProof(set, index);
      expect(computeRootFromProof(set[index] as Hex, proof)).toBe(root);
    }
  });
});
