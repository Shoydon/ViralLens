import crypto from 'node:crypto';

/**
 * Hashing primitives for the integrity layer.
 *
 * Two rules hold everywhere in this file, and the tests enforce both:
 *
 * 1. **Domain separation.** Every hash commits to a one-byte tag naming what
 *    kind of thing is being hashed. Without it, a value hashed in one role
 *    could be presented as a value from another role — most importantly, a
 *    Merkle leaf could be passed off as an internal node.
 * 2. **Unambiguous encoding.** Inputs are length-prefixed before they are
 *    concatenated, so no two different field lists can produce the same byte
 *    string. `("ab", "c")` and `("a", "bc")` must not collide.
 *
 * This module depends on nothing but node:crypto, and knows nothing about
 * documents, retrieval or the database.
 */

export type Hex = string;

/** One byte identifying the role of a hashed value. Never reuse a number. */
export const Domain = {
  /** A Merkle leaf: one processed chunk with its location metadata. */
  Leaf: 0x00,
  /** A Merkle internal node: the pairing of two child hashes. */
  Node: 0x01,
  /** A document commitment binding original bytes to processed chunks. */
  Document: 0x02,
  /** One audit-log entry, chained to its predecessor. */
  AuditEntry: 0x03,
  /** The redactable payload of an audit entry, hashed so it survives deletion. */
  AuditPayload: 0x04,
  /** A question, recorded without storing its text. */
  Query: 0x05,
  /** A signing key's public half, reduced to a short identifier. */
  KeyId: 0x06,
  /** A processing-configuration tag (extractor, chunker). */
  ProcessingVersion: 0x07,
  /** A finalised Merkle root, bound to the number of leaves beneath it. */
  Root: 0x08,
  /** A file name, recorded in the audit log without being stored. */
  Filename: 0x09,
} as const;

export type DomainTag = (typeof Domain)[keyof typeof Domain];

export const HASH_HEX_LENGTH = 64;

/** Predecessor hash of the first entry in any chain. */
export const GENESIS_HASH: Hex = '0'.repeat(HASH_HEX_LENGTH);

export class HashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HashError';
  }
}

const HEX_PATTERN = /^[0-9a-f]+$/;

export function isHash(value: unknown): value is Hex {
  return typeof value === 'string' && value.length === HASH_HEX_LENGTH && HEX_PATTERN.test(value);
}

export function assertHash(value: unknown, label = 'hash'): Hex {
  if (!isHash(value)) {
    throw new HashError(
      `Expected a 64-character lowercase hex ${label}, received: ${String(value)}`,
    );
  }
  return value;
}

/** Plain SHA-256 over raw bytes. Used directly only for whole file contents. */
export const sha256 = (data: crypto.BinaryLike): Hex =>
  crypto.createHash('sha256').update(data).digest('hex');

/** 4-byte big-endian length prefix, so concatenation stays unambiguous. */
function lengthPrefixed(part: Buffer): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(part.byteLength, 0);
  return Buffer.concat([header, part]);
}

const toBuffer = (part: string | Buffer): Buffer =>
  typeof part === 'string' ? Buffer.from(part, 'utf8') : part;

/**
 * SHA-256 over `tag ‖ len(p1) ‖ p1 ‖ len(p2) ‖ p2 ‖ …`.
 * The tag makes the role explicit; the lengths make the fields unambiguous.
 */
export function hashWithDomain(domain: DomainTag, ...parts: (string | Buffer)[]): Hex {
  const hash = crypto.createHash('sha256');
  hash.update(Buffer.from([domain]));
  for (const part of parts) hash.update(lengthPrefixed(toBuffer(part)));
  return hash.digest('hex');
}

/** Hex digests are hashed as the 32 bytes they represent, not as text. */
const hashBytes = (value: Hex): Buffer => Buffer.from(assertHash(value), 'hex');

