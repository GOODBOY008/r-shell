// ── Comparison criteria ──

export type SyncCriteria = "size" | "modified" | "size+modified";

export type SyncDirection = "local-to-remote" | "remote-to-local";

// ── A single diff entry produced by the comparison ──

export type SyncAction =
  | "upload"          // File exists locally but not remotely (or is newer/different)
  | "download"        // File is missing locally or differs from the remote source
  | "create-dir"      // Create the missing directory on the destination side
  | "delete-remote"   // File/dir exists remotely but not locally
  | "skip"            // Files are identical
  | "conflict";       // Type mismatch or symlink — cannot sync automatically

export interface SyncEntry {
  /** Relative path from the sync root (e.g. "src/main.rs") */
  relativePath: string;
  action: SyncAction;
  /** true = directory, false = file */
  isDirectory: boolean;
  /** Local file size (if exists) */
  localSize?: number;
  /** Remote file size (if exists) */
  remoteSize?: number;
  /** Local modification time ISO string (if exists) */
  localModified?: string | null;
  /** Remote modification time ISO string (if exists) */
  remoteModified?: string | null;
  /** Whether the user has checked this item for sync */
  checked: boolean;
}

// ── Sync configuration options ──

export interface SyncConfig {
  /** Which direction to synchronize */
  direction: SyncDirection;
  /** How to compare files */
  criteria: SyncCriteria;
  /** Whether to delete remote files that don't exist locally */
  deleteOrphaned: boolean;
  /** Whether to recurse into subdirectories */
  recursive: boolean;
  /** File name patterns to exclude (glob-like, e.g. "*.log", ".git") */
  excludePatterns: string[];
}

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  direction: "local-to-remote",
  criteria: "size+modified",
  deleteOrphaned: false,
  recursive: true,
  excludePatterns: [".git", ".DS_Store", "node_modules", "Thumbs.db"],
};

// ── Sync progress tracking ──

export type SyncPhase = "idle" | "comparing" | "syncing" | "completed" | "cancelled" | "error";

export interface SyncProgress {
  phase: SyncPhase;
  /** Total items to process */
  totalItems: number;
  /** Items processed so far */
  processedItems: number;
  /** Current item being processed */
  currentItem?: string;
  /** Bytes transferred so far */
  bytesTransferred: number;
  /** Total bytes to transfer */
  totalBytes: number;
  /** Any error message */
  error?: string;
}

export const INITIAL_SYNC_PROGRESS: SyncProgress = {
  phase: "idle",
  totalItems: 0,
  processedItems: 0,
  bytesTransferred: 0,
  totalBytes: 0,
};

// ── Summary stats ──

export interface SyncSummary {
  toUpload: number;
  toDownload: number;
  toCreateDir: number;
  toDelete: number;
  skipped: number;
  conflicts: number;
  totalBytes: number;
}

export function computeSyncSummary(entries: SyncEntry[]): SyncSummary {
  const checked = entries.filter((e) => e.checked);
  return {
    toUpload: checked.filter((e) => e.action === "upload").length,
    toDownload: checked.filter((e) => e.action === "download").length,
    toCreateDir: checked.filter((e) => e.action === "create-dir").length,
    toDelete: checked.filter((e) => e.action === "delete-remote").length,
    skipped: entries.filter((e) => e.action === "skip").length,
    conflicts: entries.filter((e) => e.action === "conflict").length,
    totalBytes: checked.reduce((sum, entry) => sum + (
      entry.action === "delete-remote" && !entry.isDirectory ? entry.remoteSize ?? 0 : transferBytes(entry)
    ), 0),
  };
}

// ── Helpers ──

/** Test if a filename matches any of the exclude patterns (simple glob) */
export function matchesExcludePattern(
  name: string,
  patterns: string[],
): boolean {
  for (const pat of patterns) {
    if (pat.startsWith("*.")) {
      // Extension match: *.log
      const ext = pat.slice(1); // ".log"
      if (name.endsWith(ext)) return true;
    } else {
      // Exact match
      if (name === pat) return true;
    }
  }
  return false;
}

export function transferBytes(entry: SyncEntry): number {
  if (entry.action === "upload") return entry.localSize ?? 0;
  if (entry.action === "download") return entry.remoteSize ?? 0;
  return 0;
}

export interface SyncListingEntry {
  /** Recursive listings supply a portable path, shallow listings just a name. */
  relative_path?: string;
  name: string;
  size: number;
  modified: string | null;
  file_type: string;
}

// A shallow remote listing comes from the regular file browser. Do not
// treat a server-supplied path as a single child, especially for deletions.
function isUnsafeName(name: string): boolean {
  return !name || name === "." || name === ".." || name.includes("/") ||
    name.includes("\\") || name.includes("\0");
}

const actionOrder: Record<SyncAction, number> = {
  "create-dir": 0, upload: 1, download: 1, conflict: 2, skip: 3, "delete-remote": 4,
};

