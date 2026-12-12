import { failIngestAttempt } from '../documents/documents.repository.js';
import { ingestDocument } from './pipeline.js';

interface Job {
  userId: string;
  documentId: string;
}

type FailAttempt = (userId: string, documentId: string, reason: string) => void;

export const SHUTDOWN_INGEST_REASON =
  'Ingestion was not started because the server shut down. Retry the upload.';

/**
 * Serial in-process queue. Ingestion is CPU-bound (ONNX embeddings) on the
 * same machine serving requests, so running one document at a time keeps the
 * UI responsive and avoids loading the model twice. A real deployment would
 * move this to a worker process; the queue interface is the seam for that.
 */
const pending: Job[] = [];
let running = false;
let shuttingDown = false;
let activeJob: Job | null = null;

export function enqueueIngest(userId: string, documentId: string): boolean {
  if (shuttingDown) return false;
  pending.push({ userId, documentId });
  void drain();
  return true;
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (!shuttingDown && pending.length > 0) {
      const job = pending.shift();
      if (!job) break;
      activeJob = job;
      try {
        await ingestDocument(job.userId, job.documentId);
      } catch (error) {
        // The pipeline normally records its own failures. This is the last
        // boundary for unexpected throws, including a failed fallback write;
        // keep the queue alive so later jobs still get their turn.
        console.error('[ingest] unexpected ingestion failure', error);
      } finally {
        activeJob = null;
      }
    }
  } finally {
    running = false;
    activeJob = null;
  }
}

/**
 * Stops accepting work and marks jobs that never started as failed. This
 * happens synchronously, before shutdown waits for the active job, so SQLite
 * cannot close while those status and audit writes are pending.
 *
 * The active job is allowed to finish so it is never marked failed while the
 * pipeline is still running. If the same document somehow appears both active
 * and pending, the active run owns its outcome.
 */
export function beginShutdown(failAttempt: FailAttempt = failIngestAttempt): void {
  shuttingDown = true;
  const discarded = pending.splice(0);

  for (const job of discarded) {
    if (
      activeJob &&
      activeJob.userId === job.userId &&
      activeJob.documentId === job.documentId
    ) {
      continue;
    }

    try {
      failAttempt(job.userId, job.documentId, SHUTDOWN_INGEST_REASON);
    } catch (error) {
      // Startup recovery will still see any row this could not update. Keep
      // shutting down rather than leaving the process hanging on a queue row.
      console.error('[ingest] failed to mark a discarded job failed', error);
    }
  }
}

export const queueDepth = (): number => pending.length;

/** Used by tests and graceful shutdown to await completion deterministically. */
export async function waitForIdle(): Promise<void> {
  while (running || pending.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Test seam: clears queue state between cases. */
export function resetQueueForTests(): void {
  pending.length = 0;
  running = false;
  shuttingDown = false;
  activeJob = null;
}
