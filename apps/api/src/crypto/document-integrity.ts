import {
  assertHash,
  documentCommitment,
  hashLeaf,
  hashesEqual,
  sha256,
  type Hex,
  type LeafInput,
} from './hash.js';
import { buildMerkleTree } from './merkle.js';

/**
 * Composes the hashing primitives into the integrity record for one processed
 * document. Still pure: it takes plain values and returns plain values, with
 * no database, filesystem or knowledge of how chunks were produced. The
 * ingestion pipeline calls into this module; nothing here calls back out.
 */

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrityError';
  }
}

/** The minimum a chunk must expose to be committed to. */
export type IntegrityChunk = LeafInput;

export interface ComputeIntegrityInput {
  /** SHA-256 of the uploaded bytes, as recorded at upload time. */
  fileSha256: Hex;
  /** The text extraction produced, before chunking. */
  extractedText: string;
  chunks: readonly IntegrityChunk[];
  extractorVersion: string;
  chunkerVersion: string;
}

export interface DocumentIntegrity {
  /** Leaf digests in tree order; index i is chunk i. */
  leafHashes: Hex[];
  merkleRoot: Hex;
  leafCount: number;
  /** Binds file bytes, extracted text, chunk tree and processing versions. */
  commitment: Hex;
  textSha256: Hex;
  extractorVersion: string;
  chunkerVersion: string;
}

export function computeDocumentIntegrity(input: ComputeIntegrityInput): DocumentIntegrity {
  if (input.chunks.length === 0) {
    throw new IntegrityError('Cannot commit to a document with no chunks');
  }
  assertHash(input.fileSha256, 'file digest');

  const leafHashes = input.chunks.map((chunk) => hashLeaf(chunk));
  const { root, leafCount } = buildMerkleTree(leafHashes);
  const textSha256 = sha256(input.extractedText);

  return {
    leafHashes,
    merkleRoot: root,
    leafCount,
    textSha256,
    extractorVersion: input.extractorVersion,
    chunkerVersion: input.chunkerVersion,
    commitment: documentCommitment({
      fileSha256: input.fileSha256,
      textSha256,
      merkleRoot: root,
      leafCount,
      extractorVersion: input.extractorVersion,
      chunkerVersion: input.chunkerVersion,
    }),
  };
}

/**
 * Recomputes one chunk's leaf digest from the values stored alongside it and
 * compares. This is the check that catches a chunk's text or page range being
 * edited in the database after the fact.
 */
export const verifyChunkHash = (chunk: IntegrityChunk, expectedHash: unknown): boolean =>
  hashesEqual(hashLeaf(chunk), expectedHash);

/**
 * Recomputes a stored document's root and commitment from its stored leaves.
 * Returns what was recomputed so a caller can report *which* part diverged
 * rather than a bare boolean.
 */
export interface RecomputedIntegrity {
  merkleRoot: Hex;
  commitment: Hex;
  rootMatches: boolean;
  commitmentMatches: boolean;
}

export function recomputeIntegrity(input: {
  leafHashes: readonly Hex[];
  fileSha256: Hex;
  textSha256: Hex;
  extractorVersion: string;
  chunkerVersion: string;
  storedMerkleRoot: unknown;
  storedCommitment: unknown;
}): RecomputedIntegrity {
  const { root, leafCount } = buildMerkleTree(input.leafHashes);
  const commitment = documentCommitment({
    fileSha256: input.fileSha256,
    textSha256: input.textSha256,
    merkleRoot: root,
    leafCount,
    extractorVersion: input.extractorVersion,
    chunkerVersion: input.chunkerVersion,
  });

  return {
    merkleRoot: root,
    commitment,
    rootMatches: hashesEqual(root, input.storedMerkleRoot),
    commitmentMatches: hashesEqual(commitment, input.storedCommitment),
  };
}
