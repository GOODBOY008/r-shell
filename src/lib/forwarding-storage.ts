import { useMemo, useSyncExternalStore } from 'react';
import { ConnectionStorageManager, forwardingRouteKey, savedForwardingRoute, type ForwardRoute } from './connection-storage';
import i18n from './i18n';
import { notify } from './notifications';
import { startForward, type ForwardRule } from './port-forwarding';

// A saved ID can be repointed while its original SSH tab stays connected.
// The original session may still stop its own runs and use temporary rules.
const sessionRoutes = new Map<string, string>();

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

function savedSshConnection(id?: string | null) {
  const saved = id ? ConnectionStorageManager.getConnection(id) : undefined;
  return saved?.protocol === 'SSH' ? savedForwardingRoute(saved) : undefined;
}

/** An unsaved SSH tab may create temporary rules but cannot persist them. */
export function useForwardConnection(id?: string | null, sessionId?: string | null) {
  // A connection read creates fresh objects. Keep the external snapshot stable
  // across unrelated changes (e.g. last-connected timestamps in other tabs).
  const snapshot = useSyncExternalStore(subscribe, () => {
    const saved = savedSshConnection(id);
    const route = sessionId && sessionRoutes.get(sessionId);
    if (saved && route && route !== forwardingRouteKey(saved)) return null;
    return saved ? JSON.stringify(saved.forwardRules ?? []) : null;
  });
  return useMemo(() => ({
    savedId: snapshot === null ? null : id ?? null,
    rules: snapshot === null ? [] : JSON.parse(snapshot) as ForwardRule[],
  }), [id, snapshot]);
}

export function saveForwardRules(id: string, rules: ForwardRule[]): boolean {
  try {
    return !!savedSshConnection(id) && !!ConnectionStorageManager.updateConnection(id, { forwardRules: rules });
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
  sessionRoutes.set(sessionId, route);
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
