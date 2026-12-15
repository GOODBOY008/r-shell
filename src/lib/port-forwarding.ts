import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useEffect, useSyncExternalStore } from 'react';

export interface ForwardRule {
  ruleId: string;
  name: string;
  kind: 'local' | 'remote' | 'dynamic';
  bindAddress: string;
  bindPort: number;
  targetHost?: string;
  targetPort?: number;
  startOnConnect: boolean;
}

export interface ForwardRun {
  runId: string;
  ownerSessionId: string;
  savedConnectionId?: string;
  rule: ForwardRule;
  actualPort: number;
  state: 'starting' | 'listening' | 'stopping' | 'failed' | 'releaseUnconfirmed';
  activeStreams: number;
  lastError?: string;
}

export interface ForwardDetails {
  bytesSent: number;
  bytesReceived: number;
  uptimeSeconds: number;
  recentErrors: { timestampMs: number; message: string }[];
}

export function getForwardDetails(runId: string) {
  return invoke<ForwardDetails | null>('get_forward_details', { runId });
}

// Accept IP literals only. URL's IPv4 parser also accepts shortened, octal and
// hex addresses that Rust's IpAddr rejects, so check dotted decimal directly.
export function isValidBindAddress(address: string): boolean {
  if (address.includes(':')) {
    if (!/^[\da-f:.]+$/i.test(address)) return false;
    try {
      return new URL(`http://[${address}]/`).hostname.startsWith('[');
    } catch {
      return false;
    }
  }
  const octets = address.split('.');
  return octets.length === 4 && octets.every(n => /^(0|[1-9]\d{0,2})$/.test(n) && Number(n) <= 255);
}

export function isLoopbackAddress(address: string): boolean {
  if (!isValidBindAddress(address)) return false;
  return address.includes(':')
    ? new URL(`http://[${address}]/`).hostname === '[::1]'
    : address.startsWith('127.');
}

let runs: readonly ForwardRun[] = [];
let subscriptions = 0;
let listener: Promise<UnlistenFn | undefined> | undefined;
const observers = new Set<() => void>();

export const getForwards = () => runs;

function subscribe(fn: () => void) {
  observers.add(fn);
  return () => observers.delete(fn);
}

// Events invalidate snapshots. Coalesce bursts and discard a snapshot if a
// newer event arrived during its request, including the initial mount race.
let refreshing: Promise<void> | undefined;
let dirty = false;
export function refreshForwards(): Promise<void> {
  dirty = true;
  refreshing ??= (async () => {
    try {
      while (dirty) {
        dirty = false;
        const next = await invoke<ForwardRun[]>('list_forwards').catch(() => undefined);
        if (!dirty && Array.isArray(next)) {
          runs = next;
          observers.forEach(fn => fn());
        }
      }
    } finally {
      refreshing = undefined;
    }
  })();
  return refreshing;
}

/** Share one listener between App, live panels and offline connection editors. */
export function initForwardStore(): () => void {
  subscriptions++;
  listener ??= listen('forwards-changed', () => { void refreshForwards(); }).catch(() => undefined);
  void listener.then(refreshForwards);
  return () => {
    if (--subscriptions === 0) {
      void listener?.then(unlisten => unlisten?.());
      listener = undefined;
    }
  };
}

export function useForwards(): readonly ForwardRun[] {
  useEffect(initForwardStore, []);
  return useSyncExternalStore(subscribe, getForwards);
}

async function changeForward(command: string, args: Record<string, unknown>) {
  try {
    await invoke(command, args);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error) };
  } finally {
    // Failed starts also create a row. Recover even if an event was missed.
    await refreshForwards();
  }
}

export function startForward(sessionId: string, rule: ForwardRule, savedConnectionId?: string) {
  return changeForward('start_forward', { sessionId, savedConnectionId, rule });
}

export function stopForward(runId: string) {
  return changeForward('stop_forward', { runId });
}
