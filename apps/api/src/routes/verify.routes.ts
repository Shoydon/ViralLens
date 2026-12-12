import { Router } from 'express';
import { verifyCitationSchema } from '@virallens/shared';
import { requireUser, userIdOf } from '../auth/middleware.js';
import { proofForChunk } from '../crypto/provenance.js';
import { badRequest } from '../lib/errors.js';

export const verifyRouter = Router();
verifyRouter.use(requireUser);

/**
 * Re-verifies one citation against the database as it stands now, and returns
 * the proof path so the result can be replayed rather than trusted.
 *
 * Takes only a chunk id: the server derives the proof, the root and the
 * binding itself. Accepting a caller-supplied proof would invite the whole
 * class of attacks where a valid proof from one document is presented for
 * another, so that input simply does not exist.
 *
 * A stored attestation on an old message says what was true when the answer
 * was written. This endpoint is what says what is true now.
 */
verifyRouter.post('/citation', (req, res) => {
  const parsed = verifyCitationSchema.safeParse(req.body);
  if (!parsed.success) throw badRequest('Provide the chunkId of the citation to verify');

  res.json(
    proofForChunk(userIdOf(req), parsed.data.chunkId, {
      includeLeaf: parsed.data.includeLeaf ?? false,
    }),
  );
});
