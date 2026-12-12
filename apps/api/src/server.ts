import { createApp } from './app.js';
import { config } from './config.js';
import { closeDb } from './db/index.js';

const SHUTDOWN_CONNECTION_GRACE_MS = 2_000;
const SHUTDOWN_FORCE_MS = 15_000;

// Opening the app applies migrations before the server accepts traffic.
const app = createApp();

const server = app.listen(config.port, () => {
  console.log(`[api] listening on http://localhost:${config.port}`);
});

let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[api] ${signal} received; shutting down`);

  const forceTimer = setTimeout(() => {
    console.warn(`[api] shutdown exceeded ${SHUTDOWN_FORCE_MS}ms; forcing exit`);
    server.closeAllConnections();
    process.exit(1);
  }, SHUTDOWN_FORCE_MS);
  forceTimer.unref();

  const closed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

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
