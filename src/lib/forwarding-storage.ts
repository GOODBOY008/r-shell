import { useMemo, useSyncExternalStore } from 'react';
import { ConnectionStorageManager, forwardingRouteKey, savedForwardingRoute, type ForwardRoute } from './connection-storage';
import i18n from './i18n';
import { notify } from './notifications';
import { defaultForwardRuleName, startForward, type ForwardRule } from './port-forwarding';

// A saved ID can be repointed while its original SSH tab stays connected.
// The original session may still stop its own runs and use temporary rules.
const sessionRoutes = new Map<string, { key: string; endpoint: string }>();

/** Each successful login has a new identity, even when the address is unchanged. */
export function sshSessionRoute(sessionId: string) {
  return sessionRoutes.get(sessionId);
}

/** A pending handshake or open PTY may predate a saved host edit. */
export function tmuxSessionForTab(sessionId: string, savedId: string): string | undefined {
  const route = sessionRoutes.get(sessionId)?.key;
  return route ? ConnectionStorageManager.getTmuxSession(savedId, route) : undefined;
}

export function forgetForwardSession(sessionId: string) {
  sessionRoutes.delete(sessionId);
}

function subscribe(update: () => void) {
  window.addEventListener('rshell-connections-changed', update);
  window.addEventListener('storage', update);
  return () => {
    window.removeEventListener('rshell-connections-changed', update);
    window.removeEventListener('storage', update);
  };
}

function savedSshConnection(id?: string | null, sessionId?: string | null) {
  const saved = id ? ConnectionStorageManager.getConnection(id) : undefined;
  if (saved?.protocol !== 'SSH') return undefined;
  const connection = savedForwardingRoute(saved);
  const route = sessionId && sessionRoutes.get(sessionId)?.key;
  return connection && (!route || forwardingRouteKey(connection) === route) ? connection : undefined;
}

/** An unsaved SSH tab may create temporary rules but cannot persist them. */
export function useForwardConnection(id?: string | null, sessionId?: string | null) {
  // A connection read creates fresh objects. Keep the external snapshot stable
  // across unrelated changes (e.g. last-connected timestamps in other tabs).
  const snapshot = useSyncExternalStore(subscribe, () => {
    const saved = savedSshConnection(id, sessionId);
    return saved ? JSON.stringify(saved.forwardRules ?? []) : null;
  });
  return useMemo(() => ({
    savedId: snapshot === null ? null : id ?? null,
    rules: snapshot === null ? [] : JSON.parse(snapshot) as ForwardRule[],
  }), [id, snapshot]);
}

interface ForwardCopySource {
  id: string;
  name: string;
  host: string;
  port: number;
  rules: ForwardRule[];
}

export function useForwardCopySources(destinationId?: string | null) {
  const snapshot = useSyncExternalStore(subscribe, () => {
    const sources: ForwardCopySource[] = [];
    // getConnections projects stored rules to definition fields. Keep the
    // picker's snapshot independent of credentials and live session state.
    for (const connection of ConnectionStorageManager.getConnections()) {
      if (connection?.protocol !== 'SSH' || connection.id === destinationId || !connection.forwardRules?.length) continue;
      const { id, name, host, port = 22, forwardRules } = connection;
      if (![id, name, host].every(field => typeof field === 'string' && field.trim()) ||
          !Number.isInteger(port) || port < 1 || port > 65535) continue;
      const rules = forwardRules.map(rule => rule.name.trim() ? rule :
        { ...rule, name: defaultForwardRuleName(rule.kind, rule.bindPort) });
      sources.push({ id, name, host, port, rules });
    }
    return JSON.stringify(sources);
  });
  return useMemo(() => JSON.parse(snapshot) as ForwardCopySource[], [snapshot]);
}

export function saveForwardRules(
  id: string, rules: ForwardRule[], expected?: { rules: ForwardRule[]; sessionId: string | null },
): boolean {
  try {
    const saved = savedSshConnection(id, expected?.sessionId);
    // A write from another window can precede its storage event. Never
    // replace newer rules with the list that was last rendered.
    if (!saved || (expected && JSON.stringify(saved.forwardRules ?? []) !== JSON.stringify(expected.rules))) return false;
    return !!ConnectionStorageManager.updateConnection(id, { forwardRules: rules });
  } catch {
    return false;
  }
}

/**
 * Run once at each successful interactive SSH login, never on a PTY mount or
 * dashboard lease. The backend arbitrates duplicate tabs atomically. A slow
 * or rejected remote listener must not hold up terminal startup or its peers.
 */
export function startSavedForwards(
  sessionId: string,
  connection: ForwardRoute & { id?: string },
): void {
  if (connection.protocol !== 'SSH') return;
  const route = forwardingRouteKey(connection);
  const { host, username, port } = connection;
  const address = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  sessionRoutes.set(sessionId, { key: route, endpoint: `SSH ${username}@${address}:${port || 22}` });
  // Re-read after the handshake so deleting the connection, changing hosts
  // or disabling a rule while login was pending takes effect immediately.
  const saved = savedSshConnection(connection.id);
  if (!saved || forwardingRouteKey(saved) !== route) return;
  for (const rule of saved.forwardRules ?? []) {
    if (!rule.startOnConnect) continue;
    const failed = (description?: string) => notify.error(
      i18n.t('portForwarding.startOnConnectFailed', { name: rule.name }), { description },
    );
    void startForward(sessionId, rule, saved.id).then(
      result => { if (!result.ok) failed(result.error); },
      (error: unknown) => failed(String(error)),
    );
  }
}
