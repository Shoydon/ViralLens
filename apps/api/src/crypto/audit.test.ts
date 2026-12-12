import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createUser } from '../auth/users.repository.js';
import { config } from '../config.js';
import { closeDb, getDb } from '../db/index.js';
import {
  appendAuditEntry,
  AUDIT_EVENTS,
  listAuditEntries,
  redactSubjectPayloads,
  verifyAuditChain,
} from './audit.js';
import {
  auditEntryHash,
  auditPayloadHash,
  canonicalize,
  filenameCommitment,
  GENESIS_HASH,
  keyIdFor,
} from './hash.js';
import { loadOrCreateSigningKey, resetSigningKeyCache, signEntryHash } from './keys.js';

let alice: string;
let bob: string;

const append = (userId: string, subjectId: string | null = 'doc-1') =>
  appendAuditEntry({
    userId,
    eventType: AUDIT_EVENTS.DocumentUploaded,
    subjectId,
    payload: { filenameHash: filenameCommitment('lease.pdf'), byteSize: 1024 },
  });

const statuses = (userId: string) =>
  verifyAuditChain(userId).entries.map((entry) => entry.status);

beforeAll(() => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${config.databasePath}${suffix}`, { force: true });
  }
  fs.rmSync(config.auditKeyDir, { recursive: true, force: true });
  resetSigningKeyCache();
  getDb();
});

beforeEach(() => {
  // audit_keys is cleared too: tests below deliberately corrupt the stored
  // public key, and INSERT OR IGNORE on append would not repair an existing row.
  getDb().exec('DELETE FROM audit_log; DELETE FROM audit_keys; DELETE FROM users;');
  alice = createUser(`alice-${Math.random()}@example.com`, 'hash').id;
  bob = createUser(`bob-${Math.random()}@example.com`, 'hash').id;
});

describe('appending entries', () => {
  it('starts a chain from the genesis hash and numbers from one', () => {
    const entry = append(alice);

    expect(entry.seq).toBe(1);
    expect(entry.prevHash).toBe(GENESIS_HASH);
    expect(entry.entryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.signature.length).toBeGreaterThan(0);
  });

  it('links each entry to its predecessor', () => {
    const first = append(alice);
    const second = append(alice);

    expect(second.seq).toBe(2);
    expect(second.prevHash).toBe(first.entryHash);
  });

  it('keeps each user on an independent chain', () => {
    append(alice);
    append(alice);
    const bobFirst = append(bob);

    expect(bobFirst.seq).toBe(1);
    expect(bobFirst.prevHash).toBe(GENESIS_HASH);
    expect(listAuditEntries(alice)).toHaveLength(2);
    expect(listAuditEntries(bob)).toHaveLength(1);
  });

  it('records the signing key id alongside every entry', () => {
    const key = loadOrCreateSigningKey();
    const entry = append(alice);

    expect(entry.keyId).toBe(key.keyId);
    expect(entry.keyId).toBe(keyIdFor(key.publicKeySpki));
  });

  it('registers the public key, and never the private key, in the database', () => {
    append(alice);
    const rows = getDb().prepare('SELECT key_id, public_key FROM audit_keys').all() as {
      key_id: string;
      public_key: string;
    }[];

    expect(rows).toHaveLength(1);
    expect(rows[0]?.public_key).toBe(loadOrCreateSigningKey().publicKeyBase64);
    // Nothing anywhere in the row resembles a private key.
    expect(JSON.stringify(rows)).not.toMatch(/PRIVATE KEY/);
  });

  it('stores the payload in the canonical form that was hashed', () => {
    const payload = { b: 2, a: 1 };
    appendAuditEntry({
      userId: alice,
      eventType: AUDIT_EVENTS.DocumentIngested,
      subjectId: 'doc-1',
      payload,
    });

    const row = getDb().prepare('SELECT payload, payload_hash FROM audit_log').get() as {
      payload: string;
      payload_hash: string;
    };
    expect(row.payload).toBe(canonicalize(payload));
    expect(row.payload_hash).toBe(auditPayloadHash(payload));
  });

  it('rejects a second entry claiming an existing sequence number', () => {
    append(alice);
    const row = getDb().prepare('SELECT * FROM audit_log').get() as Record<string, unknown>;

    expect(() =>
      getDb()
        .prepare(
          `INSERT INTO audit_log (id, user_id, seq, event_type, subject_id, payload,
             payload_hash, prev_hash, entry_hash, key_id, signature, redacted_at, created_at)
           VALUES (@id, @user_id, @seq, @event_type, @subject_id, @payload, @payload_hash,
                   @prev_hash, @entry_hash, @key_id, @signature, @redacted_at, @created_at)`,
        )
        .run({ ...row, id: 'duplicate' }),
    ).toThrow(/UNIQUE/);
  });
});

describe('a healthy chain verifies', () => {
  it('reports every entry valid and exposes the head as a checkpoint', () => {
    append(alice);
    append(alice);
    const third = append(alice);

    const result = verifyAuditChain(alice);

    expect(result.status).toBe('verified');
    expect(result.entryCount).toBe(3);
    expect(result.firstProblemSeq).toBeNull();
    expect(result.entries.every((entry) => entry.status === 'valid')).toBe(true);
    expect(result.entries.every((entry) => entry.evidence === 'present')).toBe(true);
    expect(result.head).toEqual({ seq: 3, entryHash: third.entryHash });
  });

  it('reports an empty chain as empty rather than verified', () => {
    const result = verifyAuditChain(alice);
    expect(result.status).toBe('empty');
    expect(result.head).toBeNull();
  });

  it('never claims truncation is detectable', () => {
    append(alice);
    const result = verifyAuditChain(alice);

    expect(result.truncation.detectable).toBe(false);
    expect(result.truncation.note).toMatch(/cannot be detected/);
    expect(result.truncation.note).toMatch(/not that the log is complete/);
  });

  it('still verifies after the tail is dropped — the documented limitation', () => {
    append(alice);
    append(alice);
    append(alice);
    getDb().prepare('DELETE FROM audit_log WHERE user_id = ? AND seq = 3').run(alice);

    const result = verifyAuditChain(alice);

    // This is the honest outcome, and exactly why the head must be recorded
    // off-machine: nothing here can tell that entry 3 ever existed.
    expect(result.status).toBe('verified');
    expect(result.entryCount).toBe(2);
    expect(result.head?.seq).toBe(2);
  });
});

describe('tampering is detected', () => {
  it('catches an edited payload at that entry', () => {
    append(alice);
    append(alice);
    getDb()
      .prepare('UPDATE audit_log SET payload = ? WHERE user_id = ? AND seq = 1')
      .run(canonicalize({ filenameHash: filenameCommitment('other.pdf') }), alice);

    const result = verifyAuditChain(alice);
    expect(result.status).toBe('broken');
    expect(result.firstProblemSeq).toBe(1);
    expect(result.entries[0]?.status).toBe('payload_mismatch');
  });

  it('catches an edited event type, subject or timestamp', () => {
    for (const [column, value] of [
      ['event_type', AUDIT_EVENTS.DocumentDeleted],
      ['subject_id', 'doc-forged'],
      ['created_at', '2000-01-01T00:00:00.000Z'],
      ['key_id', 'ffffffffffffffff'],
    ] as const) {
      getDb().exec('DELETE FROM audit_log');
      append(alice);
      getDb()
        .prepare(`UPDATE audit_log SET ${column} = ? WHERE user_id = ? AND seq = 1`)
        .run(value, alice);

      const entry = verifyAuditChain(alice).entries[0];
      // A forged key id resolves to no key at all; the rest break the hash.
      expect(entry?.status === 'hash_mismatch' || entry?.status === 'unknown_key').toBe(true);
    }
  });

  it('catches a rewritten payload hash, because the signature no longer covers it', () => {
    append(alice);
    getDb()
      .prepare('UPDATE audit_log SET payload = ?, payload_hash = ? WHERE user_id = ? AND seq = 1')
      .run(canonicalize({ swapped: true }), auditPayloadHash({ swapped: true }), alice);

    expect(statuses(alice)).toEqual(['hash_mismatch']);
  });

  it('moves the break to the next entry when a tamper is fully re-signed', () => {
    append(alice);
    const second = append(alice);
    append(alice);

    // The strongest attacker: holds the key, edits entry 1 and re-signs it.
    const key = loadOrCreateSigningKey();
    const payload = { filenameHash: filenameCommitment('forged.pdf') };
    const payloadHash = auditPayloadHash(payload);
    const original = getDb()
      .prepare('SELECT * FROM audit_log WHERE user_id = ? AND seq = 1')
      .get(alice) as { event_type: string; subject_id: string | null; created_at: string };

    const entryHash = auditEntryHash({
      seq: 1,
      userId: alice,
      eventType: original.event_type,
      subjectId: original.subject_id,
      payloadHash,
      prevHash: GENESIS_HASH,
      keyId: key.keyId,
      createdAt: original.created_at,
    });
    getDb()
      .prepare(
        `UPDATE audit_log SET payload = ?, payload_hash = ?, entry_hash = ?, signature = ?
          WHERE user_id = ? AND seq = 1`,
      )
      .run(
        canonicalize(payload),
        payloadHash,
        entryHash,
        signEntryHash(entryHash, key),
        alice,
      );

    const result = verifyAuditChain(alice);

    // Entry 1 is internally consistent again, but entry 2 still points at the
    // hash entry 1 used to have. The break surfaces one step later.
    expect(result.entries[0]?.status).toBe('valid');
    expect(result.entries[1]?.status).toBe('chain_broken');
    expect(result.firstProblemSeq).toBe(2);
    expect(second.prevHash).not.toBe(entryHash);
  });

  it('catches a broken link when prev_hash is rewritten', () => {
    append(alice);
    append(alice);
    getDb()
      .prepare('UPDATE audit_log SET prev_hash = ? WHERE user_id = ? AND seq = 2')
      .run('c'.repeat(64), alice);

    expect(statuses(alice)).toEqual(['valid', 'chain_broken']);
  });

  it('catches a deleted entry in the middle as a sequence gap', () => {
    append(alice);
    append(alice);
    append(alice);
    getDb().prepare('DELETE FROM audit_log WHERE user_id = ? AND seq = 2').run(alice);

    const result = verifyAuditChain(alice);
    expect(result.entries.map((entry) => entry.status)).toEqual(['valid', 'sequence_gap']);
    expect(result.firstProblemSeq).toBe(3);
  });

  it('catches reordered entries', () => {
    const first = append(alice);
    const second = append(alice);

    // Swap the two sequence numbers, which is what reordering amounts to.
    getDb().transaction(() => {
      getDb().prepare('UPDATE audit_log SET seq = 99 WHERE id = ?').run(first.id);
      getDb().prepare('UPDATE audit_log SET seq = 1 WHERE id = ?').run(second.id);
      getDb().prepare('UPDATE audit_log SET seq = 2 WHERE id = ?').run(first.id);
    })();

    const result = verifyAuditChain(alice);
    expect(result.status).toBe('broken');
    // The entry now sitting at position 1 claims a genesis predecessor it never had.
    expect(result.entries[0]?.status).toBe('chain_broken');
  });

  it('catches a forged signature', () => {
    append(alice);
    const key = loadOrCreateSigningKey();
    const forged = signEntryHash('f'.repeat(64), key);
    getDb()
      .prepare('UPDATE audit_log SET signature = ? WHERE user_id = ? AND seq = 1')
      .run(forged, alice);

    expect(statuses(alice)).toEqual(['signature_invalid']);
  });

  it('catches a signature from a key that is not the recorded one', () => {
    append(alice);
    const other = crypto.generateKeyPairSync('ed25519');
    const row = getDb()
      .prepare('SELECT entry_hash FROM audit_log WHERE user_id = ?')
      .get(alice) as { entry_hash: string };
    const signature = crypto
      .sign(null, Buffer.from(row.entry_hash, 'hex'), other.privateKey)
      .toString('base64url');
    getDb().prepare('UPDATE audit_log SET signature = ? WHERE user_id = ?').run(signature, alice);

    expect(statuses(alice)).toEqual(['signature_invalid']);
  });

  it('isolates a tamper to the user whose chain was touched', () => {
    append(alice);
    append(bob);
    getDb()
      .prepare('UPDATE audit_log SET payload = ? WHERE user_id = ?')
      .run(canonicalize({ forged: true }), alice);

    expect(verifyAuditChain(alice).status).toBe('broken');
    expect(verifyAuditChain(bob).status).toBe('verified');
  });
});

describe('key resolution fails closed', () => {
  it('reports unknown_key when no public key exists in either place', () => {
    append(alice);
    getDb().exec('DELETE FROM audit_keys');
    const keyId = (
      getDb().prepare('SELECT key_id FROM audit_log').get() as { key_id: string }
    ).key_id;
    const publicPath = path.join(config.auditKeyDir, `${keyId}.pub`);
    const saved = fs.readFileSync(publicPath);
    fs.rmSync(publicPath);

    try {
      expect(statuses(alice)).toEqual(['unknown_key']);
    } finally {
      fs.writeFileSync(publicPath, saved);
    }
  });

  it('reports key_mismatch when the database copy was swapped', () => {
    append(alice);
    const otherSpki = crypto
      .generateKeyPairSync('ed25519')
      .publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    getDb()
      .prepare('UPDATE audit_keys SET public_key = ?')
      .run(otherSpki.toString('base64'));

    // Not signature_invalid: we refuse to pick a side between the two records.
    expect(statuses(alice)).toEqual(['key_mismatch']);
  });

  it('reports key_mismatch when only one of the two records has the key', () => {
    append(alice);
    const keyId = (
      getDb().prepare('SELECT key_id FROM audit_log').get() as { key_id: string }
    ).key_id;
    const publicPath = path.join(config.auditKeyDir, `${keyId}.pub`);
    const saved = fs.readFileSync(publicPath);
    fs.rmSync(publicPath);

    try {
      // The database still has it, disk does not: a disagreement, not an unknown key.
      expect(statuses(alice)).toEqual(['key_mismatch']);
    } finally {
      fs.writeFileSync(publicPath, saved);
    }
  });

  it('keeps unknown_key and key_mismatch distinct', () => {
    append(alice);
    const row = getDb()
      .prepare('SELECT * FROM audit_log WHERE user_id = ?')
      .get(alice) as {
      event_type: string;
      subject_id: string | null;
      payload_hash: string;
      created_at: string;
    };

    // key_id is hashed into the entry hash, so swapping it alone would be
    // caught as hash_mismatch first. Re-hash around an id neither record has
    // ever seen, which is the only way to reach the key-resolution step.
    const unseenKeyId = '0123456789abcdef';
    const entryHash = auditEntryHash({
      seq: 1,
      userId: alice,
      eventType: row.event_type,
      subjectId: row.subject_id,
      payloadHash: row.payload_hash,
      prevHash: GENESIS_HASH,
      keyId: unseenKeyId,
      createdAt: row.created_at,
    });
    getDb()
      .prepare('UPDATE audit_log SET key_id = ?, entry_hash = ? WHERE user_id = ?')
      .run(unseenKeyId, entryHash, alice);

    // Neither record knows this key: unknown_key, not key_mismatch, and not
    // signature_invalid — key resolution runs before signature checking.
    expect(statuses(alice)).toEqual(['unknown_key']);
  });
});

describe('redaction', () => {
  it('removes the payload while the chain still verifies', () => {
    append(alice, 'doc-1');
    append(alice, 'doc-1');
    append(alice, 'doc-2');

    const redacted = redactSubjectPayloads(alice, 'doc-1');
    expect(redacted).toBe(2);

    const result = verifyAuditChain(alice);
    expect(result.status).toBe('verified');
    expect(result.entries.map((entry) => entry.evidence)).toEqual([
      'redacted',
      'redacted',
      'present',
    ]);
    expect(result.entries[0]?.status).toBe('valid');
    expect(result.entries[0]?.payload).toBeNull();
  });

  it('keeps the payload digest so the entry hash still recomputes', () => {
    const entry = append(alice, 'doc-1');
    redactSubjectPayloads(alice, 'doc-1');

    const row = getDb().prepare('SELECT payload, payload_hash, redacted_at FROM audit_log').get() as {
      payload: string | null;
      payload_hash: string;
      redacted_at: string | null;
    };
    expect(row.payload).toBeNull();
    expect(row.payload_hash).toBe(entry.payloadHash);
    expect(row.redacted_at).not.toBeNull();
  });

  it('leaves other subjects untouched', () => {
    append(alice, 'doc-1');
    append(alice, 'doc-2');
    redactSubjectPayloads(alice, 'doc-1');

    const entries = listAuditEntries(alice);
    expect(entries[0]?.payload).toBeNull();
    expect(entries[1]?.payload).not.toBeNull();
  });

  it('can spare named entries, such as the deletion record itself', () => {
    append(alice, 'doc-1');
    const deletion = appendAuditEntry({
      userId: alice,
      eventType: AUDIT_EVENTS.DocumentDeleted,
      subjectId: 'doc-1',
      payload: { version: 1 },
    });

    redactSubjectPayloads(alice, 'doc-1', { exceptEntryIds: [deletion.id] });

    const entries = listAuditEntries(alice);
    expect(entries[0]?.payload).toBeNull();
    expect(entries[1]?.payload).toEqual({ version: 1 });
  });

  it('distinguishes a redaction from a payload that simply went missing', () => {
    append(alice, 'doc-1');
    // Payload removed without the redaction marker: not a legitimate redaction.
    getDb().prepare('UPDATE audit_log SET payload = NULL WHERE user_id = ?').run(alice);

    const result = verifyAuditChain(alice);
    expect(result.entries[0]?.evidence).toBe('missing');
    expect(result.entries[0]?.status).toBe('payload_mismatch');
  });

  it('is idempotent', () => {
    append(alice, 'doc-1');
    expect(redactSubjectPayloads(alice, 'doc-1')).toBe(1);
    expect(redactSubjectPayloads(alice, 'doc-1')).toBe(0);
    expect(verifyAuditChain(alice).status).toBe('verified');
  });
});

describe('payload hygiene', () => {
  it('records a file name as a digest, never as text', () => {
    appendAuditEntry({
      userId: alice,
      eventType: AUDIT_EVENTS.DocumentUploaded,
      subjectId: 'doc-1',
      payload: { filenameHash: filenameCommitment('acquisition-termsheet-acme.pdf') },
    });

    const stored = JSON.stringify(listAuditEntries(alice));
    expect(stored).not.toMatch(/acquisition/);
    expect(stored).toContain(filenameCommitment('acquisition-termsheet-acme.pdf'));
  });

  it('matches a digest for the same name and differs for another', () => {
    expect(filenameCommitment('lease.pdf')).toBe(filenameCommitment(' lease.pdf '));
    expect(filenameCommitment('lease.pdf')).not.toBe(filenameCommitment('lease2.pdf'));
  });
});
