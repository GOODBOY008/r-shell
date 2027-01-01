import { nextDuplicateId } from './connect-guard';
import { displayCredentials, withCredentialNames } from './credential-links';
import type { ConnectionData } from './connection-storage';
import { dashboardTabId, type Dashboard } from './dashboard-config';
import { isDesktopProtocol, isSupportedProtocol, type Protocol } from './protocol-config';
import type { GridNode, TerminalGroupState, TerminalTab, WorkspaceLayout } from './terminal-group-types';

export const WORKSPACES_KEY = 'r-shell-named-workspaces';
export const MAX_WORKSPACE_NAME = 80;

// Keep all runtime state, host details and credentials in their owning stores.
type Reference =
  | { kind: 'connection'; id: string; protocol: Protocol }
  | { kind: 'dashboard'; id: string }
  | { kind: 'local' };

export interface NamedWorkspace {
  id: string;
  name: string;
  /** Missing or unknown icon IDs render with the default workspace icon. */
  icon?: string;
  layout: WorkspaceLayout<Reference>;
}

type Profile = Pick<ConnectionData, 'id' | 'protocol' | 'host' | 'name' | 'username' | 'terminalOnly' |
  'port' | 'serialDevice' | 'ftpsEnabled' | 'ftpsVerifyCert' | 'domain' | 'jumpHosts' |
  'authMethod' | 'vncAuth' | 'baudRate' | 'credentialId' | 'proxyCredentialId' | 'tunnelCredentialId' |
  'tunnelEnabled' | 'tunnelHost' | 'tunnelPort' | 'tunnelUsername' | 'tunnelAuthMethod' |
  'proxyType' | 'proxyHost' | 'proxyPort' | 'proxyUsername'>;

interface Catalog {
  connections: readonly Profile[];
  boards: readonly Pick<Dashboard, 'id' | 'name'>[];
}

// Kept in memory only, while a workspace tab waits for its first activation.
// Compare explicit endpoint fields so a credential refresh does not block login.
export function workspaceProfile<T extends Profile>(saved: T): T {
  return withCredentialNames(saved, displayCredentials());
}

export function workspaceEndpoint(profile: Profile) {
  return JSON.stringify([
    profile.protocol, profile.host, profile.port, profile.username, profile.domain, profile.serialDevice,
    profile.authMethod, profile.vncAuth, profile.baudRate, profile.ftpsEnabled, profile.ftpsVerifyCert,
    profile.proxyType, profile.proxyHost, profile.proxyPort, profile.proxyUsername,
    profile.tunnelEnabled, profile.tunnelHost, profile.tunnelPort, profile.tunnelUsername, profile.tunnelAuthMethod,
    profile.jumpHosts?.map(hop => [hop.host, hop.port, hop.username, hop.authMethod]),
  ]);
}

const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

function validReference(value: unknown): value is Reference {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false;
  const fields = Object.keys(value).length;
  if (value.kind === 'local') return fields === 1;
  if (!('id' in value) || !nonempty(value.id)) return false;
  return (value.kind === 'dashboard' && fields === 2) ||
    (value.kind === 'connection' && fields === 3 && 'protocol' in value && isSupportedProtocol(value.protocol));
}

function validLayout(value: unknown): value is NamedWorkspace['layout'] {
  if (!value || typeof value !== 'object') return false;
  const node = value as Record<string, unknown>;
  if (node.type === 'leaf') {
    return typeof node.focused === 'boolean' && Array.isArray(node.tabs) && node.tabs.length > 0 &&
      node.tabs.every(validReference) && typeof node.active === 'number' && Number.isInteger(node.active) &&
      node.active >= 0 && node.active < node.tabs.length;
  }
  return node.type === 'branch' && (node.direction === 'horizontal' || node.direction === 'vertical') &&
    Array.isArray(node.children) && node.children.length >= 2 && Array.isArray(node.sizes) &&
    node.sizes.length === node.children.length && node.sizes.every((size): size is number => typeof size === 'number' && size > 0 && size <= 100) &&
    Math.abs(node.sizes.reduce((sum, size) => sum + size, 0) - 100) < 0.01 && node.children.every(validLayout);
}

function validWorkspace(value: unknown): value is NamedWorkspace {
  return !!value && typeof value === 'object' && 'id' in value && nonempty(value.id) &&
    'name' in value && nonempty(value.name) && value.name.length <= MAX_WORKSPACE_NAME &&
    (!('icon' in value) || value.icon === undefined || typeof value.icon === 'string') &&
    'layout' in value && validLayout(value.layout);
}

function validWorkspaces(items: unknown): items is NamedWorkspace[] {
  return Array.isArray(items) && items.every(validWorkspace) &&
    new Set(items.map(item => item.id)).size === items.length;
}

/** Leave corrupt stores and unknown future formats intact. */
export function readWorkspaces(): NamedWorkspace[] {
  const raw = localStorage.getItem(WORKSPACES_KEY);
  if (raw === null) return [];
  const data = JSON.parse(raw) as { version?: unknown; workspaces?: unknown };
  const items = data?.workspaces;
  if (data?.version !== 1 || !validWorkspaces(items)) throw new Error('Invalid workspace store');
  return items;
}

