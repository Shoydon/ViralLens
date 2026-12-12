import { z } from 'zod';

/** Auth */
export const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address'),
  password: z
    .string()
    .min(10, 'Use at least 10 characters')
    .max(200, 'That password is too long'),
});
export type Credentials = z.infer<typeof credentialsSchema>;

export interface PublicUser {
  id: string;
  email: string;
  createdAt: string;
}

/** Documents */
export const DOCUMENT_STATUSES = [
  'queued',
  'extracting',
  'embedding',
  'ready',
  'failed',
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export interface DocumentSummary {
  id: string;
  familyId: string;
  familyName: string;
  version: number;
  isActive: boolean;
  filename: string;
  byteSize: number;
  pageCount: number | null;
  chunkCount: number;
  status: DocumentStatus;
  statusDetail: string | null;
  overview: string | null;
  suggestedQuestions: string[];
  hasScannedPages: boolean;
  createdAt: string;
  supersedesVersion: number | null;
}

export const uploadQuerySchema = z.object({
  /** Attach the upload to an existing family as a new version. */
  familyId: z.string().uuid().optional(),
});

/** Chat */
export interface Citation {
  /** 1-based marker as it appears in the answer text, e.g. [2] */
  marker: number;
  chunkId: string;
  documentId: string;
  documentFilename: string;
  documentVersion: number;
  pageStart: number;
  pageEnd: number;
  quote: string;
  /**
   * Integrity attestation as of the moment the answer was produced. Absent on
   * citations stored before this was introduced.
   *
   * This is **historical evidence**, not a claim about the present: it does not
   * mean the document is still available or still unchanged. Re-check through
   * the verification endpoint for current state.
   */
  attestation?: CitationAttestation;
  /** What the proof was bound to. Absent when there was nothing to attest. */
  binding?: CitationBinding;
}

export const PROOF_STATES = ['verified', 'mismatch', 'evidence_deleted', 'unattested'] as const;
export type ProofState = (typeof PROOF_STATES)[number];

/**
 * The tuple a proof is tied to. Checked field by field against what the
 * database says about the chunk before any Merkle work happens, so a proof
 * cannot be carried across documents or across versions of one document.
 */
export interface CitationBinding {
  chunkId: string;
  documentId: string;
  documentVersion: number;
  leafIndex: number;
  leafCount: number;
  merkleRoot: string;
  chunkHash: string;
}

export interface CitationAttestation {
  state: ProofState;
  /** Orthogonal to `state`: a superseded version can still verify correctly. */
  documentStatus: 'current' | 'superseded';
  /** True only when `state === 'verified'`. */
  provesExcerptCameFromProcessedDocument: boolean;
  /** Always false. Nothing here attests that the uploaded file was genuine. */
  provesDocumentIsAuthentic: false;
  /** Always false. The model's reasoning is outside what a proof can cover. */
  provesAnswerIsCorrect: false;
  note: string;
  /** When this attestation was produced. */
  attestedAt: string;
}

/** Serialisable Merkle proof, returned only by the verification endpoint. */
export interface MerkleProofView {
  leafIndex: number;
  leafCount: number;
  path: { hash: string; position: 'left' | 'right' }[];
}

export interface CitationProofResponse {
  chunkId: string;
  attestation: CitationAttestation;
  binding: CitationBinding | null;
  /** Sibling digests needed to replay the proof. Null when nothing to prove. */
  proof: MerkleProofView | null;
  /** The exact values hashed into the leaf. Only when explicitly requested. */
  leaf?: {
    ordinal: number;
    pageStart: number;
    pageEnd: number;
    heading: string | null;
    content: string;
  };
}

export const MESSAGE_ROLES = ['user', 'assistant'] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

export interface ChatMessage {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  citations: Citation[];
  /** True when the assistant declined to answer for lack of grounded support. */
  unsupported: boolean;
  createdAt: string;
}

/**
 * The sentence that marks information the model could not ground in excerpts.
 * A partial answer keeps supported text first and puts this sentence in a new
 * paragraph; a fully unsupported answer begins with it. Using the answer text
 * as the boundary keeps the SSE stream and stored message shape unchanged.
 */
export const UNSUPPORTED_PREFIX = "I can't answer that from your documents";

export interface GroundedAnswerParts {
  supported: string;
  /** The refusal paragraph, or null when the whole answer is supported. */
  unsupported: string | null;
}

export function splitGroundedAnswer(answer: string): GroundedAnswerParts {
  const trimmed = answer.trim();
  if (trimmed.length === 0) return { supported: '', unsupported: null };

  const lower = trimmed.toLowerCase();
  const prefix = UNSUPPORTED_PREFIX.toLowerCase();
  let index = lower.indexOf(prefix);

  while (index !== -1) {
    const before = trimmed.slice(0, index);
    if (index === 0 || /\n\s*$/.test(before) || /[.!?]\s*$/.test(before)) {
      return {
        supported: before.trim(),
        unsupported: trimmed.slice(index).trim(),
      };
    }
    index = lower.indexOf(prefix, index + 1);
  }

  return { supported: trimmed, unsupported: null };
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export const askSchema = z.object({
  question: z.string().trim().min(1, 'Ask a question').max(2000),
  conversationId: z.string().uuid().optional(),
  /** Restrict retrieval to these documents. Empty/absent means all active documents. */
  documentIds: z.array(z.string().uuid()).max(100).optional(),
});
export type AskInput = z.infer<typeof askSchema>;

/** Server-sent event payloads emitted by POST /api/chat/ask */
export type ChatStreamEvent =
  | { type: 'conversation'; conversationId: string; title: string }
  | { type: 'sources'; citations: Citation[] }
  | { type: 'token'; text: string }
  | { type: 'done'; message: ChatMessage }
  | { type: 'error'; message: string };

export const verifyCitationSchema = z.object({
  chunkId: z.string().uuid(),
  /** Include the leaf's own fields, for a fully independent offline check. */
  includeLeaf: z.boolean().optional(),
});
export type VerifyCitationInput = z.infer<typeof verifyCitationSchema>;

export const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
