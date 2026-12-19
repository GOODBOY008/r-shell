import type { ConnectionData } from './connection-storage';
import { forwardingRouteKey, savedForwardingRoute } from './ssh-route';

export const TMUX_RESTORE_PREFIX = 'r-shell-tmux-restore:';

interface TmuxPreference {
  route: string;
  session: string;
  enabled: boolean;
}

export function readTmuxPreference(id: string): TmuxPreference | undefined {
  try {
    const raw = localStorage.getItem(TMUX_RESTORE_PREFIX + id);
    if (!raw) return undefined;
    const entry = JSON.parse(raw) as Partial<TmuxPreference>;
    if (typeof entry.route === 'string' && typeof entry.session === 'string' &&
        /^[a-f0-9]{32}$/.test(entry.session) && typeof entry.enabled === 'boolean') {
      return { route: entry.route, session: entry.session, enabled: entry.enabled };
    }
  } catch { /* Missing or damaged local preferences fall back to a regular shell. */ }
}

/** Committing a different route retires the old grant. Otherwise an editor
 * showing the switch as off could silently restore it by reverting the host. */
export function pruneTmuxPreference(row: ConnectionData): void {
  const preference = readTmuxPreference(row.id);
  if (!preference) return;
  const resolved = row.protocol === 'SSH' && !row.terminalOnly && savedForwardingRoute(row);
  if (!resolved || preference.route !== forwardingRouteKey(resolved)) {
    localStorage.removeItem(TMUX_RESTORE_PREFIX + row.id);
  }
}

/** Discard orphaned device preferences after a bulk update commits.
 * Importing the connection manager itself during sync would initialize folders
 * before journal recovery. Read only the final connection image here. */
export function pruneTmuxPreferences(image: ConnectionData[] | string | null): void {
  try {
    const rows = typeof image === 'string' ? JSON.parse(image) as ConnectionData[] : image ?? [];
    const retained = new Map(rows.map(row => [row.id, row]));
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (!key?.startsWith(TMUX_RESTORE_PREFIX)) continue;
      const row = retained.get(key.slice(TMUX_RESTORE_PREFIX.length));
      if (row) pruneTmuxPreference(row);
      else localStorage.removeItem(key);
    }
  } catch { /* Optional cleanup cannot invalidate a committed storage transaction. */ }
}
