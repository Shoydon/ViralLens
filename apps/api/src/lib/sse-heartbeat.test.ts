import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SSE_HEARTBEAT_FRAME, startSseHeartbeat } from './sse-heartbeat.js';

class FakeResponse extends EventEmitter {
  writableEnded = false;
  destroyed = false;
  writes: string[] = [];

  write(chunk: string): boolean {
    this.writes.push(chunk);
    return true;
  }
}

const asResponse = (res: FakeResponse): Response => res as unknown as Response;

afterEach(() => {
  vi.useRealTimers();
});

describe('SSE heartbeat', () => {
  it('emits comment frames and stops when the response ends', () => {
    vi.useFakeTimers();
    const res = new FakeResponse();
    startSseHeartbeat(asResponse(res), 1_000);

    vi.advanceTimersByTime(3_000);
    expect(res.writes).toEqual([
      SSE_HEARTBEAT_FRAME,
      SSE_HEARTBEAT_FRAME,
      SSE_HEARTBEAT_FRAME,
    ]);

    // Emit finish without setting writableEnded: the interval itself must be
    // cleared, otherwise the guard would hide a leaked timer.
    res.emit('finish');
    vi.advanceTimersByTime(1_000);
    expect(res.writes).toHaveLength(3);
  });

  it('does not start an interval when the response is already closed', () => {
    vi.useFakeTimers();

    const ended = new FakeResponse();
    ended.writableEnded = true;
    startSseHeartbeat(asResponse(ended), 1_000);
    vi.advanceTimersByTime(2_000);
    expect(ended.writes).toHaveLength(0);

    const destroyed = new FakeResponse();
    destroyed.destroyed = true;
    startSseHeartbeat(asResponse(destroyed), 1_000);
    vi.advanceTimersByTime(2_000);
    expect(destroyed.writes).toHaveLength(0);
  });

  it('does not write to a destroyed response and stops on close', () => {
    vi.useFakeTimers();
    const res = new FakeResponse();
    startSseHeartbeat(asResponse(res), 1_000);

    res.destroyed = true;
    vi.advanceTimersByTime(2_000);
    expect(res.writes).toHaveLength(0);

    res.destroyed = false;
    res.emit('close');
    vi.advanceTimersByTime(1_000);
    expect(res.writes).toHaveLength(0);
  });
});
