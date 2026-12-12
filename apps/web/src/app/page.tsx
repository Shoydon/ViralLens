'use client';

import { useCallback, useEffect, useState } from 'react';
import type { PublicUser } from '@virallens/shared';
import { api } from '@/lib/api';
import { AuthScreen } from '@/components/auth-screen';
import { Workspace } from '@/components/workspace';

export default function HomePage() {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    api
      .me()
      .then(({ user: found }) => setUser(found))
      .catch(() => setUser(null))
      .finally(() => setChecking(false));
  }, []);

  const signOut = useCallback(async () => {
    await api.logout().catch(() => undefined);
    setUser(null);
  }, []);

  if (checking) {
    return (
      <main className="grid min-h-dvh place-items-center">
        <p className="animate-pulse-soft text-sm text-muted">Loading…</p>
      </main>
    );
  }

  return user ? (
    <Workspace user={user} onSignOut={signOut} />
  ) : (
    <AuthScreen onAuthenticated={setUser} />
  );
}
