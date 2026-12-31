/**
 * Per-subsystem session health reconciliation.
 *
 * Event sources (WebSocket close, PTY errors) normally keep a terminal tab's
 * status accurate, but the terminal pipeline can die without any event
 * reaching the frontend — issue #87's overnight scenario: SFTP and the
 * system monitor keep the shared SSH session alive while the PTY is gone, so
 * a "Connected" badge would otherwise lie indefinitely. Polling the backend
 * for per-subsystem health and downgrading mismatched tabs is the backstop.
 */

import type { TerminalTab } from './terminal-group-types';

/** Mirrors `SessionHealth` in `src-tauri/src/connection_manager.rs`. */
export interface SessionHealth {
  /** The SSH connection exists in the backend's connection map. */
  sshConnected: boolean;
  /** SSH, standalone SFTP or FTP session available for file operations. */
  fileConnected?: boolean;
  /** An interactive PTY session is currently attached to a WebSocket. */
  hasPty: boolean;
  /** Current PTY generation counter, if any session was ever started. */
  ptyGeneration?: number | null;
  /** The PTY is parked (Ctrl+A+D or a WebSocket drop inside the grace
   *  window) — alive, just not streaming; NOT unhealthy. */
  detached: boolean;
  /** Protocol type recorded for the connection ("SSH", "SFTP", ...). */
  connectionType?: string | null;
}

/** Minimal tab shape needed for health checks. */
export interface HealthCheckedTab {
  id: string;
  tabType?: TerminalTab['tabType'];
  protocol?: string;
  connectionStatus: 'connected' | 'connecting' | 'disconnected' | 'pending';
}

/** The editor polls the file transport independently. A missing PTY does
 * not preclude an editor from saving through its retained connection. */
export function sessionStatusForDisplay(
  tab: Pick<TerminalTab, 'tabType' | 'editorConnectionId' | 'connectionStatus'> | null | undefined,
  owner: { connectionId: string; status: TerminalTab['connectionStatus'] },
) {
  if (owner.status === 'disconnected' && tab?.tabType === 'editor'
    && tab.editorConnectionId === owner.connectionId && tab.connectionStatus === 'connected') {
    return 'files-only' as const;
  }
  return owner.status;
}

/** Only SSH terminal tabs have a PTY pipeline to health-check. Desktop
 *  protocols (RDP/VNC) are excluded here even though their tabs may be
 *  terminal-typed, so the check is explicit rather than "anything that isn't
 *  SFTP/FTP". */
export function isSshTerminalTab(tab: HealthCheckedTab): boolean {
  return (
    (tab.tabType === undefined || tab.tabType === 'terminal') &&
    (tab.protocol === undefined || tab.protocol === 'SSH')
  );
}

/** True while a reconciliation pass is in flight — prevents overlapping
 *  polls when a pass takes longer than the polling interval (many tabs or
 *  slow IPC), which would otherwise stack concurrent invokes. */
let reconcileInFlight = false;

/**
 * Poll health for every connected SSH terminal tab and downgrade the ones
 * whose terminal pipeline is dead (SSH gone, or no PTY and nothing parked).
 * Fetch failures are skipped — the next poll retries — so a momentarily
 * unreachable backend can't flap tabs to disconnected.
 *
 * No-op (returns an empty list) if a previous pass is still running.
 *
 * @returns the ids that were reported unhealthy.
 */
export async function reconcileSessionHealth(
  tabs: HealthCheckedTab[],
  fetchHealth: (connectionId: string) => Promise<SessionHealth>,
  markDisconnected: (tabId: string) => void,
): Promise<string[]> {
  if (reconcileInFlight) {
    return [];
  }
  reconcileInFlight = true;
  try {
    const unhealthy: string[] = [];
    for (const tab of tabs) {
      if (!isSshTerminalTab(tab) || tab.connectionStatus !== 'connected') {
        continue;
      }
      let health: SessionHealth;
      try {
        health = await fetchHealth(tab.id);
      } catch {
        continue;
      }
      if (!health.sshConnected || (!health.hasPty && !health.detached)) {
        markDisconnected(tab.id);
        unhealthy.push(tab.id);
      }
    }
    return unhealthy;
  } finally {
    reconcileInFlight = false;
  }
}
