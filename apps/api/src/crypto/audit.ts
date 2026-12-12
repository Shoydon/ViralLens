import { getDb } from '../db/index.js';
import { newId, nowIso } from '../lib/ids.js';
import {
  auditEntryHash,
  auditPayloadHash,
  canonicalize,
  GENESIS_HASH,
  hashesEqual,
  isHash,
  type Hex,
} from './hash.js';
import {
  loadOrCreateSigningKey,
  readPublicKeyFromDisk,
  signEntryHash,
  verifyEntrySignature,
} from './keys.js';

/**
 * Per-user, hash-chained, Ed25519-signed audit log.
 *
 * Each entry commits to its position, its subject, a digest of its payload and
 * its predecessor's hash; the signature then covers that hash. Editing any
 * field of any entry is detectable, and editing one without re-signing is
 * detectable at that entry specifically.
 *
 * **What this does not do: detect truncation.** Removing entries from the end
 * of a chain leaves everything before them internally consistent and
 * correctly signed. A signature proves who wrote an entry, never that the log
 * is complete. Detecting a dropped tail requires a high-water mark recorded
 * somewhere this process cannot reach — see `ChainVerification.truncation`,
 * which reports the current head for exactly that purpose and claims nothing
 * more.
 *
 * Chains are per user. A global chain would order every user's activity
 * together, which is stronger for completeness but makes one user's chain
 * state depend on another's activity — the wrong trade in an app whose first
 * promise is that accounts are isolated.
 */

export const AUDIT_EVENTS = {
  DocumentUploaded: 'document.uploaded',
  DocumentIngested: 'document.ingested',
  DocumentIngestFailed: 'document.ingest_failed',
  DocumentReplaced: 'document.replaced',
  DocumentDeleted: 'document.deleted',
  QuestionAsked: 'question.asked',
  ConversationDeleted: 'conversation.deleted',
} as const;

export type AuditEventType = (typeof AUDIT_EVENTS)[keyof typeof AUDIT_EVENTS];

/** Payloads carry digests and counts, never document text or question text. */
export type AuditPayload = Record<string, unknown>;

export interface AppendAuditInput {
  userId: string;
  eventType: AuditEventType;
  /** Document or conversation id, or null for events with no single subject. */
  subjectId: string | null;
  payload: AuditPayload;
}

export interface AuditEntryRecord {
  id: string;
  seq: number;
  eventType: string;
  subjectId: string | null;
  payload: AuditPayload | null;
  payloadHash: Hex;
  prevHash: Hex;
  entryHash: Hex;
  keyId: string;
  signature: string;
  redactedAt: string | null;
  createdAt: string;
}

interface AuditRow {
  id: string;
  user_id: string;
  seq: number;
  event_type: string;
  subject_id: string | null;
  payload: string | null;
  payload_hash: string;
  prev_hash: string;
  entry_hash: string;
  key_id: string;
  signature: string;
  redacted_at: string | null;
  created_at: string;
}

const toRecord = (row: AuditRow): AuditEntryRecord => ({
  id: row.id,
  seq: row.seq,
  eventType: row.event_type,
  subjectId: row.subject_id,
  payload: row.payload === null ? null : (JSON.parse(row.payload) as AuditPayload),
  payloadHash: row.payload_hash,
  prevHash: row.prev_hash,
  entryHash: row.entry_hash,
  keyId: row.key_id,
  signature: row.signature,
  redactedAt: row.redacted_at,
  createdAt: row.created_at,
});

/**
 * Appends one entry. Synchronous on purpose: callers invoke this *inside* the
 * transaction that performs the change being recorded, so a signing failure or
 * a constraint violation rolls the whole operation back rather than leaving the
 * data changed and the log silent.
 */
export function appendAuditEntry(input: AppendAuditInput): AuditEntryRecord {
  const db = getDb();
  const key = loadOrCreateSigningKey();

  db.prepare(
    'INSERT OR IGNORE INTO audit_keys (key_id, public_key, created_at) VALUES (?, ?, ?)',
  ).run(key.keyId, key.publicKeyBase64, nowIso());

  const previous = db
    .prepare('SELECT seq, entry_hash FROM audit_log WHERE user_id = ? ORDER BY seq DESC LIMIT 1')
    .get(input.userId) as { seq: number; entry_hash: string } | undefined;

  const seq = (previous?.seq ?? 0) + 1;
  const prevHash = previous?.entry_hash ?? GENESIS_HASH;
  const payloadHash = auditPayloadHash(input.payload);
  const createdAt = nowIso();

  const entryHash = auditEntryHash({
    seq,
    userId: input.userId,
    eventType: input.eventType,
    subjectId: input.subjectId,
    payloadHash,
    prevHash,
    keyId: key.keyId,
    createdAt,
  });
  const signature = signEntryHash(entryHash, key);

  const row: AuditRow = {
    id: newId(),
    user_id: input.userId,
    seq,
    event_type: input.eventType,
    subject_id: input.subjectId,
    // Canonical form on disk too, so what was hashed is what was written.
    payload: canonicalize(input.payload),
    payload_hash: payloadHash,
    prev_hash: prevHash,
    entry_hash: entryHash,
    key_id: key.keyId,
    signature,
    redacted_at: null,
    created_at: createdAt,
  };

  db.prepare(
    `INSERT INTO audit_log
      (id, user_id, seq, event_type, subject_id, payload, payload_hash,
       prev_hash, entry_hash, key_id, signature, redacted_at, created_at)
     VALUES (@id, @user_id, @seq, @event_type, @subject_id, @payload, @payload_hash,
             @prev_hash, @entry_hash, @key_id, @signature, @redacted_at, @created_at)`,
  ).run(row);

  return toRecord(row);
}

