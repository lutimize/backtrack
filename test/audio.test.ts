import { afterEach, describe, expect, it, vi } from 'vitest';
import { playPcm, stopPcm } from '../src/audio';

// A fake AudioContext like Chromium's: once the context is closed, a stopped node never fires `ended`.
class FakeNode {
  buffer: unknown = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  ctx: FakeCtx;
  constructor(ctx: FakeCtx) {
    this.ctx = ctx;
  }
  connect() {}
  start() {}
  stop() {
    queueMicrotask(() => {
      if (!this.ctx.closed) this.onended?.();
    });
  }
}
class FakeCtx {
  closed = false;
  destination = {};
  createBuffer() {
    return { copyToChannel() {} };
  }
  createBufferSource() {
    return new FakeNode(this);
  }
  close() {
    this.closed = true;
    return Promise.resolve();
  }
}

afterEach(() => vi.unstubAllGlobals());

describe('playPcm', () => {
  it('settles when the replay is stopped early (Esc during "hear it again")', async () => {
    vi.stubGlobal('AudioContext', FakeCtx);
    let settled = false;
    const p = playPcm(new Float32Array(16000)).then(() => (settled = true));
    stopPcm();
    await Promise.race([p, new Promise((r) => setTimeout(r, 50))]);
    expect(settled).toBe(true);
  });

  it('settles the first replay when a second one replaces it', async () => {
    vi.stubGlobal('AudioContext', FakeCtx);
    let first = false;
    const p = playPcm(new Float32Array(160)).then(() => (first = true));
    void playPcm(new Float32Array(160));
    await Promise.race([p, new Promise((r) => setTimeout(r, 50))]);
    expect(first).toBe(true);
    stopPcm();
  });
});
