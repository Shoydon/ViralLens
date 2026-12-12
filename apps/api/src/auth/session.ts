import crypto from 'node:crypto';
import type { CookieOptions, Response } from 'express';
import { config } from '../config.js';

export const SESSION_COOKIE = 'vl_session';

const sign = (payload: string): string =>
  crypto.createHmac('sha256', config.sessionSecret).update(payload).digest('base64url');

/**
 * Stateless signed session: `<userId>.<expiryMs>.<hmac>`. There is no session
 * table, so signing out clears the cookie rather than revoking server-side.
 * Acceptable for a single-tenant local deployment; see README trade-offs.
 */
export function createSessionToken(userId: string): string {
  const expiresAt = Date.now() + config.sessionTtlMs;
  const payload = `${userId}.${expiresAt}`;
  return `${payload}.${sign(payload)}`;
}

export function readSessionToken(token: string | undefined): { userId: string } | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [userId, expiresAtRaw, signature] = parts as [string, string, string];
  const payload = `${userId}.${expiresAtRaw}`;
  const expected = sign(payload);
  if (
    signature.length !== expected.length ||
    !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  ) {
    return null;
  }
  const expiresAt = Number(expiresAtRaw);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return null;
  return { userId };
}

const cookieOptions = (): CookieOptions => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: config.isProduction,
  path: '/',
  maxAge: config.sessionTtlMs,
});

export const setSessionCookie = (res: Response, userId: string): void => {
  res.cookie(SESSION_COOKIE, createSessionToken(userId), cookieOptions());
};

export const clearSessionCookie = (res: Response): void => {
  res.clearCookie(SESSION_COOKIE, { ...cookieOptions(), maxAge: undefined });
};