/** Build a one-way plan in execution order for either kind of listing. */
export function compareDirectories(
  localEntries: SyncListingEntry[],
  remoteEntries: SyncListingEntry[],
  relativePrefixPath: string,
  config: SyncConfig,
): SyncEntry[] {
  return compareDirectoryPreview(localEntries, remoteEntries, relativePrefixPath, config).entries;
}

/** Destination-only paths are informational. They must never enter the
 * executable plan or become actionable through Select all. */
export function compareDirectoryPreview(
  localEntries: SyncListingEntry[],
  remoteEntries: SyncListingEntry[],
  relativePrefixPath: string,
  config: SyncConfig,
): { entries: SyncEntry[]; retained: string[] } {
  function index(entries: SyncListingEntry[]) {
    const map = new Map<string, SyncListingEntry>();
    for (const entry of entries) {
      const path = entry.relative_path ?? entry.name;
      if (path.split("/").some(name => matchesExcludePattern(name, config.excludePatterns))) continue;
      map.set(relativePrefixPath ? `${relativePrefixPath}/${path}` : path, entry);
    }
    return map;
  }

  const locals = index(localEntries);
  const remotes = index(remoteEntries);
  const upload = config.direction === "local-to-remote";
  const paths = new Set((upload ? locals : remotes).keys());
  const retained: string[] = [];
  for (const path of (upload ? remotes : locals).keys()) {
    if (paths.has(path)) continue;
    if (upload && config.deleteOrphaned) paths.add(path);
    else retained.push(path);
  }

  const results: SyncEntry[] = [];
  const conflicts = new Set<string>();
  // Parents come before their children even if the server returned them last.
  for (const relativePath of [...paths].sort()) {
    const separator = relativePath.lastIndexOf("/");
    if (separator >= 0 && conflicts.has(relativePath.slice(0, separator))) {
      conflicts.add(relativePath);
      continue;
    }
    const local = locals.get(relativePath);
    const remote = remotes.get(relativePath);
    const source = upload ? local : remote;
    const isDirectory = (source ?? remote)?.file_type === "Directory";
    let action: SyncAction;
    if ((remote && isUnsafeName(remote.name)) ||
        local?.file_type === "Symlink" || remote?.file_type === "Symlink" ||
        (local && remote && local.file_type !== remote.file_type)) {
      action = "conflict";
      conflicts.add(relativePath);
    } else if (!source) {
      // Only upload plans may include remote orphans. Never delete local files.
      action = "delete-remote";
    } else if (!local || !remote) {
      action = isDirectory ? "create-dir" : upload ? "upload" : "download";
    } else if (isDirectory) {
      continue;
    } else {
      action = compareFiles(local, remote, config.criteria, config.direction);
    }

    results.push({
      relativePath, action, isDirectory,
      localSize: local?.size,
      localModified: local?.modified,
      remoteSize: remote?.size,
      remoteModified: remote?.modified,
      checked: action === "upload" || action === "download" || action === "create-dir",
    });
  }

  // Keep the path order within each action, except when removing a subtree.
  results.sort((a, b) => actionOrder[a.action] - actionOrder[b.action] ||
    (a.action === "delete-remote" ? b.relativePath.length - a.relativePath.length : 0));
  return { entries: results, retained: retained.sort() };
}

/** Selecting a child also requires its missing parents. */
export function toggleSyncEntry(entries: SyncEntry[], target: SyncEntry): SyncEntry[] {
  return entries.map(entry => {
    if (entry === target) return { ...entry, checked: !entry.checked };
    if (target.checked && target.action === "create-dir" &&
        entry.relativePath.startsWith(target.relativePath + "/")) {
      return { ...entry, checked: false };
    }
    if (!target.checked && entry.action === "create-dir" &&
        target.relativePath.startsWith(entry.relativePath + "/")) {
      return { ...entry, checked: true };
    }
    return entry;
  });
}

function compareFiles(
  local: { size: number; modified: string | null },
  remote: { size: number; modified: string | null },
  criteria: SyncCriteria,
  direction: SyncDirection,
): SyncAction {
  let isDifferent = false;

  if (criteria === "size" || criteria === "size+modified") {
    if (local.size !== remote.size) isDifferent = true;
  }

  if (criteria === "modified" || criteria === "size+modified") {
    if (local.modified && remote.modified) {
      // Parse timestamps and compare. Allow 2-second tolerance for FAT32/FTP.
      const localTime = new Date(local.modified).getTime();
      const remoteTime = new Date(remote.modified).getTime();
      const delta = Math.abs(localTime - remoteTime);
      if (Number.isNaN(delta) ? local.modified !== remote.modified : delta > 2000) isDifferent = true;
    } else if (local.modified !== remote.modified) {
      isDifferent = true;
    }
  }

  if (!isDifferent) return "skip";

  return direction === "local-to-remote" ? "upload" : "download";
}