export function listAuditEntries(
  userId: string,
  options: { subjectId?: string; limit?: number } = {},
): AuditEntryRecord[] {
  const rows = options.subjectId
    ? (getDb()
        .prepare(
          'SELECT * FROM audit_log WHERE user_id = ? AND subject_id = ? ORDER BY seq ASC LIMIT ?',
        )
        .all(userId, options.subjectId, options.limit ?? 500) as AuditRow[])
    : (getDb()
        .prepare('SELECT * FROM audit_log WHERE user_id = ? ORDER BY seq ASC LIMIT ?')
        .all(userId, options.limit ?? 500) as AuditRow[]);
  return rows.map(toRecord);
}

/**
 * Removes the readable payloads of entries about one subject, keeping every
 * field the chain is built from. This is what makes "when I delete something,
 * it is gone" compatible with a tamper-evident log: the evidence goes, the
 * chain still verifies end to end.
 */
export function redactSubjectPayloads(
  userId: string,
  subjectId: string,
  options: { exceptEntryIds?: string[] } = {},
): number {
  const except = options.exceptEntryIds ?? [];
  const placeholders = except.map(() => '?').join(', ');
  const sql = `UPDATE audit_log
                  SET payload = NULL, redacted_at = ?
                WHERE user_id = ? AND subject_id = ? AND payload IS NOT NULL
                  ${except.length > 0 ? `AND id NOT IN (${placeholders})` : ''}`;
  return getDb()
    .prepare(sql)
    .run(nowIso(), userId, subjectId, ...except).changes;
}

/* ------------------------------------------------------------------ *
 * Verification
 * ------------------------------------------------------------------ */

export type EntryStatus =
  /** Hash, chain link and signature all check out. */
  | 'valid'
  /** The entry's own fields no longer hash to its stored entry_hash. */
  | 'hash_mismatch'
  /** The stored payload does not match the payload digest it was hashed as. */
  | 'payload_mismatch'
  /** A well-formed signature that does not verify under the entry's key. */
  | 'signature_invalid'
  /** No public key for this key id, in the database or on disk. */
  | 'unknown_key'
  /** The database and the on-disk key disagree; neither is trusted. */
  | 'key_mismatch'
  /** prev_hash does not match the preceding entry's stored hash. */
  | 'chain_broken'
  /** The sequence number is not the predecessor's plus one. */
  | 'sequence_gap';

/** Whether the readable payload is still there. Independent of status. */
export type Evidence = 'present' | 'redacted' | 'missing';

export interface VerifiedEntry {
  id: string;
  seq: number;
  eventType: string;
  subjectId: string | null;
  keyId: string;
  createdAt: string;
  status: EntryStatus;
  evidence: Evidence;
  payload: AuditPayload | null;
}

export interface ChainVerification {
  userId: string;
  entryCount: number;
  status: 'verified' | 'broken' | 'empty';
  /** Sequence number of the first entry that failed any check. */
  firstProblemSeq: number | null;
  entries: VerifiedEntry[];
  /** The latest entry, for use as an externally recorded checkpoint. */
  head: { seq: number; entryHash: Hex } | null;
  truncation: TruncationNote;
}

export interface TruncationNote {
  /** Always false. Stated as a field so no caller has to infer it. */
  detectable: false;
  note: string;
}

const TRUNCATION_NOTE: TruncationNote = {
  detectable: false,
  note:
    'Entries removed from the end of this chain cannot be detected here: what remains is internally consistent and correctly signed. Signatures prove who wrote an entry, not that the log is complete. To detect a dropped tail, record the head sequence and hash somewhere outside this machine and compare later.',
};

type KeyResolution =
  | { kind: 'ok'; publicKey: Buffer }
  | { kind: 'unknown_key' }
  | { kind: 'key_mismatch' };

/**
 * Resolves the public key for an entry, failing closed.
 *
 * Both the `audit_keys` row and the file on disk must be present and identical.
 * If they disagree — including one existing and the other not — neither is
 * used: an attacker who rewrites entries and swaps the database's copy of the
 * key must not get a clean verification, and picking a side would hand them
 * exactly that. `unknown_key` is kept distinct from `key_mismatch` because the
 * two mean different things: the first is a key we never knew, the second is a
 * key our two records disagree about.
 */