/**
 * Deterministic serialisation, in the spirit of RFC 8785: object keys sorted,
 * no insignificant whitespace, strings NFC-normalised so two encodings of the
 * same text cannot produce two different digests.
 *
 * Anything whose serialisation would be ambiguous or lossy is rejected rather
 * than guessed at: `undefined`, non-finite numbers, bigints, dates, maps,
 * sets, functions and class instances. Callers convert those deliberately.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return 'null';

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new HashError(`Cannot canonicalize non-finite number: ${value}`);
      }
      // Normalises -0 to 0 and uses the shortest round-trippable form.
      return JSON.stringify(value === 0 ? 0 : value);
    case 'string':
      return JSON.stringify(value.normalize('NFC'));
    case 'undefined':
      throw new HashError('Cannot canonicalize undefined; use null for an absent value');
    case 'bigint':
      throw new HashError('Cannot canonicalize a bigint; convert it to a string first');
    case 'function':
    case 'symbol':
      throw new HashError(`Cannot canonicalize a ${typeof value}`);
    default:
      break;
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new HashError(
      `Cannot canonicalize ${
        (value as { constructor?: { name?: string } })?.constructor?.name ?? 'this value'
      }; pass a plain object`,
    );
  }

  const entries = Object.entries(value as Record<string, unknown>);
  for (const [key, entry] of entries) {
    if (entry === undefined) {
      throw new HashError(`Property "${key}" is undefined; use null to record an absent value`);
    }
  }

  // Sorted by UTF-16 code unit, matching RFC 8785.
  const body = entries
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key.normalize('NFC'))}:${canonicalize(entry)}`)
    .join(',');
  return `{${body}}`;
}

/* ------------------------------------------------------------------ *
 * Merkle leaves
 * ------------------------------------------------------------------ */

/**
 * What a leaf commits to. The page range and ordinal are hashed alongside the
 * text on purpose: a citation claims "this text, from this page", and a proof
 * covering only the text would leave the page number free to change.
 */
export interface LeafInput {
  ordinal: number;
  pageStart: number;
  pageEnd: number;
  heading: string | null;
  content: string;
}

export const hashLeaf = (leaf: LeafInput): Hex =>
  hashWithDomain(
    Domain.Leaf,
    canonicalize({
      ordinal: leaf.ordinal,
      pageStart: leaf.pageStart,
      pageEnd: leaf.pageEnd,
      heading: leaf.heading,
      content: leaf.content,
    }),
  );

/** Pairs two child hashes. Exported for merkle.ts, not for general use. */
export const hashNode = (left: Hex, right: Hex): Hex =>
  hashWithDomain(Domain.Node, hashBytes(left), hashBytes(right));

/**
 * Finalises a tree's top node into the root we publish, binding in the number
 * of leaves.
 *
 * This closes a structural collision that promotion-based trees share with
 * RFC 6962: the top node of `[L0, L1, L2]` is `H(H(L0,L1), L2)`, which is also
 * the top node of a two-leaf tree whose first leaf is the digest `H(L0,L1)`.
 * Domain separation already makes that unreachable through `hashLeaf`, since no
 * leaf digest can equal a node digest — but that is a precondition on how
 * callers use the API, not a property of the root itself. Mixing the leaf count
 * in makes trees of different sizes produce different roots unconditionally,
 * for the cost of one extra hash per document.
 */
export const hashRoot = (topNode: Hex, leafCount: number): Hex => {
  if (!Number.isInteger(leafCount) || leafCount < 1) {
    throw new HashError(`A tree must have at least one leaf, received: ${leafCount}`);
  }
  return hashWithDomain(Domain.Root, hashBytes(topNode), canonicalize({ leafCount }));
};

/* ------------------------------------------------------------------ *
 * Processing versions
 * ------------------------------------------------------------------ */

/**
 * A processing stage's identity: its name, its version, and a digest of the
 * configuration that actually affects its output. Changing a chunk size or a
 * column-gap threshold changes the tag, which changes every document
 * commitment produced afterwards — so a stored commitment always describes the
 * pipeline that really produced it, instead of silently claiming to still hold.
 */
export function versionTag(
  name: string,
  version: string,
  configuration: Record<string, unknown>,
): string {
  const digest = hashWithDomain(
    Domain.ProcessingVersion,
    canonicalize({ name, version, configuration }),
  );
  return `${name}@${version}+${digest.slice(0, 12)}`;
}

/* ------------------------------------------------------------------ *
 * Document commitment
 * ------------------------------------------------------------------ */

