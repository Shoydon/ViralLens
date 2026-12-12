import type { PublicUser } from '@virallens/shared';
import { getDb } from '../db/index.js';
import { newId, nowIso } from '../lib/ids.js';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  created_at: string;
}

const toPublic = (row: UserRow): PublicUser => ({
  id: row.id,
  email: row.email,
  createdAt: row.created_at,
});

export function createUser(email: string, passwordHash: string): PublicUser {
  const row: UserRow = {
    id: newId(),
    email,
    password_hash: passwordHash,
    created_at: nowIso(),
  };
  getDb()
    .prepare(
      'INSERT INTO users (id, email, password_hash, created_at) VALUES (@id, @email, @password_hash, @created_at)',
    )
    .run(row);
  return toPublic(row);
}

export function findUserByEmail(email: string): UserRow | undefined {
  return getDb().prepare('SELECT * FROM users WHERE email = ?').get(email) as UserRow | undefined;
}

export function findUserById(id: string): PublicUser | undefined {
  const row = getDb().prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  return row ? toPublic(row) : undefined;
}
