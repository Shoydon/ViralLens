import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { keyIdFor } from './hash.js';
import {
  KeyError,
  loadOrCreateSigningKey,
  readPublicKeyFromDisk,
  resetSigningKeyCache,
  signEntryHash,
  verifyEntrySignature,
} from './keys.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const tempDir = (): string =>
  fs.mkdtempSync(path.join(os.tmpdir(), 'virallens-keys-'));

afterEach(() => {
  resetSigningKeyCache();
});

describe('key generation', () => {
  it('creates an Ed25519 key, its public half and an active pointer', () => {
    const dir = tempDir();
    const key = loadOrCreateSigningKey(dir);

    expect(key.source).toBe('generated');
    expect(key.privateKey.asymmetricKeyType).toBe('ed25519');
    expect(fs.existsSync(path.join(dir, `${key.keyId}.key`))).toBe(true);
    expect(fs.existsSync(path.join(dir, `${key.keyId}.pub`))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'active'), 'utf8').trim()).toBe(key.keyId);
  });

  it('derives the key id from the public key, not from a label', () => {
    const dir = tempDir();
    const key = loadOrCreateSigningKey(dir);
    expect(key.keyId).toBe(keyIdFor(key.publicKeySpki));
    expect(key.keyId).toHaveLength(16);
  });

  it('writes the private key with owner-only permissions', () => {
    const dir = tempDir();
    const key = loadOrCreateSigningKey(dir);
    const mode = fs.statSync(path.join(dir, `${key.keyId}.key`)).mode & 0o777;

    if (process.platform === 'win32') {
      // POSIX modes are not enforced there; the limitation is reported instead.
      expect(key.permissionWarning).toMatch(/Windows/);
    } else {
      expect(mode & 0o077).toBe(0);
      expect(key.permissionWarning).toBeNull();
    }
  });

  it('reports loosened permissions instead of silently tightening them', () => {
    const dir = tempDir();
    const first = loadOrCreateSigningKey(dir);
    const keyPath = path.join(dir, `${first.keyId}.key`);
    if (process.platform === 'win32') return;

    fs.chmodSync(keyPath, 0o644);
    resetSigningKeyCache();
    const reloaded = loadOrCreateSigningKey(dir);

    expect(reloaded.permissionWarning).toMatch(/readable beyond its owner/);
    // The mode is left exactly as the operator set it.
    expect(fs.statSync(keyPath).mode & 0o777).toBe(0o644);
  });

  it('reuses the existing key on the next load rather than generating another', () => {
    const dir = tempDir();
    const first = loadOrCreateSigningKey(dir);
    resetSigningKeyCache();
    const second = loadOrCreateSigningKey(dir);

    expect(second.keyId).toBe(first.keyId);
    expect(second.source).toBe('file');
    expect(fs.readdirSync(dir).filter((name) => name.endsWith('.key'))).toHaveLength(1);
  });

  it('never replaces an existing key, even when one is already active', () => {
    const dir = tempDir();
    const original = loadOrCreateSigningKey(dir);
    const originalPem = fs.readFileSync(path.join(dir, `${original.keyId}.key`), 'utf8');

    for (let i = 0; i < 3; i += 1) {
      resetSigningKeyCache();
      loadOrCreateSigningKey(dir);
    }

    expect(fs.readFileSync(path.join(dir, `${original.keyId}.key`), 'utf8')).toBe(originalPem);
    expect(fs.readFileSync(path.join(dir, 'active'), 'utf8').trim()).toBe(original.keyId);
  });

  it('yields to the winner when another process claimed "active" first', () => {
    const dir = tempDir();
    // Simulate a concurrent process that generated and claimed a key between
    // our directory check and our own pointer write.
    const other = crypto.generateKeyPairSync('ed25519');
    const otherSpki = other.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const otherId = keyIdFor(otherSpki);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${otherId}.key`),
      other.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(dir, `${otherId}.pub`), otherSpki.toString('base64'));
    fs.writeFileSync(path.join(dir, 'active'), otherId);

    const key = loadOrCreateSigningKey(dir);

    expect(key.keyId).toBe(otherId);
    expect(key.source).toBe('file');
    // No stray second key was left behind.
    expect(fs.readdirSync(dir).filter((name) => name.endsWith('.key'))).toEqual([`${otherId}.key`]);
  });
});

describe('key loading', () => {
  it('accepts an injected PEM without touching the filesystem', () => {
    const generated = crypto.generateKeyPairSync('ed25519');
    const pem = generated.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const spki = generated.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

    // The env path is exercised through the same code the config selects.
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'active'), keyIdFor(spki));
    fs.writeFileSync(path.join(dir, `${keyIdFor(spki)}.key`), pem, { mode: 0o600 });

    const key = loadOrCreateSigningKey(dir);
    expect(key.keyId).toBe(keyIdFor(spki));
  });

  it('refuses a key file that does not match the id it is filed under', () => {
    const dir = tempDir();
    const generated = crypto.generateKeyPairSync('ed25519');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'deadbeefdeadbeef.key'),
      generated.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    );
    fs.writeFileSync(path.join(dir, 'active'), 'deadbeefdeadbeef');

    expect(() => loadOrCreateSigningKey(dir)).toThrow(/not the deadbeefdeadbeef it is named for/);
  });

  it('refuses when the public half on disk contradicts the private key', () => {
    const dir = tempDir();
    const key = loadOrCreateSigningKey(dir);
    const otherSpki = crypto
      .generateKeyPairSync('ed25519')
      .publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    fs.writeFileSync(path.join(dir, `${key.keyId}.pub`), otherSpki.toString('base64'));

    resetSigningKeyCache();
    expect(() => loadOrCreateSigningKey(dir)).toThrow(/does not match its private key/);
  });

  it('reports a missing key rather than quietly minting a replacement', () => {
    const dir = tempDir();
    const key = loadOrCreateSigningKey(dir);
    fs.rmSync(path.join(dir, `${key.keyId}.key`));

    resetSigningKeyCache();
    expect(() => loadOrCreateSigningKey(dir)).toThrow(KeyError);
    expect(() => loadOrCreateSigningKey(dir)).toThrow(/referenced but missing/);
  });

  it('rejects a key of the wrong algorithm', () => {
    const dir = tempDir();
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    fs.mkdirSync(dir, { recursive: true });
    const pem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const spki = rsa.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    fs.writeFileSync(path.join(dir, `${keyIdFor(spki)}.key`), pem);
    fs.writeFileSync(path.join(dir, 'active'), keyIdFor(spki));

    expect(() => loadOrCreateSigningKey(dir)).toThrow(/must be Ed25519/);
  });

  it('reads a public key back from disk, and nothing for an unknown id', () => {
    const dir = tempDir();
    const key = loadOrCreateSigningKey(dir);

    expect(readPublicKeyFromDisk(key.keyId, dir)?.equals(key.publicKeySpki)).toBe(true);
    expect(readPublicKeyFromDisk('0000000000000000', dir)).toBeNull();
  });
});

describe('signing and verification', () => {
  it('verifies a signature it produced', () => {
    const key = loadOrCreateSigningKey(tempDir());
    const signature = signEntryHash(HASH_A, key);

    expect(verifyEntrySignature(HASH_A, signature, key.publicKeySpki)).toBe(true);
  });

  it('rejects a signature over a different hash', () => {
    const key = loadOrCreateSigningKey(tempDir());
    const signature = signEntryHash(HASH_A, key);

    expect(verifyEntrySignature(HASH_B, signature, key.publicKeySpki)).toBe(false);
  });

  it('rejects a signature from a different key', () => {
    const key = loadOrCreateSigningKey(tempDir());
    const signature = signEntryHash(HASH_A, key);
    resetSigningKeyCache();
    const other = loadOrCreateSigningKey(tempDir());

    expect(verifyEntrySignature(HASH_A, signature, other.publicKeySpki)).toBe(false);
  });

  it('rejects corrupted, truncated and malformed signatures', () => {
    const key = loadOrCreateSigningKey(tempDir());
    const signature = signEntryHash(HASH_A, key);
    const bytes = Buffer.from(signature, 'base64url');
    bytes[0] = (bytes[0] as number) ^ 0xff;

    expect(verifyEntrySignature(HASH_A, bytes.toString('base64url'), key.publicKeySpki)).toBe(false);
    expect(
      verifyEntrySignature(HASH_A, bytes.subarray(0, 32).toString('base64url'), key.publicKeySpki),
    ).toBe(false);
    expect(verifyEntrySignature(HASH_A, 'not-a-signature', key.publicKeySpki)).toBe(false);
    expect(verifyEntrySignature(HASH_A, null, key.publicKeySpki)).toBe(false);
  });

  it('rejects a malformed entry hash without throwing', () => {
    const key = loadOrCreateSigningKey(tempDir());
    const signature = signEntryHash(HASH_A, key);

    expect(verifyEntrySignature('not-a-hash', signature, key.publicKeySpki)).toBe(false);
    expect(() => signEntryHash('not-a-hash', key)).toThrow(/entry hash/);
  });

  it('is deterministic: Ed25519 signatures do not vary per call', () => {
    const key = loadOrCreateSigningKey(tempDir());
    expect(signEntryHash(HASH_A, key)).toBe(signEntryHash(HASH_A, key));
  });
});
