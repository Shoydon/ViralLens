import type { Citation, CitationAttestation, ProofState } from '@virallens/shared';
import { describe as group, expect, it } from 'vitest';
import {
  describe,
  formatStamp,
  isSuperseded,
  stampFor,
  summarise,
  type IntegrityKey,
} from './integrity';

const ATTESTED_AT = '2026-12-10T14:02:00.000Z';

const attestation = (
  state: ProofState,
  overrides: Partial<CitationAttestation> = {},
): CitationAttestation => ({
  state,
  documentStatus: 'current',
  provesExcerptCameFromProcessedDocument: state === 'verified',
  provesDocumentIsAuthentic: false,
  provesAnswerIsCorrect: false,
  note: `note for ${state}`,
  attestedAt: ATTESTED_AT,
  ...overrides,
});

let counter = 0;
const citation = (state: ProofState | 'none', overrides: Partial<Citation> = {}): Citation => {
  counter += 1;
  return {
    marker: counter,
    chunkId: `chunk-${counter}`,
    documentId: 'doc-1',
    documentFilename: 'lease.pdf',
    documentVersion: 2,
    pageStart: 7,
    pageEnd: 7,
    quote: 'Rent is payable on the first day of each month.',
    ...(state === 'none' ? {} : { attestation: attestation(state) }),
    ...overrides,
  };
};

group('describe', () => {
  it('gives every state its own label and tone', () => {
    const seen = new Map<IntegrityKey, string>();
    for (const state of ['verified', 'mismatch', 'evidence_deleted', 'unattested'] as const) {
      const description = describe(attestation(state));
      expect(description.key).toBe(state);
      seen.set(description.key, description.label);
    }
    const missing = describe(undefined);
    seen.set(missing.key, missing.label);

    expect(seen.size).toBe(5);
    expect(new Set(seen.values()).size).toBe(5);
  });

  it('treats a missing attestation as not recorded, never as verified', () => {
    const description = describe(undefined);

    expect(description.key).toBe('not_recorded');
    expect(description.label).not.toMatch(/checked/i);
    expect(description.tone).toBe('muted');
    expect(description.blurb).toMatch(/not evidence either way/i);
  });

  it('marks only a real failure as alarming', () => {
    expect(describe(attestation('mismatch')).tone).toBe('danger');
    // These mean "cannot be checked", not "something is wrong".
    expect(describe(attestation('evidence_deleted')).tone).toBe('muted');
    expect(describe(attestation('unattested')).tone).toBe('muted');
    expect(describe(undefined).tone).toBe('muted');
    expect(describe(attestation('verified')).tone).toBe('ok');
  });

  it('quotes the server’s reason when there is one', () => {
    const specific = attestation('mismatch', { note: 'The page range was changed.' });
    expect(describe(specific).blurb).toBe('The page range was changed.');
  });

  it('falls back to its own wording with no attestation to quote', () => {
    expect(describe(undefined).blurb.length).toBeGreaterThan(0);
  });

  it('keeps deletion framed as deletion rather than tampering', () => {
    const blurb = describe(attestation('evidence_deleted', { note: '' })).blurb;
    expect(blurb === '' || /not evidence of tampering/i.test(blurb)).toBe(true);
  });
});

group('isSuperseded', () => {
  it('is true only for a superseded document', () => {
    expect(isSuperseded(attestation('verified', { documentStatus: 'superseded' }))).toBe(true);
    expect(isSuperseded(attestation('verified'))).toBe(false);
    expect(isSuperseded(undefined)).toBe(false);
  });

  it('is independent of the proof state', () => {
    const superseded = attestation('verified', { documentStatus: 'superseded' });
    // A superseded version can still have verified correctly.
    expect(describe(superseded).key).toBe('verified');
    expect(isSuperseded(superseded)).toBe(true);
  });
});

