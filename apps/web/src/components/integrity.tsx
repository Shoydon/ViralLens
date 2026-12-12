'use client';

import type { Citation, CitationAttestation } from '@virallens/shared';
import {
  describe,
  isSuperseded,
  stampFor,
  summarise,
  type Freshness,
  type IntegrityDescription,
  type IntegrityTone,
} from '@/lib/integrity';

/**
 * The visible half of the integrity vocabulary. All wording and severity
 * decisions come from `lib/integrity`; these components only render them.
 *
 * Every state is carried by text or an accessible label as well as colour, so
 * the status survives greyscale, colour blindness and a screen reader.
 */

const TONE_TEXT: Record<IntegrityTone, string> = {
  ok: 'text-ok',
  danger: 'text-danger',
  muted: 'text-muted',
};

function Glyph({ description }: { description: IntegrityDescription }) {
  const shared = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '2.5' };

  if (description.key === 'verified') {
    return (
      <svg {...shared} className="size-3 shrink-0" aria-hidden="true">
        <path d="m5 13 4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (description.key === 'mismatch') {
    return (
      <svg {...shared} className="size-3 shrink-0" aria-hidden="true">
        <path d="M12 9v4m0 4h.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg {...shared} className="size-3 shrink-0" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4m0 4h.01" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The per-citation mark inside a source chip. Verified stays quiet — a glyph
 * plus a label for assistive technology — while anything else also says so in
 * visible words, because that is when the reader needs to know.
 */
export function IntegrityMark({ attestation }: { attestation: CitationAttestation | undefined }) {
  const description = describe(attestation);

  return (
    <span className={`inline-flex shrink-0 items-center gap-1 ${TONE_TEXT[description.tone]}`}>
      <Glyph description={description} />
      {description.key === 'verified' ? (
        <span className="sr-only">Checked</span>
      ) : (
        <span>{description.label}</span>
      )}
    </span>
  );
}

/**
 * One state line. `freshness` is required: a stored attestation always reads
 * in the past tense with the time it was made, so it can never be mistaken
 * for a statement about the document right now.
 */
export function IntegrityLine({
  attestation,
  freshness,
  className = '',
}: {
  attestation: CitationAttestation | undefined;
  freshness: Freshness;
  className?: string;
}) {
  const description = describe(attestation);

  return (
    <p className={`flex items-center gap-1.5 text-xs ${TONE_TEXT[description.tone]} ${className}`}>
      <Glyph description={description} />
      <span>{stampFor(description, freshness, attestation?.attestedAt)}</span>
    </p>
  );
}

/** "Version 2 · current" or the same with a plain note that it was replaced. */
export function VersionLine({
  version,
  attestation,
}: {
  version: number;
  attestation: CitationAttestation | undefined;
}) {
  const superseded = isSuperseded(attestation);

  return (
    <p className="text-xs text-muted">
      Version {version} ·{' '}
      {superseded ? (
        <span>
          superseded by a newer version. This check still describes version {version} correctly;
          answers now come from the newer one.
        </span>
      ) : (
        <span>current version</span>
      )}
    </p>
  );
}

/**
 * The answer-level line. Reports the most severe state present rather than an
 * average, so one failure among several passes is still what the reader sees.
 */
export function AnswerIntegrity({ citations }: { citations: Citation[] }) {
  const summary = summarise(citations);
  if (summary.total === 0) return null;

  const stamp = stampFor(summary.worst, 'stored', summary.attestedAt);

  return (
    <p
      className={`flex flex-wrap items-center gap-x-1.5 text-[11px] ${TONE_TEXT[summary.worst.tone]}`}
    >
      <Glyph description={summary.worst} />
      <span>{summary.headline}</span>
      <span aria-hidden="true">·</span>
      <span className={summary.allVerified ? 'text-muted' : ''}>{stamp}</span>
    </p>
  );
}
