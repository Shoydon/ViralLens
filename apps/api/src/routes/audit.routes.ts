import { Router } from 'express';
import { requireUser, userIdOf } from '../auth/middleware.js';
import { listAuditEntries, verifyAuditChain } from '../crypto/audit.js';

export const auditRouter = Router();
auditRouter.use(requireUser);

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

/**
 * Clamps the page size into [1, MAX_LIMIT].
 *
 * The lower bound matters as much as the upper one: SQLite treats a negative
 * LIMIT as "no limit", so passing `?limit=-1` would otherwise return the whole
 * chain and walk straight past the maximum. Anything not a usable positive
 * number falls back to the default rather than being passed through.
 */
export function auditLimitOf(raw: unknown): number {
  const parsed = Math.floor(Number(Array.isArray(raw) ? raw[0] : raw));
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_LIMIT;
  return Math.min(parsed, MAX_LIMIT);
}

/** A user's own chain, newest-last. Payloads carry digests, never content. */
auditRouter.get('/', (req, res) => {
  const userId = userIdOf(req);
  const subjectId = typeof req.query.subjectId === 'string' ? req.query.subjectId : undefined;
  const limit = auditLimitOf(req.query.limit);

  res.json({
    entries: listAuditEntries(userId, { ...(subjectId ? { subjectId } : {}), limit }),
  });
});

/**
 * Re-derives every hash and signature in the caller's chain. The response
 * includes the `truncation` note verbatim: a verified chain means no entry was
 * edited, not that none was removed from the end.
 */
auditRouter.get('/verify', (req, res) => {
  res.json(verifyAuditChain(userIdOf(req)));
});
