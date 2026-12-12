import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { credentialsSchema } from '@virallens/shared';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { clearSessionCookie, setSessionCookie } from '../auth/session.js';
import { requireUser, userIdOf } from '../auth/middleware.js';
import { createUser, findUserByEmail, findUserById } from '../auth/users.repository.js';
import { asyncHandler } from '../lib/async-handler.js';
import { badRequest, conflict, unauthorized } from '../lib/errors.js';

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Try again in a few minutes.' },
});

export const authRouter = Router();

authRouter.post(
  '/signup',
  limiter,
  asyncHandler(async (req, res) => {
    const parsed = credentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid details', parsed.error.flatten());
    }
    const { email, password } = parsed.data;
    if (findUserByEmail(email)) throw conflict('An account with that email already exists');

    const user = createUser(email, await hashPassword(password));
    setSessionCookie(res, user.id);
    res.status(201).json({ user });
  }),
);

authRouter.post(
  '/login',
  limiter,
  asyncHandler(async (req, res) => {
    const parsed = credentialsSchema.safeParse(req.body);
    if (!parsed.success) throw unauthorized('Incorrect email or password');

    const row = findUserByEmail(parsed.data.email);
    // Same message either way: do not reveal which accounts exist.
    if (!row || !(await verifyPassword(row.password_hash, parsed.data.password))) {
      throw unauthorized('Incorrect email or password');
    }

    setSessionCookie(res, row.id);
    res.json({ user: { id: row.id, email: row.email, createdAt: row.created_at } });
  }),
);

authRouter.post('/logout', (_req, res) => {
  clearSessionCookie(res);
  res.status(204).end();
});

authRouter.get('/me', requireUser, (req, res) => {
  const user = findUserById(userIdOf(req));
  if (!user) throw unauthorized();
  res.json({ user });
});
