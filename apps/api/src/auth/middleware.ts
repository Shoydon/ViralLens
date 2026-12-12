import type { NextFunction, Request, Response } from 'express';
import { unauthorized } from '../lib/errors.js';
import { findUserById } from './users.repository.js';
import { SESSION_COOKIE, readSessionToken } from './session.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

/**
 * The only place a request becomes associated with a user. Every data-access
 * function downstream takes that userId as an explicit argument, so there is
 * no ambient "current user" that could leak between requests.
 */
export function requireUser(req: Request, _res: Response, next: NextFunction): void {
  const session = readSessionToken(req.cookies?.[SESSION_COOKIE] as string | undefined);
  if (!session) return next(unauthorized());
  const user = findUserById(session.userId);
  if (!user) return next(unauthorized());
  req.userId = user.id;
  next();
}

/** Throws rather than returning undefined, so a missing guard fails closed. */
export function userIdOf(req: Request): string {
  if (!req.userId) throw unauthorized();
  return req.userId;
}
