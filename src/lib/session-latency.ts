import { useSyncExternalStore } from 'react';

// Share the monitor's existing SSH round-trip sample. Never start a second
// poll or reuse a reading from another runtime instance of a saved host.
const latest = new Map<string, number>();
const listeners = new Set<() => void>();

export function publishSessionLatency(id: string, value?: number | null) {
  if (value == null) {
    if (!latest.delete(id)) return;
  } else {
    if (latest.get(id) === value) return;
    latest.set(id, value);
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSessionLatency(id: string | undefined) {
  return useSyncExternalStore(subscribe, () => id ? latest.get(id) : undefined);
}
