import {
  failIngestAttempt,
  listInterruptedIngests,
} from '../documents/documents.repository.js';

export const INTERRUPTED_INGEST_REASON =
  'Ingestion was interrupted by a server restart. Retry the upload.';

type FailIngestAttempt = (userId: string, documentId: string, reason: string) => void;

/**
 * Converts attempts left mid-flight by a restart into a terminal failed state.
 *
 * There is no durable queue to resume, and silently re-running every
 * interrupted upload would turn a poison file into a crash loop. Marking the
 * attempt failed keeps the document honest and lets the user retry explicitly.
 * A throw here aborts startup before the API accepts traffic.
 */
export function recoverInterruptedIngests(
  failAttempt: FailIngestAttempt = failIngestAttempt,
): number {
  const interrupted = listInterruptedIngests();
  for (const { userId, documentId } of interrupted) {
    failAttempt(userId, documentId, INTERRUPTED_INGEST_REASON);
  }
  return interrupted.length;
}