group('summarise', () => {
  it('reports every source checked when they all are', () => {
    const summary = summarise([citation('verified'), citation('verified'), citation('verified')]);

    expect(summary.allVerified).toBe(true);
    expect(summary.total).toBe(3);
    expect(summary.counts.verified).toBe(3);
    expect(summary.headline).toBe('3 sources checked');
    expect(summary.worst.key).toBe('verified');
  });

  it('uses the singular for one source', () => {
    expect(summarise([citation('verified')]).headline).toBe('1 source checked');
  });

  it('leads with a mismatch hiding among passes', () => {
    const summary = summarise([citation('verified'), citation('mismatch'), citation('verified')]);

    expect(summary.allVerified).toBe(false);
    expect(summary.worst.key).toBe('mismatch');
    expect(summary.worst.tone).toBe('danger');
    expect(summary.headline).toBe('1 of 3 sources doesn’t match the processed document');
  });

  it('ranks a mismatch above anything merely uncheckable', () => {
    const summary = summarise([
      citation('evidence_deleted'),
      citation('unattested'),
      citation('none'),
      citation('mismatch'),
    ]);
    expect(summary.worst.key).toBe('mismatch');
  });

  it('surfaces uncheckable sources when there is no mismatch', () => {
    const summary = summarise([citation('verified'), citation('unattested')]);

    expect(summary.allVerified).toBe(false);
    expect(summary.worst.key).toBe('unattested');
    expect(summary.headline).toBe('1 of 2 sources can’t be checked');
  });

  it('names missing records as their own case', () => {
    const summary = summarise([citation('verified'), citation('none')]);

    expect(summary.allVerified).toBe(false);
    expect(summary.worst.key).toBe('not_recorded');
    expect(summary.headline).toBe('1 of 2 sources has no integrity record');
  });

  it('reports deletions plainly', () => {
    const summary = summarise([citation('verified'), citation('evidence_deleted')]);
    expect(summary.headline).toBe('1 of 2 sources has been deleted');
  });

  it('never reports all verified when anything else is present', () => {
    for (const state of ['mismatch', 'evidence_deleted', 'unattested', 'none'] as const) {
      const summary = summarise([citation('verified'), citation(state)]);
      expect(summary.allVerified).toBe(false);
    }
  });

  it('counts every citation exactly once', () => {
    const citations = [
      citation('verified'),
      citation('verified'),
      citation('mismatch'),
      citation('none'),
    ];
    const summary = summarise(citations);
    const total = Object.values(summary.counts).reduce((sum, count) => sum + count, 0);

    expect(total).toBe(citations.length);
    expect(summary.total).toBe(citations.length);
  });

  it('handles an empty list without claiming anything', () => {
    const summary = summarise([]);

    expect(summary.total).toBe(0);
    expect(summary.allVerified).toBe(false);
    expect(summary.headline).toBe('');
    expect(summary.attestedAt).toBeNull();
  });

  it('takes the earliest attestation time for the stamp', () => {
    const early = citation('verified', {
      attestation: attestation('verified', { attestedAt: '2026-12-10T09:00:00.000Z' }),
    });
    const late = citation('verified', {
      attestation: attestation('verified', { attestedAt: '2026-12-10T18:00:00.000Z' }),
    });

    expect(summarise([late, early]).attestedAt).toBe('2026-12-10T09:00:00.000Z');
  });

  it('has no stamp when nothing was attested', () => {
    expect(summarise([citation('none')]).attestedAt).toBeNull();
  });
});

group('stampFor', () => {
  it('keeps a stored verified result in the past tense, with its time', () => {
    const stamp = stampFor(describe(attestation('verified')), 'stored', ATTESTED_AT);

    expect(stamp).toMatch(/^Verified at /);
    expect(stamp).not.toMatch(/just now/);
  });

  it('says just now only for a fresh check', () => {
    expect(stampFor(describe(attestation('verified')), 'fresh', ATTESTED_AT)).toBe(
      'Verified just now',
    );
  });

  it('never says "verified" about a state that is not verified', () => {
    for (const state of ['mismatch', 'evidence_deleted', 'unattested'] as const) {
      for (const freshness of ['stored', 'fresh'] as const) {
        const stamp = stampFor(describe(attestation(state)), freshness, ATTESTED_AT);
        expect(stamp.toLowerCase()).not.toMatch(/verified/);
      }
    }
    expect(stampFor(describe(undefined), 'stored', null).toLowerCase()).not.toMatch(/verified/);
  });

  it('labels a non-verified stored result with when it was checked', () => {
    const stamp = stampFor(describe(attestation('mismatch')), 'stored', ATTESTED_AT);
    expect(stamp).toMatch(/checked at /);
  });

  it('degrades gracefully with no timestamp', () => {
    expect(stampFor(describe(attestation('verified')), 'stored', null)).toBe('Verified');
    expect(stampFor(describe(attestation('mismatch')), 'stored', null)).toBe('Doesn’t match');
  });
});

group('formatStamp', () => {
  it('formats a valid timestamp', () => {
    expect(formatStamp(ATTESTED_AT).length).toBeGreaterThan(0);
  });

  it('returns nothing for absent or unparseable input', () => {
    expect(formatStamp(null)).toBe('');
    expect(formatStamp(undefined)).toBe('');
    expect(formatStamp('not a date')).toBe('');
  });
});
