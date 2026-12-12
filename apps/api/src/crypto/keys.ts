import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { assertHash, keyIdFor, type Hex } from './hash.js';

/**
 * Ed25519 signing keys for the audit chain.
 *
 * The private key never goes into SQLite: a key stored in the database it is
 * meant to protect secures nothing, since anyone who can rewrite entries can
 * also read the key and re-sign them. It lives in a file outside the database
 * (or arrives as an injected PEM), and only the public half is recorded in
 * `audit_keys`.
 *
 * No cryptographic primitives are defined here — key identifiers come from
 * `keyIdFor` in hash.ts, and the signature covers the already domain-separated
 * `entry_hash`.
 */

export class KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyError';
  }
}

export interface SigningKey {
  keyId: string;
  /** SPKI DER bytes of the public half. */
  publicKeySpki: Buffer;
  publicKeyBase64: string;
  privateKey: crypto.KeyObject;
  source: 'env' | 'file' | 'generated';
  /**
   * Set when the platform could not enforce owner-only access. The key is
   * still used — refusing to start would be worse — but the condition is
   * reported rather than papered over, and permissions are never loosened to
   * make the check pass.
   */
  permissionWarning: string | null;
}

const ACTIVE_POINTER = 'active';
const PRIVATE_MODE = 0o600;
const DIR_MODE = 0o700;

let cached: SigningKey | null = null;

const spkiOf = (publicKey: crypto.KeyObject): Buffer =>
  publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

const publicFromPrivate = (privateKey: crypto.KeyObject): Buffer =>
  spkiOf(crypto.createPublicKey(privateKey));

/** Writes only if the path does not exist. Returns false when it already did. */
function writeIfAbsent(filePath: string, contents: string): boolean {
  try {
    fs.writeFileSync(filePath, contents, { flag: 'wx', mode: PRIVATE_MODE });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * Checks that group and world have no access. On Windows the POSIX mode bits
 * are not meaningful, so this reports the limitation instead of pretending the
 * check passed — and instead of relaxing the mode until it does.
 */
function permissionWarningFor(dir: string, keyPath: string): string | null {
  if (process.platform === 'win32') {
    return 'Running on Windows: POSIX file modes are not enforced, so owner-only access to the audit key cannot be verified. Restrict access with an ACL on the key directory.';
  }
  try {
    const keyMode = fs.statSync(keyPath).mode & 0o777;
    const dirMode = fs.statSync(dir).mode & 0o777;
    const problems: string[] = [];
    if ((keyMode & 0o077) !== 0) {
      problems.push(`key file mode is ${keyMode.toString(8)}, expected 600`);
    }
    if ((dirMode & 0o077) !== 0) {
      problems.push(`key directory mode is ${dirMode.toString(8)}, expected 700`);
    }
    return problems.length > 0
      ? `Audit signing key is readable beyond its owner (${problems.join('; ')}). Fix the permissions; they are deliberately not changed automatically.`
      : null;
  } catch {
    return 'Could not read the audit key permissions to verify owner-only access.';
  }
}

function fromPem(pem: string, source: 'env' | 'file'): SigningKey {
  let privateKey: crypto.KeyObject;
  try {
    privateKey = crypto.createPrivateKey(pem);
  } catch (error) {
    throw new KeyError(
      `Could not read the audit signing key: ${error instanceof Error ? error.message : 'invalid PEM'}`,
    );
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new KeyError(
      `Audit signing key must be Ed25519, got ${privateKey.asymmetricKeyType ?? 'unknown'}`,
    );
  }

  const publicKeySpki = publicFromPrivate(privateKey);
  return {
    keyId: keyIdFor(publicKeySpki),
    publicKeySpki,
    publicKeyBase64: publicKeySpki.toString('base64'),
    privateKey,
    source,
    permissionWarning: null,
  };
}

/**
 * Resolves the active signing key, generating one on first use.
 *
 * Generation is race-safe. The key id is derived from the key itself, so two
 * processes generating simultaneously write to different filenames and neither
 * can clobber the other. Which one becomes active is then settled by an
 * exclusive create of the `active` pointer: the loser reads the winner's id,
 * removes the key it just generated, and loads the winner's. No existing key
 * is ever overwritten or replaced.
 */
export function loadOrCreateSigningKey(dir: string = config.auditKeyDir): SigningKey {
  if (cached) return cached;

  if (config.auditPrivateKeyPem.trim().length > 0) {
    cached = fromPem(config.auditPrivateKeyPem, 'env');
    return cached;
  }

  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });

  const existingId = readActiveKeyId(dir);
  if (existingId) {
    cached = loadKeyFromDir(dir, existingId);
    return cached;
  }

  const generated = crypto.generateKeyPairSync('ed25519');
  const publicKeySpki = spkiOf(generated.publicKey);
  const keyId = keyIdFor(publicKeySpki);
  const privatePath = path.join(dir, `${keyId}.key`);
  const publicPath = path.join(dir, `${keyId}.pub`);

  writeIfAbsent(
    privatePath,
    generated.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  );
  writeIfAbsent(publicPath, publicKeySpki.toString('base64'));

  const wonTheRace = writeIfAbsent(path.join(dir, ACTIVE_POINTER), keyId);
  if (!wonTheRace) {
    const winner = readActiveKeyId(dir);
    if (winner && winner !== keyId) {
      // Another process got there first. Remove the key we just made rather
      // than leaving an unreferenced private key on disk.
      fs.rmSync(privatePath, { force: true });
      fs.rmSync(publicPath, { force: true });
      cached = loadKeyFromDir(dir, winner);
      return cached;
    }
  }

  cached = {
    keyId,
    publicKeySpki,
    publicKeyBase64: publicKeySpki.toString('base64'),
    privateKey: generated.privateKey,
    source: 'generated',
    permissionWarning: permissionWarningFor(dir, privatePath),
  };
  return cached;
}

