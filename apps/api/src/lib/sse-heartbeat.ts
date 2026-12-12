import type { Response } from 'express';

export const SSE_HEARTBEAT_MS = 15_000;
export const SSE_HEARTBEAT_FRAME = ': keep-alive\n\n';

/**
 * Keeps an idle SSE response alive through proxies that close quiet
 * connections. Comment frames are valid SSE and are ignored by the browser
 * parser, which only reads lines beginning with `data:`.
 */
export function startSseHeartbeat(
  res: Pick<Response, 'writableEnded' | 'destroyed' | 'write' | 'on' | 'off'>,
  intervalMs: number = SSE_HEARTBEAT_MS,
): () => void {
  if (res.writableEnded || res.destroyed) return () => {};

  const timer = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(SSE_HEARTBEAT_FRAME);
  }, intervalMs);

  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    res.off('close', stop);
    res.off('finish', stop);
  };

  res.on('close', stop);
  res.on('finish', stop);
  return stop;
}
