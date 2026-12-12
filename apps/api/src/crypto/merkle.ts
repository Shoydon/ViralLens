import { assertHash, hashNode, hashRoot, hashesEqual, type Hex } from './hash.js';

/**
 * Merkle tree over chunk leaf hashes.
 *
 * Pure functions only: no database, no filesystem, no knowledge of documents.
 * Callers hash their own leaves with `hashLeaf` and pass the digests in.
 *
 * **Odd nodes are promoted, not duplicated.** The common "duplicate the last
 * node" shortcut is malleable: for leaves `[a, b, c]` it computes
 * `H(H(a,b), H(c,c))`, which is also what `[a, b, c, c]` computes — two
 * different documents, one root. Promotion carries the unpaired node up
 * unchanged, with no such collision.
 *
 * **The published root is the top node finalised with the leaf count**
 * (`hashRoot`). Promotion alone still allows a structural collision between
 * trees of different sizes — the top node of `[a, b, c]` equals that of a
 * two-leaf tree whose first leaf is the digest `H(a,b)`. Domain separation
 * makes that unreachable for leaves built by `hashLeaf`, but relying on it
 * would make correctness a precondition on every caller. Binding the count
 * removes that dependency, and makes a single-leaf root distinct from the leaf
 * itself. The tests cover both properties.
 */

export class MerkleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MerkleError';
  }
}

export interface ProofStep {
  hash: Hex;
  /** Which side the sibling sits on when recomputing the parent. */
  position: 'left' | 'right';
}

export interface MerkleProof {
  leafIndex: number;
  leafCount: number;
  /** Siblings from the leaf's level upward. Empty for a single-leaf tree. */
  path: ProofStep[];
}

export interface MerkleTree {
  /** The root to publish and store: the top node bound to the leaf count. */
  root: Hex;
  /** The unfinalised top node. Exposed for tests and debugging only. */
  topNode: Hex;
  leafCount: number;
  /** Level 0 is the leaves; the last level holds only the top node. */
  levels: Hex[][];
}

function validateLeaves(leafHashes: readonly Hex[]): Hex[] {
  if (!Array.isArray(leafHashes) || leafHashes.length === 0) {
    throw new MerkleError('A Merkle tree needs at least one leaf');
  }
  return leafHashes.map((leaf, index) => {
    try {
      return assertHash(leaf, `leaf hash at index ${index}`);
    } catch (cause) {
      throw new MerkleError(cause instanceof Error ? cause.message : 'Invalid leaf hash');
    }
  });
}

/** Builds every level, bottom-up. Retained so proofs cost no extra hashing. */
export function buildMerkleTree(leafHashes: readonly Hex[]): MerkleTree {
  const leaves = validateLeaves(leafHashes);
  const levels: Hex[][] = [leaves];

  let current = leaves;
  while (current.length > 1) {
    const next: Hex[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i] as Hex;
      const right = current[i + 1];
      // Unpaired node: promote it unchanged rather than pairing it with itself.
      next.push(right === undefined ? left : hashNode(left, right));
    }
    levels.push(next);
    current = next;
  }

  const topNode = current[0] as Hex;
  return {
    root: hashRoot(topNode, leaves.length),
    topNode,
    leafCount: leaves.length,
    levels,
  };
}

export const merkleRootOf = (leafHashes: readonly Hex[]): Hex =>
  buildMerkleTree(leafHashes).root;

/**
 * Siblings needed to walk one leaf up to the root. A promoted node has no
 * sibling at that level, so nothing is recorded for it — the recomputation in
 * `computeRootFromProof` promotes it in exactly the same way.
 */
export function createMerkleProof(leafHashes: readonly Hex[], leafIndex: number): MerkleProof {
  const tree = buildMerkleTree(leafHashes);

  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= tree.leafCount) {
    throw new MerkleError(
      `Leaf index ${leafIndex} is outside this tree of ${tree.leafCount} leaves`,
    );
  }

  const path: ProofStep[] = [];
  let index = leafIndex;

  for (let level = 0; level < tree.levels.length - 1; level += 1) {
    const nodes = tree.levels[level] as Hex[];
    const isRightChild = index % 2 === 1;
    const siblingIndex = isRightChild ? index - 1 : index + 1;
    const sibling = nodes[siblingIndex];

    if (sibling !== undefined) {
      path.push({ hash: sibling, position: isRightChild ? 'left' : 'right' });
    }
    index = Math.floor(index / 2);
  }

  return { leafIndex, leafCount: tree.leafCount, path };
}

/**
 * Replays a proof to the root it implies, finalised with the proof's own leaf
 * count. Because the count is mixed into the result, a proof that claims the
 * wrong tree size cannot reach the real root even when its path is otherwise
 * well formed.
 */
export function computeRootFromProof(leafHash: Hex, proof: MerkleProof): Hex {
  let current = assertHash(leafHash, 'leaf hash');

  if (!Number.isInteger(proof.leafIndex) || proof.leafIndex < 0) {
    throw new MerkleError('Proof has an invalid leaf index');
  }
  if (!Number.isInteger(proof.leafCount) || proof.leafCount < 1) {
    throw new MerkleError('Proof has an invalid leaf count');
  }
  if (proof.leafIndex >= proof.leafCount) {
    throw new MerkleError('Proof leaf index is outside its own leaf count');
  }

  let index = proof.leafIndex;
  let width = proof.leafCount;

  for (let stepIndex = 0; stepIndex < proof.path.length; stepIndex += 1) {
    const step = proof.path[stepIndex] as ProofStep;
    const sibling = assertHash(step.hash, 'sibling hash');

    // Walk the same level widths the tree had, so a path with too many or too
    // few steps cannot be replayed into a valid root.
    while (width > 1 && index % 2 === 0 && index + 1 >= width) {
      index = Math.floor(index / 2);
      width = Math.ceil(width / 2);
    }
    if (width <= 1) throw new MerkleError('Proof has more steps than the tree has levels');

    const expectedPosition = index % 2 === 1 ? 'left' : 'right';
    if (step.position !== expectedPosition) {
      throw new MerkleError(
        `Proof step ${stepIndex} claims the sibling is on the ${step.position}, but it must be on the ${expectedPosition}`,
      );
    }

    current = step.position === 'left' ? hashNode(sibling, current) : hashNode(current, sibling);
    index = Math.floor(index / 2);
    width = Math.ceil(width / 2);
  }

  // Any remaining levels are promotions of this node.
  while (width > 1) {
    if (index % 2 === 1 || index + 1 < width) {
      throw new MerkleError('Proof is missing steps needed to reach the root');
    }
    index = Math.floor(index / 2);
    width = Math.ceil(width / 2);
  }

  return hashRoot(current, proof.leafCount);
}

export interface VerifyInput {
  leafHash: Hex;
  proof: MerkleProof;
  expectedRoot: Hex;
}

/**
 * True only when this exact leaf, at this exact index, is part of the tree
 * committed to by `expectedRoot`. Malformed input is a failed verification,
 * never an exception: callers are verification endpoints, and a thrown error
 * there reads as a server fault rather than as "this does not check out".
 */
export function verifyMerkleProof({ leafHash, proof, expectedRoot }: VerifyInput): boolean {
  try {
    return hashesEqual(computeRootFromProof(leafHash, proof), expectedRoot);
  } catch {
    return false;
  }
}
