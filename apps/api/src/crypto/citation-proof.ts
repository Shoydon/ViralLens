import type { CitationBinding } from '@virallens/shared';
import { hashLeaf, hashesEqual, type Hex, type LeafInput } from './hash.js';
import { verifyMerkleProof, type MerkleProof } from './merkle.js';

/**
 * Verification of one citation's Merkle inclusion proof.
 *
 * Pure: no database, no filesystem, no knowledge of retrieval or of the model.
 * The caller supplies what the database actually says about a chunk and what a
 * proof claims; this decides whether the two agree.
 *
 * Only two outcomes are decided here — `verified` and `mismatch`. The other
 * two states are determined by *absence* (`evidence_deleted` when the rows are
 * gone, `unattested` when a document predates integrity metadata) and belong
 * to the layer that does the lookups, not to the maths.
 */

/** What the database says, read fresh. Never supplied by a client. */
export interface CommittedChunk {
  chunkId: string;
  documentId: string;
  documentVersion: number;
  leafIndex: number;
  /** Leaf count of the document's committed tree. */
  leafCount: number;
  merkleRoot: Hex;
  /** `chunks.content_hash`, as stored at ingest. */
  storedChunkHash: Hex;
  /** The chunk's current values, which must still hash to the stored digest. */
  leaf: LeafInput;
}

export interface ProofOutcome {
  state: 'verified' | 'mismatch';
  /** Why it failed, for display. Null when verified. */
  reason: string | null;
}

const mismatch = (reason: string): ProofOutcome => ({ state: 'mismatch', reason });

/**
 * Checks a claimed binding against the committed record, then replays the
 * proof.
 *
 * Reuse across documents and versions is blocked twice over. The binding check
 * rejects a mismatched document id, version, leaf index or root outright; and
 * `hashRoot` folds the leaf count into every root, so even two versions with
 * byte-identical text and the same chunk count produce different roots once
 * anything else about the document differs. Neither barrier depends on the
 * caller being honest.
 */
export function verifyCitationProof(input: {
  committed: CommittedChunk;
  claimed: CitationBinding;
  proof: MerkleProof;
}): ProofOutcome {
  const { committed, claimed, proof } = input;

  if (claimed.chunkId !== committed.chunkId) {
    return mismatch('This proof was issued for a different excerpt.');
  }
  if (claimed.documentId !== committed.documentId) {
    return mismatch('This proof belongs to a different document.');
  }
  if (claimed.documentVersion !== committed.documentVersion) {
    return mismatch(
      `This proof was issued for version ${claimed.documentVersion}, but the excerpt belongs to version ${committed.documentVersion}.`,
    );
  }
  if (claimed.leafIndex !== committed.leafIndex || claimed.leafCount !== committed.leafCount) {
    return mismatch('This proof describes a different position in the document.');
  }
  if (!hashesEqual(claimed.merkleRoot, committed.merkleRoot)) {
    return mismatch('This proof points at a different document root.');
  }

  if (proof.leafIndex !== committed.leafIndex || proof.leafCount !== committed.leafCount) {
    return mismatch('The proof path does not match the excerpt it claims to cover.');
  }

  // The chunk as it stands now must still hash to the digest recorded at
  // ingest. This is the check that catches an edit made directly in the
  // database after the fact.
  const recomputed = hashLeaf(committed.leaf);
  if (!hashesEqual(recomputed, committed.storedChunkHash)) {
    return mismatch(
      'This excerpt no longer matches the text recorded when the document was processed.',
    );
  }
  if (!hashesEqual(recomputed, claimed.chunkHash)) {
    return mismatch('This proof was issued for different excerpt text.');
  }

  if (
    !verifyMerkleProof({
      leafHash: recomputed,
      proof,
      expectedRoot: committed.merkleRoot,
    })
  ) {
    return mismatch("The proof does not reach this document's recorded root.");
  }

  return { state: 'verified', reason: null };
}

/** Builds the binding a verified proof is tied to, straight from the record. */
export const bindingFor = (committed: CommittedChunk): CitationBinding => ({
  chunkId: committed.chunkId,
  documentId: committed.documentId,
  documentVersion: committed.documentVersion,
  leafIndex: committed.leafIndex,
  leafCount: committed.leafCount,
  merkleRoot: committed.merkleRoot,
  chunkHash: committed.storedChunkHash,
});
