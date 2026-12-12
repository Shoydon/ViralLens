import type { Citation, CitationAttestation, ProofState } from '@virallens/shared';

/**
 * How integrity states are described to a person.
 *
 * All of the vocabulary lives here so no component invents its own wording —
 * the risk being that one of them accidentally says "verified" about something
 * that was never checked. Pure functions only, no React, so this is testable
 * without a DOM.
 *
 * Deliberately plain language. "Merkle", "hash" and "commitment" appear only
 * inside the drawer's collapsed proof section, where they are what the thing
 * is actually called.
 */

export type IntegrityTone = 'ok' | 'danger' | 'muted';

/** The six states the UI must tell apart, including "no record at all". */
export type IntegrityKey = ProofState | 'not_recorded';

export interface IntegrityDescription {
  key: IntegrityKey;
  /** Chip-sized. */
  label: string;
  tone: IntegrityTone;
  /** One sentence for the drawer. */
  blurb: string;
}

const FALLBACK_BLURBS: Record<IntegrityKey, string> = {
  verified:
    'This excerpt matches the text recorded when the document was processed.',
  mismatch:
    'This excerpt could not be matched to the document it claims to come from. Treat it as unreliable and check the original.',
  evidence_deleted:
    'The excerpt behind this citation no longer exists, so there is nothing left to check. This is what deletion looks like, not evidence of tampering.',
  unattested:
    'This document was processed before integrity was recorded, so there is nothing to check against. Missing records are evidence of neither tampering nor authenticity.',
  not_recorded:
    'No integrity record was stored with this citation, so there is nothing to check against. That is not evidence either way.',
};

const DESCRIPTIONS: Record<IntegrityKey, { label: string; tone: IntegrityTone }> = {
  verified: { label: 'Checked', tone: 'ok' },
  // Deliberately the only alarming state. Deleted and unattested are muted:
  // colouring them as failures would tell the reader something untrue.
  mismatch: { label: 'Doesn’t match', tone: 'danger' },
  evidence_deleted: { label: 'Source deleted', tone: 'muted' },
  unattested: { label: 'Not checkable', tone: 'muted' },
  not_recorded: { label: 'Not recorded', tone: 'muted' },
};

const keyOf = (attestation: CitationAttestation | undefined): IntegrityKey =>
  attestation ? attestation.state : 'not_recorded';

/**
 * Describes one citation's state. An absent attestation never produces a
 * verified description — citations stored before attestations existed are
 * `not_recorded`, which is its own state and not a quiet pass.
 */
export function describe(attestation: CitationAttestation | undefined): IntegrityDescription {
  const key = keyOf(attestation);
  const { label, tone } = DESCRIPTIONS[key];
  return {
    key,
    label,
    tone,
    // The server's note carries the specific reason for a mismatch; fall back
    // to our own wording when there is no attestation to quote.
    blurb: attestation?.note ?? FALLBACK_BLURBS[key],
  };
}

/** True when this citation came from a version that has since been replaced. */
export const isSuperseded = (attestation: CitationAttestation | undefined): boolean =>
  attestation?.documentStatus === 'superseded';

/** Worst first. A real failure outranks anything that merely cannot be checked. */
const SEVERITY: Record<IntegrityKey, number> = {
  mismatch: 4,
  unattested: 3,
  not_recorded: 2,
  evidence_deleted: 1,
  verified: 0,
};

/**
 * Verb phrases only. In "1 of 3 sources doesn’t match", the noun agrees with
 * the total while the verb agrees with the count, so the two are pluralised
 * from different numbers.
 */
const PHRASES: Record<Exclude<IntegrityKey, 'verified'>, { one: string; many: string }> = {
  mismatch: {
    one: 'doesn’t match the processed document',
    many: 'don’t match the processed document',
  },
  unattested: { one: 'can’t be checked', many: 'can’t be checked' },
  not_recorded: { one: 'has no integrity record', many: 'have no integrity record' },
  evidence_deleted: { one: 'has been deleted', many: 'have been deleted' },
};

export interface IntegritySummary {
  total: number;
  counts: Record<IntegrityKey, number>;
  /** The most severe state present. */
  worst: IntegrityDescription;
  allVerified: boolean;
  /** Earliest attestation time across the citations, for the stamp. */
  attestedAt: string | null;
  /** One line for the answer, naming the problem when there is one. */
  headline: string;
}

/**
 * Rolls a message's citations into one line without letting a failure hide
 * behind passes: the headline always names the most severe state present, and
 * `allVerified` is false if even one citation is anything else.
 */
export function summarise(citations: Citation[]): IntegritySummary {
  const counts: Record<IntegrityKey, number> = {
    verified: 0,
    mismatch: 0,
    evidence_deleted: 0,
    unattested: 0,
    not_recorded: 0,
  };

  let worstKey: IntegrityKey = 'verified';
  let worstAttestation: CitationAttestation | undefined;
  let attestedAt: string | null = null;

  for (const citation of citations) {
    const key = keyOf(citation.attestation);
    counts[key] += 1;

    if (SEVERITY[key] > SEVERITY[worstKey]) {
      worstKey = key;
      worstAttestation = citation.attestation;
    }

    const stamp = citation.attestation?.attestedAt;
    if (stamp && (attestedAt === null || stamp < attestedAt)) attestedAt = stamp;
  }

  const total = citations.length;

  return {
    total,
    counts,
    worst: {
      key: worstKey,
      ...DESCRIPTIONS[worstKey],
      blurb: worstAttestation?.note ?? FALLBACK_BLURBS[worstKey],
    },
    allVerified: total > 0 && counts.verified === total,
    attestedAt,
    headline: headlineFor(total, counts, worstKey),
  };
}

function headlineFor(
  total: number,
  counts: Record<IntegrityKey, number>,
  worstKey: IntegrityKey,
): string {
  if (total === 0) return '';
  if (worstKey === 'verified') return `${total} source${total === 1 ? '' : 's'} checked`;

  const count = counts[worstKey];
  const phrase = PHRASES[worstKey as Exclude<IntegrityKey, 'verified'>];
  const noun = `source${total === 1 ? '' : 's'}`;
  return `${count} of ${total} ${noun} ${count === 1 ? phrase.one : phrase.many}`;
}

/** Local date and time. Empty string for anything unparseable. */
export function formatStamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export type Freshness = 'stored' | 'fresh';

/**
 * The sentence shown next to a state.
 *
 * A stored attestation is historical evidence, so its copy is always past
 * tense and carries the time it was made. `freshness` is a required argument
 * precisely so a caller cannot accidentally present a stored result as a
 * statement about the present.
 */
export function stampFor(
  description: IntegrityDescription,
  freshness: Freshness,
  attestedAt: string | null | undefined,
): string {
  const when = formatStamp(attestedAt);

  if (description.key === 'verified') {
    return freshness === 'fresh' ? 'Verified just now' : when ? `Verified at ${when}` : 'Verified';
  }
  if (freshness === 'fresh') return `${description.label} · checked just now`;
  return when ? `${description.label} · checked at ${when}` : description.label;
}
