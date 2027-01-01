import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { publishSessionLatency, useSessionLatency } from '../session-latency';

afterEach(() => {
  cleanup();
  publishSessionLatency('edge');
  publishSessionLatency('edge-copy');
});

it('follows the active runtime, accepts zero and drops failed or unmounted samples', () => {
  const { result, rerender } = renderHook((id?: string) => useSessionLatency(id), { initialProps: 'edge' });
  expect(result.current).toBeUndefined();
  act(() => {
    publishSessionLatency('edge', 0);
    publishSessionLatency('edge-copy', 7.4);
  });
  expect(result.current).toBe(0);
  rerender('edge-copy');
  expect(result.current).toBe(7.4);
  act(() => publishSessionLatency('edge-copy', null));
  expect(result.current).toBeUndefined();
  rerender('edge');
  act(() => publishSessionLatency('edge'));
  expect(result.current).toBeUndefined();
});
