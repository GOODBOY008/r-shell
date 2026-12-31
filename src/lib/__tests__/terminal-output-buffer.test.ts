import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTerminalOutputBuffer } from '../terminal-output-buffer';

describe('terminal output buffer', () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const frames = new Map<number, FrameRequestCallback>();
  const write = vi.fn<(data: string, parsed: () => void) => void>();
  const grant = vi.fn<(count: number) => void>();
  let buffer: ReturnType<typeof createTerminalOutputBuffer>;

  beforeEach(() => {
    vi.useFakeTimers();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', (paint: FrameRequestCallback) => {
      frames.set(++frameId, paint);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    buffer = createTerminalOutputBuffer(write);
    buffer.setCreditHandler(grant);
  });

  afterEach(() => {
    buffer.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    frames.clear();
  });

  const paint = () => {
    const pending = Array.from(frames.values());
    frames.clear();
    for (const callback of pending) callback(0);
  };

  it('acknowledges one batch exactly once after parsing, even with a synchronous follow-up', () => {
    grant.mockImplementationOnce(() => buffer.enqueue(encode('more')));
    buffer.enqueue(encode('one'));
    buffer.enqueue(encode('two'));
    expect(frames.size).toBe(1);
    paint();
    expect(vi.getTimerCount()).toBe(0);
    expect(write.mock.calls[0][0]).toBe('onetwo');
    expect(grant).not.toHaveBeenCalled();
    write.mock.calls[0][1]();
    write.mock.calls[0][1]();
    expect(grant.mock.calls).toEqual([[2]]);
    paint();
    expect(write.mock.calls[1][0]).toBe('more');
    write.mock.calls[1][1]();
    expect(grant.mock.calls).toEqual([[2], [1]]);
  });

  it('keeps decoder state across a banner and drains an incomplete tail only at EOF', () => {
    buffer.enqueue(new Uint8Array([65, 0xe4]));
    buffer.flush();
    const first = write.mock.calls[0];
    expect(first[0]).toBe('A');
    first[1]();
    buffer.enqueue(new Uint8Array([0xb8, 0xad, 0xf0]));
    buffer.finish();
    expect(write.mock.calls[1][0]).toBe('中\ufffd');
    expect(frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    buffer.enqueue(encode('next stream'));
    paint();
    expect(write.mock.calls[2][0]).toBe('next stream');
  });

  it('drops queued and in-flight credits on reattachment but keeps the queued text', () => {
    buffer.enqueue(encode('submitted'));
    paint();
    buffer.enqueue(encode('A'));
    buffer.setCreditHandler(undefined);
    const next = vi.fn();
    buffer.setCreditHandler(next);
    buffer.enqueue(encode('B'));
    paint();
    expect(write.mock.calls[1][0]).toBe('AB');
    write.mock.calls[0][1]();
    write.mock.calls[1][1]();
    expect(grant).not.toHaveBeenCalled();
    expect(next.mock.calls).toEqual([[1]]);
  });

  it('flushes on blur and ignores a cancelled frame when another batch is pending', () => {
    buffer.enqueue(encode('a'));
    const cancelled = Array.from(frames.values())[0];
    buffer.flush();
    buffer.enqueue(encode('b'));
    cancelled(0);
    expect(write).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(0);
    expect(write.mock.calls[1][0]).toBe('b');
    paint();
    vi.advanceTimersByTime(1000);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('discards queued data, partial characters and late callbacks on disposal', () => {
    buffer.enqueue(encode('submitted'));
    paint();
    buffer.enqueue(new Uint8Array([65, 0xe4]));
    const staleFrame = Array.from(frames.values())[0];
    buffer.dispose();
    expect(frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    write.mock.calls[0][1]();
    staleFrame(0);
    buffer.enqueue(encode('late'));
    buffer.finish();
    expect(write).toHaveBeenCalledTimes(1);
    expect(grant).not.toHaveBeenCalled();
  });
});
