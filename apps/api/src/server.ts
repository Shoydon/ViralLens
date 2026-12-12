import fs from 'node:fs';
import { createApp } from './app.js';
import { config } from './config.js';
import { loadOrCreateSigningKey } from './crypto/keys.js';
import { closeDb } from './db/index.js';
import { beginShutdown, waitForIdle } from './ingest/queue.js';
import { recoverInterruptedIngests } from './ingest/recovery.js';

const SHUTDOWN_INGEST_GRACE_MS = 10_000;
const SHUTDOWN_CONNECTION_GRACE_MS = 2_000;
const SHUTDOWN_FORCE_MS = 15_000;

fs.mkdirSync(config.storageDir, { recursive: true, mode: 0o700 });

// Opening the app applies migrations before the server accepts traffic.
const app = createApp();

// Resolve the audit signing key before the first request can need it, so a
// missing or malformed key fails at startup rather than mid-transaction. The
// key material itself is never logged: only its source and id, which is a
// digest of the public half.
const signingKey = loadOrCreateSigningKey();
console.log(`[audit] signing key ${signingKey.keyId} (${signingKey.source})`);
if (signingKey.permissionWarning) {
  console.warn(`[audit] ${signingKey.permissionWarning}`);
}

// Recovery must run before listen so no request can observe a document left
// mid-flight by the previous process.
const recovered = recoverInterruptedIngests();
if (recovered > 0) {
  console.warn(`[ingest] marked ${recovered} interrupted ingestion(s) failed; retry the upload.`);
}

const server = app.listen(config.port, () => {
  console.log(`[api] listening on http://localhost:${config.port}`);
});

let shuttingDown = false;

async function waitForQueue(timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref();
  });

  try {
    return await Promise.race([waitForIdle().then(() => true), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[api] ${signal} received; shutting down`);
  beginShutdown();

  const forceTimer = setTimeout(() => {
    console.warn(`[api] shutdown exceeded ${SHUTDOWN_FORCE_MS}ms; forcing exit`);
    server.closeAllConnections();
    process.exit(1);
  }, SHUTDOWN_FORCE_MS);
  forceTimer.unref();

  const closed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  if (!(await waitForQueue(SHUTDOWN_INGEST_GRACE_MS))) {
    // The active transaction is still running, so closing SQLite here would be
    // unsafe. Let the force timer exit; startup recovery handles the row next
    // time. No document is marked failed while its pipeline is still running.
    console.warn(
      `[api] active ingestion did not finish within ${SHUTDOWN_INGEST_GRACE_MS}ms; leaving it for startup recovery`,
    );
    server.closeAllConnections();
    process.exitCode = 1;
    return;
  }

  // Keep-alive or streaming responses can keep server.close() pending. Give
  // them a bounded chance to finish, then terminate anything still connected.
  const connectionTimer = setTimeout(() => {
    server.closeAllConnections();
  }, SHUTDOWN_CONNECTION_GRACE_MS);
  connectionTimer.unref();

  await closed;
  clearTimeout(connectionTimer);
  clearTimeout(forceTimer);
  closeDb();
  console.log('[api] shutdown complete');
  process.exit(0);
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdown(signal).catch((error) => {
      console.error('[api] shutdown failed', error);
      process.exit(1);
    });
  });
}