export function saveWorkspaces(workspaces: NamedWorkspace[]) {
  if (!validWorkspaces(workspaces)) throw new Error('Invalid workspace');
  localStorage.setItem(WORKSPACES_KEY, JSON.stringify({ version: 1, workspaces }));
  window.dispatchEvent(new Event(WORKSPACES_KEY));
}

export function workspaceTabs<T>(layout: WorkspaceLayout<T>): T[] {
  return layout.type === 'leaf' ? layout.tabs : layout.children.flatMap(workspaceTabs<T>);
}

// Filter in place in the tree, collapsing panes left empty by skipped tabs.
// A missing active tab falls back to the first remaining tab in its pane.
function mapLayout<T, U>(
  node: WorkspaceLayout<T>, convert: (tab: T) => U | undefined,
): WorkspaceLayout<U> | undefined {
  if (node.type === 'leaf') {
    const tabs: U[] = [];
    let active = 0;
    node.tabs.forEach((source, i) => {
      const tab = convert(source);
      if (tab === undefined) return;
      if (i === node.active) active = tabs.length;
      tabs.push(tab);
    });
    return tabs.length ? { type: 'leaf', tabs, active, focused: node.focused } : undefined;
  }
  const children: WorkspaceLayout<U>[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, i) => {
    const mapped = mapLayout(child, convert);
    if (mapped) {
      children.push(mapped);
      sizes.push(node.sizes[i]);
    }
  });
  if (children.length < 2) return children[0];
  const sum = sizes.reduce((a, b) => a + b);
  return { type: 'branch', direction: node.direction, children, sizes: sizes.map(size => 100 * size / sum) };
}

export function captureWorkspace(state: TerminalGroupState, catalog: Catalog) {
  const connections = new Map(catalog.connections.map(connection => [connection.id, connection.protocol]));
  const boards = new Set(catalog.boards.map(board => board.id));
  function grid(node: GridNode): WorkspaceLayout<TerminalTab> {
    if (node.type === 'branch') return { ...node, children: node.children.map(grid) };
    const { tabs, activeTabId } = state.groups[node.groupId] ?? { tabs: [] };
    return { type: 'leaf', tabs, active: tabs.findIndex(tab => tab.id === activeTabId), focused: state.activeGroupId === node.groupId };
  }
  return mapLayout(grid(state.gridLayout), (tab): Reference | undefined => {
    if (tab.tabType === 'editor') return;
    if (tab.tabType === 'local-terminal') return { kind: 'local' };
    if (tab.tabType === 'dashboard') {
      return tab.dashboardId && boards.has(tab.dashboardId) ? { kind: 'dashboard', id: tab.dashboardId } : undefined;
    }
    const id = tab.originalConnectionId ?? tab.id;
    const protocol = connections.get(id);
    if (!isSupportedProtocol(protocol) || protocol !== (tab.protocol ?? 'SSH')) return;
    return { kind: 'connection', id, protocol };
  });
}

export function resolveWorkspace(workspace: NamedWorkspace, catalog: Catalog, state: TerminalGroupState) {
  const connections = new Map(catalog.connections.map(connection => [connection.id, connection]));
  const boards = new Map(catalog.boards.map(board => [board.id, board]));
  const open = new Set(Object.keys(state.tabToGroupMap));
  const pending = new Map<string, string>();
  let existingBoard: string | undefined;
  let skipped = 0;
  const layout = mapLayout(workspace.layout, (ref): TerminalTab | undefined => {
    if (ref.kind === 'dashboard') {
      const board = boards.get(ref.id);
      const id = dashboardTabId(ref.id);
      if (!board) { skipped++; return; }
      if (open.has(id)) { existingBoard ??= id; return; }
      open.add(id);
      return { id, tabType: 'dashboard', dashboardId: ref.id, name: board.name, connectionStatus: 'disconnected', reconnectCount: 0 };
    }
    const initial = { connectionStatus: 'pending' as const, reconnectCount: 0 };
    if (ref.kind === 'local') {
      return { ...initial, id: nextDuplicateId('local:session'), tabType: 'local-terminal', name: '' };
    }
    const connection = connections.get(ref.id);
    if (!connection || connection.protocol !== ref.protocol) { skipped++; return; }
    const profile = workspaceProfile(connection);
    const { protocol, name, host, username, terminalOnly } = profile;
    const tabType = isDesktopProtocol(protocol) ? 'desktop'
      : protocol === 'SFTP' || protocol === 'FTP' ? 'file-browser' : 'terminal';
    const id = nextDuplicateId(ref.id);
    pending.set(id, workspaceEndpoint(profile));
    return {
      ...initial, id, originalConnectionId: ref.id, workspacePending: 'restore',
      name, host, username, protocol, tabType, terminalOnly,
    };
  });
  return { layout, existingBoard, skipped, pending };
}
