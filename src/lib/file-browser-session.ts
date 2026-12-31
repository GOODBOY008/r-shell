export interface FileItem {
  name: string;
  type: 'file' | 'directory';
  size: number;
  modified: Date | null;
  permissions: string;
  owner: string;
  group: string;
  path: string;
}

export type DirectoryView = {
  path: string;
  selectedFiles: Set<string>;
  searchTerm: string;
  scrollTop: number;
  scrollLeft: number;
};

export type FileHistory = { entries: DirectoryView[]; index: number };
export function newFileHistory(path: string): FileHistory {
  return { entries: [{ path, selectedFiles: new Set(), searchTerm: '', scrollTop: 0, scrollLeft: 0 }], index: 0 };
}

// Only call after the remote listing succeeds. Bound history by visit count and
// retain selection names, never a second copy of the remote listing.
export function visitDirectory(
  history: FileHistory,
  previous: DirectoryView,
  path: string,
  files: FileItem[],
  at?: number,
) {
  const entries = history.entries.slice();
  entries[history.index] = previous;
  const returning = previous.path.split('/').slice(0, -1).join('/') === (path === '/' ? '' : path);
  const saved = at !== undefined
    ? entries[at]
    : returning ? entries.slice(0, history.index).reverse().find(item => item.path === path) : undefined;
  const searchTerm = saved?.searchTerm ?? '';
  const visible = new Set(files.filter(file =>
    file.name !== '..' && file.name.toLowerCase().includes(searchTerm.toLowerCase()),
  ).map(file => file.name));
  const child = previous.path.slice(previous.path.lastIndexOf('/') + 1);
  const selectedFiles = new Set([...saved?.selectedFiles ?? []].filter(name => visible.has(name)));
  // Explicit Back/Forward should restore a multi-selection as it was. Going
  // up without a history target instead highlights the folder we just left.
  if (returning && visible.has(child) && (at === undefined || !selectedFiles.size)) {
    selectedFiles.clear();
    selectedFiles.add(child);
  }
  const view = {
    path, selectedFiles, searchTerm,
    scrollTop: saved?.scrollTop ?? 0, scrollLeft: saved?.scrollLeft ?? 0,
  };
  if (at !== undefined) return { view, history: { entries, index: at } };
  const next = [...entries.slice(0, history.index + 1), view].slice(-100);
  return { view, history: { entries: next, index: next.length - 1 } };
}

// Cache to store state per session
export const sessionStateCache = new Map<string, {
  homePath: string;
  currentPath: string;
  files: FileItem[];
  selectedFiles: Set<string>;
  searchTerm: string;
  history: FileHistory;
  follow: boolean;
  scrollTop: number;
  scrollLeft: number;
}>();

// Cache to store directory tree state (expanded dirs, loaded nodes) per connection.
// Restored when the user switches back to a connection so the tree is in the
// same expanded state they left it in.
export const treeStateCache = new Map<string, {
  expanded: Set<string>;
  nodes: Map<string, Array<{ path: string; name: string }>>;
}>();

// Cache to store the directory tree scroll position per connection.
export const treeScrollCache = new Map<string, number>();

// Runtime IDs are reusable after close. Keep hidden panels and duplicate
// sessions independent, but never restore data from an earlier closed tab.
export function pruneFileSessions(liveIds: ReadonlySet<string>) {
  for (const cache of [sessionStateCache, treeStateCache, treeScrollCache]) {
    for (const id of cache.keys()) if (!liveIds.has(id)) cache.delete(id);
  }
}