export interface DocumentCommitmentInput {
  /** SHA-256 of the uploaded bytes, exactly as received. */
  fileSha256: Hex;
  /** SHA-256 of the extracted text, which catches re-exports of same content. */
  textSha256: Hex;
  /** Merkle root over the processed chunks. */
  merkleRoot: Hex;
  leafCount: number;
  extractorVersion: string;
  chunkerVersion: string;
}

/**
 * Binds the original file to the chunks retrieval actually serves. A citation
 * proves chunk → root; this commitment carries root → file. Without it the two
 * halves could be swapped independently.
 */
export const documentCommitment = (input: DocumentCommitmentInput): Hex =>
  hashWithDomain(
    Domain.Document,
    hashBytes(input.fileSha256),
    hashBytes(input.textSha256),
    hashBytes(input.merkleRoot),
    canonicalize({
      leafCount: input.leafCount,
      extractorVersion: input.extractorVersion,
      chunkerVersion: input.chunkerVersion,
    }),
  );

/* ------------------------------------------------------------------ *
 * Audit chain
 * ------------------------------------------------------------------ */

/**
 * Digest of an audit entry's readable payload. The payload column is nulled
 * when a document is deleted; this hash stays, so the chain still verifies
 * while the content it described is gone.
 */
export const auditPayloadHash = (payload: Record<string, unknown>): Hex =>
  hashWithDomain(Domain.AuditPayload, canonicalize(payload));

/** Digest of the empty payload, for entries whose payload has been redacted. */
export const EMPTY_PAYLOAD_HASH: Hex = auditPayloadHash({});

export interface AuditEntryInput {
  /** Per-user sequence number, starting at 1. */
  seq: number;
  userId: string;
  eventType: string;
  /** Null for events not tied to a single subject. */
  subjectId: string | null;
  payloadHash: Hex;
  /** Previous entry's hash, or GENESIS_HASH for the first. */
  prevHash: Hex;
  /** Which signing key covers this entry. */
  keyId: string;
  createdAt: string;
}

/**
 * An entry's hash covers its position, its subject, its payload digest and its
 * predecessor. Editing any field of any entry breaks every hash after it.
 *
 * Note what this does *not* cover: truncation. Dropping entries from the end
 * of a chain leaves the remainder internally consistent, and re-signing is
 * available to anyone holding the signing key. Detecting that needs an
 * externally known high-water mark — a signed checkpoint kept off this
 * machine. Until that exists the honest claim is "edits are evident", not
 * "the log is complete".
 */
export const auditEntryHash = (input: AuditEntryInput): Hex =>
  hashWithDomain(
    Domain.AuditEntry,
    hashBytes(input.prevHash),
    hashBytes(input.payloadHash),
    canonicalize({
      seq: input.seq,
      userId: input.userId,
      eventType: input.eventType,
      subjectId: input.subjectId,
      keyId: input.keyId,
      createdAt: input.createdAt,
    }),
  );

/**
 * Records *which* file an audit entry concerns without storing its name. A
 * file name is the one piece of content-adjacent metadata an audit timeline
 * would otherwise keep in the clear, and names routinely leak the contents
 * ("acquisition-termsheet-acme.pdf"). The digest still lets a caller confirm
 * that a timeline entry refers to a file they hold.
 */
export const filenameCommitment = (filename: string): Hex =>
  hashWithDomain(Domain.Filename, canonicalize({ filename: filename.trim() }));

/**
 * Records that a question was asked, without keeping the question. The audit
 * chain can show what was answered from which chunks; it cannot be mined for
 * what anyone wanted to know.
 */
export const queryCommitment = (question: string): Hex =>
  hashWithDomain(Domain.Query, canonicalize({ question: question.trim() }));

/* ------------------------------------------------------------------ *
 * Signing-key identity
 * ------------------------------------------------------------------ */

/**
 * Short, stable identifier for a signing key, derived from its public half.
 * Entries record the key id so a rotated key can still verify the entries it
 * signed, and so a verifier can report *which* key it could not find rather
 * than failing opaquely.
 */
export const keyIdFor = (publicKey: Buffer | Uint8Array): string =>
  hashWithDomain(Domain.KeyId, Buffer.from(publicKey)).slice(0, 16);

/** Constant-time digest comparison, for verification paths. */
export function hashesEqual(a: unknown, b: unknown): boolean {
  if (!isHash(a) || !isHash(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
