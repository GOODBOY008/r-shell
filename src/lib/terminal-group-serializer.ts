import type { TerminalGroupState, GridNode } from './terminal-group-types';
import { resetUnreadOutput } from './terminal-group-reducer';

export const STORAGE_KEY = 'r-shell-terminal-groups';
export const STATE_VERSION = 2;

const LEGACY_ACTIVE_CONNECTIONS_KEY = 'r-shell-active-connections';

interface SerializedState {
  version: number;
  data: TerminalGroupState;
}

/**
 * serialize — wrap state in a versioned envelope and JSON.stringify
 */
export function serialize(state: TerminalGroupState): string {
  // Filter at the tab boundary so neither direct serialize() calls nor saveState()
  // can persist runtime activity. Do not mutate live tabs when removing the field.
  const groups = Object.fromEntries(Object.entries(state.groups).map(([id, group]) => [id, {
    ...group,
    tabs: group.tabs.map(({ hasUnreadOutput: _hasUnreadOutput, fileEndpoint: _fileEndpoint, sshPort: _sshPort, ...tab }) => tab),
  }]));
  const envelope: SerializedState = { version: STATE_VERSION, data: { ...state, groups } };
  return JSON.stringify(envelope);
}

/**
 * deserialize — parse JSON, validate version and structure, return state or null
 */
export function deserialize(json: string): TerminalGroupState | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!isSerializedState(parsed)) return null;
    if (parsed.version !== STATE_VERSION && parsed.version !== 1) return null;
    if (!isValidState(parsed.data)) return null;
    return dedupeDuplicateTabs(resetUnreadOutput(parsed.data));
  } catch {
    return null;
  }
}

/**
 * Drop tabs whose id already appeared earlier in the layout.
 *
 * A layout saved while two tabs shared an id (possible before connect
 * triggers gained an in-flight guard) restores with the same corruption:
 * closing either tab removes both and switching between them does nothing.
 * Keeping the first occurrence heals such states on the next startup.
 *
 * `tabToGroupMap` is optional in a restored state (callers rebuild it when
 * absent); it is only rewritten here — dropping stale duplicate entries —
 * when the incoming state carried one.
 */
function dedupeDuplicateTabs(state: TerminalGroupState): TerminalGroupState {
  const seen = new Set<string>();
  const groups = Object.fromEntries(
    Object.entries(state.groups).map(([id, group]) => {
      const tabs = group.tabs.filter(tab => {
        if (tab.tabType === 'dashboard' && (typeof tab.dashboardId !== 'string' || !tab.dashboardId || tab.id !== `dashboard:${tab.dashboardId}`)) return false;
        if (seen.has(tab.id)) return false;
        seen.add(tab.id);
        return true;
      });
      return [id, {
        ...group,
        tabs,
        activeTabId: tabs.some(t => t.id === group.activeTabId)
          ? group.activeTabId
          : (tabs[0]?.id ?? null),
      }];
    }),
  );
  const next: TerminalGroupState = { ...state, groups };
  if (state.tabToGroupMap !== undefined) {
    const tabToGroupMap: Record<string, string> = {};
    for (const [groupId, group] of Object.entries(groups)) {
      for (const tab of group.tabs) {
        tabToGroupMap[tab.id] = groupId;
      }
    }
    next.tabToGroupMap = tabToGroupMap;
  }
  return next;
}

/**
 * saveState — persist state to localStorage, warn on failure.
 * Editor tabs are ephemeral and excluded from persistence.
 */
export function saveState(state: TerminalGroupState): void {
  try {
    // Strip editor tabs before saving — they are transient and cannot be restored
    const filtered: TerminalGroupState = {
      ...state,
      groups: Object.fromEntries(
        Object.entries(state.groups).map(([id, group]) => {
          const tabs = group.tabs.filter(t => t.tabType !== 'editor');
          return [id, {
            ...group,
            tabs,
            activeTabId: tabs.find(t => t.id === group.activeTabId) ? group.activeTabId : (tabs[0]?.id ?? null),
          }];
        }),
      ),
      tabToGroupMap: Object.fromEntries(
        Object.entries(state.tabToGroupMap).filter(([tabId]) => {
          const group = state.groups[state.tabToGroupMap[tabId]];
          const tab = group?.tabs.find(t => t.id === tabId);
          return tab?.tabType !== 'editor';
        }),
      ),
    };
    localStorage.setItem(STORAGE_KEY, serialize(filtered));
  } catch (e) {
    console.warn('Failed to save terminal group state to localStorage:', e);
  }
}

/**
 * loadState — read from localStorage, deserialize, return state or null
 */
export function loadState(): TerminalGroupState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    return deserialize(raw);
  } catch {
    return null;
  }
}

/**
 * migrateFromLegacy — detect and clear old format keys, log migration.
 * Preserves ConnectionData (connection profiles) untouched.
 */
export function migrateFromLegacy(): void {
  let migrated = false;

  // Check for legacy active connections key
  if (localStorage.getItem(LEGACY_ACTIVE_CONNECTIONS_KEY) !== null) {
    localStorage.removeItem(LEGACY_ACTIVE_CONNECTIONS_KEY);
    migrated = true;
  }

  // Check if existing layout data lacks a version field (unversioned / legacy format)
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || !('version' in parsed)) {
        localStorage.removeItem(STORAGE_KEY);
        migrated = true;
      }
    } catch {
      // Corrupted data — remove it
      localStorage.removeItem(STORAGE_KEY);
      migrated = true;
    }
  }

  if (migrated) {
    console.log('[terminal-groups] Migrated from legacy state: old layout and active connection data cleared.');
  }
}

// ── Validation helpers ──

function isSerializedState(value: unknown): value is SerializedState {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.version === 'number' && typeof obj.data === 'object' && obj.data !== null;
}

function isValidState(value: unknown): value is TerminalGroupState {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;

  if (typeof obj.groups !== 'object' || obj.groups === null) return false;
  if (typeof obj.activeGroupId !== 'string') return false;
  if (typeof obj.nextGroupId !== 'number') return false;
  if (!isValidGridNode(obj.gridLayout)) return false;

  // tabToGroupMap is optional for backward compatibility — initializeState rebuilds it
  if (obj.tabToGroupMap !== undefined && typeof obj.tabToGroupMap !== 'object') return false;

  // Validate each group has required fields
  const groups = obj.groups as Record<string, unknown>;
  for (const key of Object.keys(groups)) {
    const group = groups[key] as Record<string, unknown>;
    if (typeof group !== 'object' || group === null) return false;
    if (typeof group.id !== 'string') return false;
    if (!Array.isArray(group.tabs)) return false;
    if (group.activeTabId !== null && typeof group.activeTabId !== 'string') return false;
  }

  return true;
}

function isValidGridNode(value: unknown): value is GridNode {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;

  if (obj.type === 'leaf') {
    return typeof obj.groupId === 'string';
  }

  if (obj.type === 'branch') {
    if (obj.direction !== 'horizontal' && obj.direction !== 'vertical') return false;
    if (!Array.isArray(obj.children)) return false;
    if (!Array.isArray(obj.sizes)) return false;
    if (obj.children.length !== obj.sizes.length) return false;
    return obj.children.every(isValidGridNode);
  }

  return false;
}

// Re-export createDefaultState for convenience
export { createDefaultState } from './terminal-group-reducer';