function readActiveKeyId(dir: string): string | null {
  try {
    const value = fs.readFileSync(path.join(dir, ACTIVE_POINTER), 'utf8').trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function loadKeyFromDir(dir: string, keyId: string): SigningKey {
  const privatePath = path.join(dir, `${keyId}.key`);
  let pem: string;
  try {
    pem = fs.readFileSync(privatePath, 'utf8');
  } catch {
    throw new KeyError(
      `The active audit key "${keyId}" is referenced but missing from ${dir}. Restore it, or remove the "active" pointer to start a new chain segment with a new key.`,
    );
  }

  const key = fromPem(pem, 'file');
  if (key.keyId !== keyId) {
    throw new KeyError(
      `Audit key file ${privatePath} holds key ${key.keyId}, not the ${keyId} it is named for.`,
    );
  }

  // If a public half is on disk, it must agree with the private one.
  const onDisk = readPublicKeyFromDisk(keyId, dir);
  if (onDisk && !onDisk.equals(key.publicKeySpki)) {
    throw new KeyError(
      `Audit key ${keyId} has a public half on disk that does not match its private key.`,
    );
  }

  return { ...key, permissionWarning: permissionWarningFor(dir, privatePath) };
}

export function readPublicKeyFromDisk(
  keyId: string,
  dir: string = config.auditKeyDir,
): Buffer | null {
  try {
    const base64 = fs.readFileSync(path.join(dir, `${keyId}.pub`), 'utf8').trim();
    return base64.length > 0 ? Buffer.from(base64, 'base64') : null;
  } catch {
    return null;
  }
}

/** Signs the 32 bytes of an entry hash, which is already domain-separated. */
export function signEntryHash(entryHash: Hex, key: SigningKey): string {
  const message = Buffer.from(assertHash(entryHash, 'entry hash'), 'hex');
  return crypto.sign(null, message, key.privateKey).toString('base64url');
}

/** False on any malformed input, so verification never throws at a caller. */
export function verifyEntrySignature(
  entryHash: unknown,
  signatureBase64Url: unknown,
  publicKeySpki: Buffer,
): boolean {
  try {
    const message = Buffer.from(assertHash(entryHash, 'entry hash'), 'hex');
    const signature = Buffer.from(String(signatureBase64Url), 'base64url');
    if (signature.byteLength !== 64) return false;
    const publicKey = crypto.createPublicKey({
      key: publicKeySpki,
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(null, message, publicKey, signature);
  } catch {
    return false;
  }
}

/** Test seam: forget the resolved key so a different directory can be used. */
export function resetSigningKeyCache(): void {
  cached = null;
}
