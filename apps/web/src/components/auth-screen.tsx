'use client';

import { useState } from 'react';
import type { PublicUser } from '@virallens/shared';
import { api, ApiError } from '@/lib/api';

type Mode = 'signin' | 'signup';

export function AuthScreen({ onAuthenticated }: { onAuthenticated: (user: PublicUser) => void }) {
  const [mode, setMode] = useState<Mode>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { user } =
        mode === 'signup' ? await api.signup(email, password) : await api.login(email, password);
      onAuthenticated(user);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Could not reach the server');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-dvh lg:grid-cols-[1.1fr_1fr]">
      <section className="hidden flex-col justify-between border-r border-line bg-surface p-12 lg:flex">
        <div className="flex items-center gap-2.5">
          <Logo />
          <span className="text-sm font-semibold tracking-tight">ViralLens</span>
        </div>

        <div className="max-w-md">
          <h1 className="text-4xl font-semibold leading-[1.1] tracking-tight">
            Ask your documents.
            <br />
            <span className="text-muted">Check every answer.</span>
          </h1>
          <p className="mt-5 text-[15px] leading-relaxed text-muted">
            Upload contracts, policies, manuals and reports. Ask in plain language. Every claim
            comes back with the document and page it came from, so you can verify it before you
            act on it.
          </p>

          <ul className="mt-9 space-y-3.5 text-sm">
            {[
              ['Grounded, or nothing', 'If your documents do not answer it, you are told so.'],
              ['Newest version wins', 'Re-upload a document and the old one stops answering.'],
              ['Yours alone', 'Files stay on this machine, scoped to your account.'],
            ].map(([title, detail]) => (
              <li key={title} className="flex gap-3">
                <Check />
                <span>
                  <strong className="font-medium">{title}.</strong>{' '}
                  <span className="text-muted">{detail}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>

        <p className="text-xs text-muted">Local deployment. Nothing is uploaded to a third party.</p>
      </section>

      <section className="flex items-center justify-center p-6 sm:p-12">
        <form onSubmit={submit} className="w-full max-w-sm">
          <div className="mb-8 flex items-center gap-2.5 lg:hidden">
            <Logo />
            <span className="text-sm font-semibold tracking-tight">ViralLens</span>
          </div>

          <h2 className="text-2xl font-semibold tracking-tight">
            {mode === 'signup' ? 'Create your account' : 'Welcome back'}
          </h2>
          <p className="mt-1.5 text-sm text-muted">
            {mode === 'signup'
              ? 'Your documents are visible only to you.'
              : 'Sign in to your document library.'}
          </p>

          <label className="mt-7 block text-sm font-medium" htmlFor="email">
            Email
          </label>
          <input
            id="email"
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2.5 text-sm outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20"
            placeholder="you@company.com"
          />

          <label className="mt-4 block text-sm font-medium" htmlFor="password">
            Password
          </label>
          <input
            id="password"
            type="password"
            required
            minLength={10}
            autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2.5 text-sm outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20"
            placeholder={mode === 'signup' ? 'At least 10 characters' : '••••••••••'}
          />

          {error ? (
            <p role="alert" className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={busy}
            className="mt-6 w-full rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-60"
          >
            {busy ? 'Working…' : mode === 'signup' ? 'Create account' : 'Sign in'}
          </button>

          <p className="mt-5 text-center text-sm text-muted">
            {mode === 'signup' ? 'Already have an account?' : 'No account yet?'}{' '}
            <button
              type="button"
              onClick={() => {
                setMode(mode === 'signup' ? 'signin' : 'signup');
                setError(null);
              }}
              className="font-medium text-accent underline-offset-4 hover:underline"
            >
              {mode === 'signup' ? 'Sign in' : 'Create one'}
            </button>
          </p>
        </form>
      </section>
    </main>
  );
}

const Logo = () => (
  <span className="grid size-7 place-items-center rounded-md bg-accent text-white">
    <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M4 4h10l6 6v10H4z" strokeLinejoin="round" />
      <path d="M14 4v6h6" strokeLinejoin="round" />
    </svg>
  </span>
);

const Check = () => (
  <svg
    viewBox="0 0 24 24"
    className="mt-0.5 size-4 shrink-0 text-accent"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.5"
  >
    <path d="m5 13 4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
