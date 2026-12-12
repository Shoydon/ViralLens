'use client';

import { useEffect, useState } from 'react';
import type { Citation, CitationProofResponse } from '@virallens/shared';
import { api, ApiError } from '@/lib/api';
import { IntegrityLine, VersionLine } from '@/components/integrity';

/**
 * Shows the exact excerpt an answer was built from, links to the original
 * file at that page, and lets the reader re-check the excerpt against what was
 * recorded when the document was processed.
 *
 * The stored quote is rendered verbatim — no reflowing, no tidying — because
 * the reason to open this panel is to check the answer against the source
 * rather than to read a nicer version of it. It is the opening of the excerpt
 * rather than all of it: the server stores a bounded quote per citation, and
 * the full text is fetched on request through `includeLeaf`.
 */
export function SourceDrawer({
  citation,
  onClose,
}: {
  citation: Citation | null;
  onClose: () => void;
}) {
  const [fresh, setFresh] = useState<CitationProofResponse | null>(null);
  const [checking, setChecking] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [includeLeaf, setIncludeLeaf] = useState(false);

  const chunkId = citation?.chunkId ?? null;

  // A new citation starts from its stored attestation, and the excerpt opt-in
  // never carries over from the last one.
  useEffect(() => {
    setFresh(null);
    setChecking(false);
    setRequestError(null);
    setIncludeLeaf(false);
  }, [chunkId]);

  useEffect(() => {
    if (!citation) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [citation, onClose]);

  if (!citation) return null;

  const pages =
    citation.pageStart === citation.pageEnd
      ? `Page ${citation.pageStart}`
      : `Pages ${citation.pageStart}–${citation.pageEnd}`;

  const attestation = fresh?.attestation ?? citation.attestation;
  const binding = fresh?.binding ?? citation.binding ?? null;
  const proof = fresh?.proof ?? null;

  async function verifyNow() {
    if (!chunkId) return;
    setChecking(true);
    setRequestError(null);
    try {
      setFresh(await api.verifyCitation(chunkId, includeLeaf));
    } catch (cause) {
      // A network or server error is not a verification result. It is reported
      // as its own condition and never shown as a failed check.
      setRequestError(
        cause instanceof ApiError
          ? `Could not reach the server (${cause.status}). This is a connection problem, not a result.`
          : 'Could not reach the server. This is a connection problem, not a result.',
      );
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true">
      <button
        type="button"
        aria-label="Close source"
        onClick={onClose}
        className="absolute inset-0 bg-black/30"
      />

      <aside className="relative flex h-full w-full max-w-md flex-col border-l border-line bg-surface shadow-xl">
        <header className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">
              <span className="grid size-4 place-items-center rounded bg-accent-soft text-accent">
                {citation.marker}
              </span>
              Source
            </p>
            <h2 className="mt-1 truncate text-sm font-medium" title={citation.documentFilename}>
              {citation.documentFilename}
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              Version {citation.documentVersion} · {pages}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="grid size-7 shrink-0 place-items-center rounded-md border border-line transition hover:bg-canvas"
          >
            <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M6 6l12 12M18 6 6 18" strokeLinecap="round" />
            </svg>
          </button>
        </header>

        <div className="flex-1 overflow-y-auto scroll-slim px-4 py-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">
            Excerpt used
          </p>
          <blockquote className="mt-2 whitespace-pre-wrap rounded-xl border border-line bg-canvas p-3 font-mono text-[12px] leading-relaxed">
            {citation.quote}
          </blockquote>

          {/*
            The stored quote is the opening of the excerpt, not all of it: the
            model received the whole excerpt, which is longer. Claiming this is
            the complete text would overstate what the reader can see here, so
            it points at the checkbox below, which returns the full text.
          */}
          <p className="mt-3 text-[11px] leading-snug text-muted">
            This is the opening of the excerpt, shown exactly as it was extracted — the model was
            given the whole excerpt, which is longer than this. Tick “Include the excerpt text”
            below and verify to read all of it. Tables are rendered as{' '}
            <code className="font-mono">a | b | c</code> rows.
          </p>

          <section className="mt-6 border-t border-line pt-4" aria-labelledby="integrity-heading">
            <h3
              id="integrity-heading"
              className="text-[11px] font-semibold uppercase tracking-wider text-muted"
            >
              Integrity
            </h3>

            <div className="mt-2 space-y-1.5">
              <IntegrityLine
                attestation={attestation}
                freshness={fresh ? 'fresh' : 'stored'}
              />
              <VersionLine version={citation.documentVersion} attestation={attestation} />
              {attestation ? (
                <p className="text-xs leading-relaxed text-muted">{attestation.note}</p>
              ) : null}
            </div>

            {attestation ? <CoverageList attestation={attestation} /> : null}

            <div className="mt-4 space-y-2">
              <label className="flex items-start gap-2 text-[11px] leading-snug text-muted">
                <input
                  type="checkbox"
                  checked={includeLeaf}
                  onChange={(event) => setIncludeLeaf(event.target.checked)}
                  className="mt-0.5 size-3.5 shrink-0 accent-[var(--color-accent)]"
                />
                <span>
                  Include the excerpt text in the response, so the check can be repeated offline.
                  Off by default.
                </span>
              </label>

              <button
                type="button"
                onClick={() => void verifyNow()}
                disabled={checking}
                className="w-full rounded-lg border border-line px-3 py-2 text-xs font-medium transition hover:border-accent hover:bg-accent-soft disabled:opacity-60"
              >
                {checking ? 'Checking…' : 'Verify now'}
              </button>

              <p className="text-[11px] leading-snug text-muted">
                The line above records an earlier check. Verifying re-reads the document as it
                stands now.
              </p>

              {requestError ? (
                <p role="alert" className="rounded-lg bg-warn/10 px-2 py-1.5 text-[11px] text-warn">
                  {requestError}
                </p>
              ) : null}
            </div>

            {proof && binding ? <ProofDetails binding={binding} proof={proof} /> : null}

            {fresh?.leaf ? (
              <div className="mt-4">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                  Excerpt text as hashed
                </p>
                <pre className="mt-1.5 max-h-48 overflow-auto scroll-slim whitespace-pre-wrap rounded-lg border border-line bg-canvas p-2 font-mono text-[11px] leading-relaxed">
                  {fresh.leaf.content}
                </pre>
                <p className="mt-1 text-[11px] text-muted">
                  Position {fresh.leaf.ordinal}, pages {fresh.leaf.pageStart}–{fresh.leaf.pageEnd}
                  {fresh.leaf.heading ? `, under “${fresh.leaf.heading}”` : ''}. These exact values
                  are what the excerpt digest is computed from.
                </p>
              </div>
            ) : null}
          </section>
        </div>

        <footer className="shrink-0 border-t border-line px-4 py-3">
          <a
            href={`/api/documents/${citation.documentId}/file#page=${citation.pageStart}`}
            target="_blank"
            rel="noreferrer"
            className="flex items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-sm font-medium text-white transition hover:opacity-90"
          >
            Open original at {pages.toLowerCase()}
            <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M7 17 17 7m0 0H9m8 0v8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </a>
          <p className="mt-2 text-center text-[11px] text-muted">
            Opens from this machine. Page anchors depend on your PDF viewer.
          </p>
        </footer>
      </aside>
    </div>
  );
}

/**
 * What the check does and does not establish, driven by the fields the API
 * returns rather than by fixed prose — the last two are always false, and
 * saying so plainly matters more than the proof itself.
 */
function CoverageList({ attestation }: { attestation: NonNullable<Citation['attestation']> }) {
  const rows: { covered: boolean; text: string }[] = [
    {
      covered: attestation.provesExcerptCameFromProcessedDocument,
      text: 'This excerpt was part of the document when it was processed',
    },
    { covered: attestation.provesDocumentIsAuthentic, text: 'The original file is genuine' },
    { covered: attestation.provesAnswerIsCorrect, text: 'The answer above is correct' },
  ];

  return (
    <dl className="mt-3 space-y-1 rounded-lg border border-line bg-canvas p-2.5">
      {rows.map((row) => (
        <div key={row.text} className="flex items-start gap-1.5 text-[11px] leading-snug">
          <dt className={`shrink-0 font-medium ${row.covered ? 'text-ok' : 'text-muted'}`}>
            {row.covered ? 'Shown:' : 'Not shown:'}
          </dt>
          <dd className={row.covered ? '' : 'text-muted'}>{row.text}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Collapsed by default: the detail matters, but not on first read. */
function ProofDetails({
  binding,
  proof,
}: {
  binding: NonNullable<Citation['binding']>;
  proof: NonNullable<CitationProofResponse['proof']>;
}) {
  return (
    <details className="mt-4 rounded-lg border border-line">
      <summary className="cursor-pointer px-2.5 py-2 text-[11px] font-medium">
        Proof details
      </summary>

      <div className="space-y-3 border-t border-line px-2.5 py-2.5">
        <Field
          label="Document root"
          explanation="One digest standing for every excerpt in this document, recorded when it was processed."
          value={binding.merkleRoot}
        />
        <Field
          label="Excerpt digest"
          explanation="This excerpt’s own digest, recomputed from its text and page range."
          value={binding.chunkHash}
        />
        <Field
          label="Position"
          explanation="Which excerpt this is, and how many the document was split into."
          value={`${proof.leafIndex + 1} of ${proof.leafCount}`}
        />

        <div>
          <p className="text-[11px] font-medium">Sibling path</p>
          <p className="mt-0.5 text-[11px] leading-snug text-muted">
            The digests needed to combine this excerpt back up to the document root. Each step says
            which side its digest sits on.
          </p>
          {proof.path.length === 0 ? (
            <p className="mt-1.5 text-[11px] text-muted">
              None — this document has a single excerpt, so the root is derived from it directly.
            </p>
          ) : (
            <ol className="mt-1.5 max-h-48 space-y-1 overflow-y-auto scroll-slim">
              {proof.path.map((step, index) => (
                <li key={`${index}-${step.hash}`} className="text-[11px]">
                  <span className="text-muted">
                    {index + 1}. {step.position}
                  </span>{' '}
                  <code className="break-all font-mono">{step.hash}</code>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </details>
  );
}

function Field({
  label,
  explanation,
  value,
}: {
  label: string;
  explanation: string;
  value: string;
}) {
  return (
    <div>
      <p className="text-[11px] font-medium">{label}</p>
      <p className="mt-0.5 text-[11px] leading-snug text-muted">{explanation}</p>
      <code className="mt-1 block break-all font-mono text-[11px]">{value}</code>
    </div>
  );
}