function resolvePublicKey(keyId: string, keyDir?: string): KeyResolution {
  const row = getDb()
    .prepare('SELECT public_key FROM audit_keys WHERE key_id = ?')
    .get(keyId) as { public_key: string } | undefined;

  const fromDb = row ? safeBase64(row.public_key) : null;
  const fromDisk = readPublicKeyFromDisk(keyId, keyDir);

  if (!fromDb && !fromDisk) return { kind: 'unknown_key' };
  if (!fromDb || !fromDisk) return { kind: 'key_mismatch' };
  if (!fromDb.equals(fromDisk)) return { kind: 'key_mismatch' };
  return { kind: 'ok', publicKey: fromDb };
}

function safeBase64(value: string): Buffer | null {
  try {
    const buffer = Buffer.from(value, 'base64');
    return buffer.byteLength > 0 ? buffer : null;
  } catch {
    return null;
  }
}

export interface VerifyOptions {
  /** Override the key directory. Used by tests. */
  keyDir?: string;
}

/**
 * Walks a user's chain in sequence order and classifies every entry.
 *
 * `prev_hash` is compared against the predecessor's **stored** hash, while
 * each entry's own hash is recomputed from its fields. Together these produce
 * the expected cascade: editing a payload alone shows as `payload_mismatch` at
 * that entry; editing the payload and its hash shows as `signature_invalid`
 * there; re-signing as well (which needs the private key) moves the break to
 * the next entry as `chain_broken`.
 */
export function verifyAuditChain(userId: string, options: VerifyOptions = {}): ChainVerification {
  const rows = getDb()
    .prepare('SELECT * FROM audit_log WHERE user_id = ? ORDER BY seq ASC')
    .all(userId) as AuditRow[];

  if (rows.length === 0) {
    return {
      userId,
      entryCount: 0,
      status: 'empty',
      firstProblemSeq: null,
      entries: [],
      head: null,
      truncation: TRUNCATION_NOTE,
    };
  }

  const keyCache = new Map<string, KeyResolution>();
  const entries: VerifiedEntry[] = [];
  let firstProblemSeq: number | null = null;
  let expectedSeq = 1;
  let expectedPrevHash: string = GENESIS_HASH;

  for (const row of rows) {
    const evidence: Evidence =
      row.payload !== null ? 'present' : row.redacted_at !== null ? 'redacted' : 'missing';

    const status = classify(row, {
      expectedSeq,
      expectedPrevHash,
      evidence,
      resolveKey: (keyId) => {
        const hit = keyCache.get(keyId);
        if (hit) return hit;
        const resolution = resolvePublicKey(keyId, options.keyDir);
        keyCache.set(keyId, resolution);
        return resolution;
      },
    });

    if (status !== 'valid' && firstProblemSeq === null) firstProblemSeq = row.seq;

    entries.push({
      id: row.id,
      seq: row.seq,
      eventType: row.event_type,
      subjectId: row.subject_id,
      keyId: row.key_id,
      createdAt: row.created_at,
      status,
      evidence,
      payload: row.payload === null ? null : (JSON.parse(row.payload) as AuditPayload),
    });

    expectedSeq = row.seq + 1;
    expectedPrevHash = row.entry_hash;
  }

  const last = rows[rows.length - 1] as AuditRow;
  return {
    userId,
    entryCount: rows.length,
    status: firstProblemSeq === null ? 'verified' : 'broken',
    firstProblemSeq,
    entries,
    head: { seq: last.seq, entryHash: last.entry_hash },
    truncation: TRUNCATION_NOTE,
  };
}

function classify(
  row: AuditRow,
  context: {
    expectedSeq: number;
    expectedPrevHash: string;
    evidence: Evidence;
    resolveKey: (keyId: string) => KeyResolution;
  },
): EntryStatus {
  if (row.seq !== context.expectedSeq) return 'sequence_gap';
  if (!hashesEqual(row.prev_hash, context.expectedPrevHash)) return 'chain_broken';

  // A payload that vanished without being marked redacted is not a redaction.
  if (context.evidence === 'missing') return 'payload_mismatch';

  if (context.evidence === 'present') {
    let parsed: AuditPayload;
    try {
      parsed = JSON.parse(row.payload as string) as AuditPayload;
    } catch {
      return 'payload_mismatch';
    }
    if (!hashesEqual(auditPayloadHash(parsed), row.payload_hash)) return 'payload_mismatch';
  }

  if (!isHash(row.payload_hash) || !isHash(row.entry_hash)) return 'hash_mismatch';

  const recomputed = auditEntryHash({
    seq: row.seq,
    userId: row.user_id,
    eventType: row.event_type,
    subjectId: row.subject_id,
    payloadHash: row.payload_hash,
    prevHash: row.prev_hash,
    keyId: row.key_id,
    createdAt: row.created_at,
  });
  if (!hashesEqual(recomputed, row.entry_hash)) return 'hash_mismatch';

  const key = context.resolveKey(row.key_id);
  if (key.kind !== 'ok') return key.kind;

  return verifyEntrySignature(row.entry_hash, row.signature, key.publicKey)
    ? 'valid'
    : 'signature_invalid';
}
