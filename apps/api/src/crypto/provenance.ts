import type {
  CitationAttestation,
  CitationBinding,
  CitationProofResponse,
  MerkleProofView,
  ProofState,
} from '@virallens/shared';
import {
  getChunkProvenance,
  listLeafHashes,
  type ChunkProvenanceRow,
} from '../documents/documents.repository.js';
import { nowIso } from '../lib/ids.js';
import { bindingFor, verifyCitationProof, type CommittedChunk } from './citation-proof.js';
import type { Hex } from './hash.js';
import { createMerkleProof, type MerkleProof } from './merkle.js';

/**
 * Turns stored chunks into citation attestations.
 *
 * Every call re-reads the database, so an attestation always describes the
 * state at the moment it was produced. A stored attestation on an old message
 * is historical evidence and nothing more — it does not mean the document is
 * still there or still unchanged.
 *
 * Nothing in this module is reachable by the model. Attestation is keyed by
 * chunk id and happens before generation; the model's only influence is which
 * markers it cites, and markers outside the supplied set are discarded by
 * `buildCitations`.
 */

const NOTES: Record<ProofState, string> = {
  verified:
    "This excerpt still matches the text recorded when the document was processed, and its proof reaches that document's committed Merkle root.",
  mismatch:
    'This excerpt could not be matched to the document it claims to come from. Treat the citation as unreliable and check the original.',
  evidence_deleted:
    'The excerpt behind this citation no longer exists, so there is nothing left to check. This is what deletion looks like, not evidence of tampering.',
  unattested:
    'This document was processed before integrity metadata was recorded, so there is nothing to verify against. It is not verified — and missing metadata is evidence of neither tampering nor authenticity.',
};

function attestationOf(
  state: ProofState,
  documentStatus: 'current' | 'superseded',
  reason: string | null = null,
): CitationAttestation {
  return {
    state,
    documentStatus,
    provesExcerptCameFromProcessedDocument: state === 'verified',
    // Literal false, not a computed value: no proof here speaks to either.
    provesDocumentIsAuthentic: false,
    provesAnswerIsCorrect: false,
    note: state === 'mismatch' && reason ? `${reason} ${NOTES.mismatch}` : NOTES[state],
    attestedAt: nowIso(),
  };
}

export interface ChunkAttestation {
  chunkId: string;
  attestation: CitationAttestation;
  /** Null when there was nothing to bind: deleted or unattested. */
  binding: CitationBinding | null;
}

interface Prepared {
  committed: CommittedChunk;
  proof: MerkleProof;
}

/** True when every field the proof depends on was recorded at ingest. */
function isAttestable(row: ChunkProvenanceRow): boolean {
  return (
    row.merkleRoot !== null &&
    row.leafCount !== null &&
    row.contentHash !== null &&
    row.leafIndex !== null
  );
}

const documentStatusOf = (row: ChunkProvenanceRow): 'current' | 'superseded' =>
  row.isActive ? 'current' : 'superseded';

/**
 * Rebuilds one document's tree and produces a proof per requested chunk.
 * Proofs are recomputed rather than stored, so there is no second structure
 * that can drift away from the chunks themselves.
 */
function prepare(userId: string, rows: ChunkProvenanceRow[]): Map<string, Prepared | null> {
  const prepared = new Map<string, Prepared | null>();
  const byDocument = new Map<string, ChunkProvenanceRow[]>();

  for (const row of rows) {
    const bucket = byDocument.get(row.documentId) ?? [];
    bucket.push(row);
    byDocument.set(row.documentId, bucket);
  }

  for (const [documentId, documentRows] of byDocument) {
    const leaves = listLeafHashes(userId, documentId);
    // A single missing digest means the tree cannot be rebuilt faithfully.
    const complete = leaves.every((leaf): leaf is Hex => typeof leaf === 'string');

    for (const row of documentRows) {
      if (!complete || !isAttestable(row) || row.leafCount !== leaves.length) {
        prepared.set(row.chunkId, null);
        continue;
      }
      try {
        prepared.set(row.chunkId, {
          proof: createMerkleProof(leaves as Hex[], row.leafIndex as number),
          committed: {
            chunkId: row.chunkId,
            documentId: row.documentId,
            documentVersion: row.documentVersion,
            leafIndex: row.leafIndex as number,
            leafCount: row.leafCount as number,
            merkleRoot: row.merkleRoot as Hex,
            storedChunkHash: row.contentHash as Hex,
            leaf: {
              ordinal: row.ordinal,
              pageStart: row.pageStart,
              pageEnd: row.pageEnd,
              heading: row.heading,
              content: row.content,
            },
          },
        });
      } catch {
        // A proof that cannot even be constructed is a mismatch, not a crash.
        prepared.set(row.chunkId, null);
      }
    }
  }

  return prepared;
}

/**
 * Attests a set of chunks in one pass, building each document's tree once.
 * Chunk ids with no surviving row come back as `evidence_deleted`.
 */
export function attestChunks(userId: string, chunkIds: string[]): Map<string, ChunkAttestation> {
  const results = new Map<string, ChunkAttestation>();
  const unique = [...new Set(chunkIds)];
  if (unique.length === 0) return results;

  const rows = getChunkProvenance(userId, unique);
  const byChunk = new Map(rows.map((row) => [row.chunkId, row]));
  const prepared = prepare(userId, rows);

  for (const chunkId of unique) {
    const row = byChunk.get(chunkId);
    if (!row) {
      results.set(chunkId, {
        chunkId,
        attestation: attestationOf('evidence_deleted', 'current'),
        binding: null,
      });
      continue;
    }

    const documentStatus = documentStatusOf(row);
    const ready = prepared.get(chunkId);

    if (!ready) {
      // Nothing recorded to verify against, or the tree is incomplete. Never
      // inferred as verified, and never reported as a tamper either.
      const state: ProofState = isAttestable(row) ? 'mismatch' : 'unattested';
      results.set(chunkId, {
        chunkId,
        attestation: attestationOf(
          state,
          documentStatus,
          state === 'mismatch' ? 'This document’s recorded chunk digests are incomplete.' : null,
        ),
        binding: null,
      });
      continue;
    }

    const claimed = bindingFor(ready.committed);
    const outcome = verifyCitationProof({
      committed: ready.committed,
      claimed,
      proof: ready.proof,
    });

    results.set(chunkId, {
      chunkId,
      attestation: attestationOf(outcome.state, documentStatus, outcome.reason),
      binding: outcome.state === 'verified' ? claimed : null,
    });
  }

  return results;
}

export interface ProofOptions {
  includeLeaf?: boolean;
}

const toProofView = (proof: MerkleProof): MerkleProofView => ({
  leafIndex: proof.leafIndex,
  leafCount: proof.leafCount,
  path: proof.path.map((step) => ({ hash: step.hash, position: step.position })),
});

/**
 * Fresh verification of a single citation, with the proof path so the result
 * can be replayed independently rather than taken on trust. Owner-scoped: a
 * chunk belonging to anyone else is indistinguishable from one that is gone.
 */
export function proofForChunk(
  userId: string,
  chunkId: string,
  options: ProofOptions = {},
): CitationProofResponse {
  const rows = getChunkProvenance(userId, [chunkId]);
  const row = rows[0];

  if (!row) {
    return {
      chunkId,
      attestation: attestationOf('evidence_deleted', 'current'),
      binding: null,
      proof: null,
    };
  }

  const prepared = prepare(userId, rows).get(chunkId);
  const documentStatus = documentStatusOf(row);

  if (!prepared) {
    const state: ProofState = isAttestable(row) ? 'mismatch' : 'unattested';
    return {
      chunkId,
      attestation: attestationOf(
        state,
        documentStatus,
        state === 'mismatch' ? 'This document’s recorded chunk digests are incomplete.' : null,
      ),
      binding: null,
      proof: null,
    };
  }

  const claimed = bindingFor(prepared.committed);
  const outcome = verifyCitationProof({
    committed: prepared.committed,
    claimed,
    proof: prepared.proof,
  });

  const response: CitationProofResponse = {
    chunkId,
    attestation: attestationOf(outcome.state, documentStatus, outcome.reason),
    binding: claimed,
    proof: toProofView(prepared.proof),
  };

  if (options.includeLeaf) response.leaf = prepared.committed.leaf;
  return response;
}
