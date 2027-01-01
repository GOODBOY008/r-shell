import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { notify } from '@/lib/notifications';
import { ChevronRight, Folder, Loader2 } from "lucide-react";
import { Button } from "./ui/button";
import { ContextMenu, ContextMenuTrigger } from "./ui/context-menu";
import { parentPath } from "@/lib/file-entry-types";

interface DirectoryTreeProps {
  /**
   * Given a remote path, resolve and return the names of its immediate
   * sub-directories (not full paths, just names).
   * The component is responsible for building child paths from those names.
   */
  loadDirectory: (path: string) => Promise<string[]>;
  currentPath: string;
  /** A successful listing in the adjacent pane supersedes older tree reads. */
  currentDirectories?: readonly string[];
  onNavigate: (path: string) => void;
  disabled?: boolean;
  renderContextMenu?: (path: string) => React.ReactNode;
  /** Reload these directory listings when the caller completes a mutation. */
  refreshPaths?: readonly string[];
  /**
   * Cached expanded paths to restore on loadDirectory change (connection switch).
   * When provided, the tree uses these instead of resetting to just "/".
   */
  initialExpanded?: Set<string>;
  /**
   * Cached loaded directory nodes to restore on loadDirectory change.
   * When provided, the tree uses these instead of resetting to an empty map.
   */
  initialNodes?: Map<string, TreeNode[]>;
  /** Called whenever the expanded set or loaded nodes change. */
  onSaveState?: (expanded: Set<string>, nodes: Map<string, TreeNode[]>) => void;
  /** Called after the user scrolls the tree container. */
  onSaveScroll?: (scrollTop: number) => void;
  /** Cached scroll top position to restore on connection switch. */
  initialScrollTop?: number;
}

interface TreeNode {
  path: string;
  name: string;
}

interface VisibleTreeRow {
  path: string;
  name: string;
  depth: number;
  parent: string | null;
}

function normalizePath(path: string): string {
  if (!path || path === "") return "/";
  if (path === "/") return "/";
  return path.startsWith("/") ? path : `/${path}`;
}

function childPath(basePath: string, name: string): string {
  return basePath === "/" ? `/${name}` : `${basePath}/${name}`;
}

function basename(path: string): string {
  if (path === "/") return "/";
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function ancestorPaths(path: string): string[] {
  const normalized = normalizePath(path);
  if (normalized === "/") return ["/"];
  const parts = normalized.split("/").filter(Boolean);
  const result = ["/"];
  let acc = "";
  for (let i = 0; i < parts.length - 1; i++) {
    acc += `/${parts[i]}`;
    result.push(acc);
  }
  return result;
}

// Listings and their in-flight requests belong to one directory source.
// Each refresh supersedes only requests for the same path.
function directorySource(
  load: DirectoryTreeProps["loadDirectory"],
  initialNodes: DirectoryTreeProps["initialNodes"],
) {
  const sortedChildren = (path: string, names: readonly string[]) => names
    .map(name => ({ path: childPath(path, name), name }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const listeners = new Set<() => void>();
  let snapshot = { nodes: new Map(initialNodes), loading: new Map<string, symbol>() };
  const publish = (next: typeof snapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    update(path: string, names: readonly string[]) {
      const loading = new Map(snapshot.loading);
      loading.delete(path);
      const nodes = new Map(snapshot.nodes).set(path, sortedChildren(path, names));
      publish({ nodes, loading });
    },
    async load(path: string, refresh: boolean) {
      if (!refresh && (snapshot.nodes.has(path) || snapshot.loading.has(path))) return;
      const request = Symbol();
      publish({ ...snapshot, loading: new Map(snapshot.loading).set(path, request) });
      let children: TreeNode[] | undefined;
      try {
        const names = await load(path);
        if (snapshot.loading.get(path) !== request) return;
        children = sortedChildren(path, names);
      } catch (err) {
        if (listeners.size && snapshot.loading.get(path) === request) throw err;
      } finally {
        if (snapshot.loading.get(path) === request) {
          const loading = new Map(snapshot.loading);
          loading.delete(path);
          const nodes = children ? new Map(snapshot.nodes).set(path, children) : snapshot.nodes;
          publish({ nodes, loading });
        }
      }
    },
  };
}

export function DirectoryTree({
  loadDirectory,
  currentPath,
  currentDirectories,
  onNavigate,
  disabled = false,
  renderContextMenu,
  refreshPaths,
  initialExpanded,
  initialNodes,
  onSaveState,
  onSaveScroll,
  initialScrollTop,
}: DirectoryTreeProps) {
  const { t } = useTranslation();
  const source = useMemo(() => directorySource(loadDirectory, initialNodes), [loadDirectory, initialNodes]);
  const { nodes, loading } = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const [expanded, setExpanded] = useState(() => new Set(initialExpanded));
  const [focusPath, setFocusPath] = useState(normalizePath(currentPath));
  const [previous, setPrevious] = useState<{
    source: typeof source;
    initialExpanded: typeof initialExpanded;
    currentPath: string;
    disabled: boolean;
  } | null>(null);
  const reset = !previous || previous.source !== source || previous.initialExpanded !== initialExpanded;
  if (reset || previous.currentPath !== currentPath || previous.disabled !== disabled) {
    setPrevious({ source, initialExpanded, currentPath, disabled });
    setFocusPath(normalizePath(currentPath));
    const next = new Set(reset ? initialExpanded : expanded);
    for (const path of ancestorPaths(currentPath)) next.add(path);
    setExpanded(next);
  }
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [offset, setOffset] = useState(0);
  const [pageSize, setPageSize] = useState(32);
  const rowHeight = 24;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  // Path the tree last auto-scrolled to. Expanding or collapsing a directory
  // rebuilds `visibleRows`, and re-centering on the active row every time
  // yanked the tree away from the folder the user had just expanded.
  const lastAutoScrolledPathRef = useRef<string | null>(null);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const measure = () => setPageSize(Math.max(12, Math.ceil(container.clientHeight / rowHeight)));
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    measure();
    return () => observer.disconnect();
  }, []);

  const loadChildren = useCallback(
    async (path: string, refresh = false) => {
      if (disabled) return;
      const normalized = normalizePath(path);
      try {
        await source.load(normalized, refresh);
      } catch (err) {
        notify.error(t('directoryTree.loadFailed'), {
          description: `${normalized}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [source, disabled, t],
  );

  useEffect(() => {
    if (typeof initialScrollTop === "number" && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = initialScrollTop;
      setOffset(Math.floor(initialScrollTop / rowHeight));
    }
    lastAutoScrolledPathRef.current = initialScrollTop === undefined ? null : normalizePath(currentPath);
    // Restore only when a different tree is mounted. Navigation must still reveal the active folder.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, initialExpanded, initialScrollTop]);

  useEffect(() => {
    if (currentDirectories) source.update(normalizePath(currentPath), currentDirectories);
  }, [source, currentPath, currentDirectories]);

  useEffect(() => {
    for (const path of refreshPaths ?? []) void loadChildren(path, true);
  }, [refreshPaths, loadChildren]);

  useEffect(() => {
    // list_files opens a new SSH channel. A direct jump into a deep path
    // must leave capacity for the terminal, monitoring and file operations.
    const parents = ancestorPaths(currentPath);
    let cancelled = false;
    const batchSize = 2;
    async function loadParents() {
      for (let i = 0; !cancelled && i < parents.length; i += batchSize) {
        await Promise.all(parents.slice(i, i + batchSize).map(path => loadChildren(path)));
      }
    }
    void loadParents();
    return () => { cancelled = true; };
  }, [currentPath, loadChildren]);

  const { visibleRows, maxDepth } = useMemo(() => {
    const rows: VisibleTreeRow[] = [];
    let maxDepth = 1;

    const walk = (path: string, depth: number, parent: string | null) => {
      maxDepth = Math.max(maxDepth, depth);
      rows.push({ path, name: basename(path), depth, parent });
      if (!expanded.has(path)) return;

      const children = nodes.get(path);
      if (!children) return;

      for (const child of children) {
        walk(child.path, depth + 1, path);
      }
    };

    walk("/", 0, null);
    return { visibleRows: rows, maxDepth };
  }, [expanded, nodes]);

  const windowed = visibleRows.length > 160;
  const start = windowed ? Math.max(0, Math.min(offset, visibleRows.length - pageSize) - 8) : 0;
  const end = windowed ? Math.min(visibleRows.length, start + pageSize + 16) : visibleRows.length;
  const reveal = useCallback((path: string) => {
    const node = rowRefs.current.get(path);
    if (node) {
      node.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      return true;
    }
    const index = visibleRows.findIndex(row => row.path === path);
    const viewport = scrollContainerRef.current;
    if (index < 0 || !viewport) return false;
    viewport.scrollTop = Math.max(0, index - Math.floor(pageSize / 2)) * rowHeight;
    setOffset(Math.floor(viewport.scrollTop / rowHeight));
    return true;
  }, [visibleRows, pageSize]);

  useEffect(() => {
    const normalized = normalizePath(currentPath);
    // Only auto-scroll when the active path changes. `visibleRows` also
    // changes on every expand/collapse; re-running the centering then moved
    // the viewport away from the row the user had just clicked.
    if (lastAutoScrolledPathRef.current === normalized) return;
    if (reveal(normalized)) lastAutoScrolledPathRef.current = normalized;
  }, [currentPath, reveal]);

  // The parent keeps immutable sets/maps in memory. Save references promptly
  // so switching tabs immediately after a scroll or click loses no changes.
  useEffect(() => {
    onSaveState?.(expanded, nodes);
  }, [expanded, nodes, onSaveState]);

  const toggleNode = (path: string) => {
    const normalized = normalizePath(path);
    const next = new Set(expanded);
    if (next.has(normalized)) {
      next.delete(normalized);
    } else {
      next.add(normalized);
      void loadChildren(normalized);
    }
    setExpanded(next);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || !e.currentTarget.contains(e.target as Node) || visibleRows.length === 0) return;

    const activePath = normalizePath(focusPath || currentPath || "/");
    const currentIndex = visibleRows.findIndex((row) => row.path === activePath);
    const safeIndex = currentIndex >= 0 ? currentIndex : 0;
    const row = visibleRows[safeIndex];
    if (!row) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = visibleRows[Math.min(safeIndex + 1, visibleRows.length - 1)];
      if (next) { setFocusPath(next.path); reveal(next.path); }
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = visibleRows[Math.max(safeIndex - 1, 0)];
      if (prev) { setFocusPath(prev.path); reveal(prev.path); }
      return;
    }

    if (e.key === "ArrowRight") {
      e.preventDefault();
      if (!expanded.has(row.path)) {
        toggleNode(row.path);
      } else {
        onNavigate(row.path);
      }
      return;
    }

    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (row.path !== "/" && expanded.has(row.path)) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(row.path);
          return next;
        });
      } else if (row.parent) {
        setFocusPath(row.parent);
      } else if (row.path !== "/") {
        setFocusPath(parentPath(row.path));
      }
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      onNavigate(row.path);
    }
  };

  const selectedPath = normalizePath(currentPath);

  return (
    <div className="h-full w-full flex flex-col overflow-hidden rounded-lg ring-1 ring-inset ring-border bg-background/80 shadow-xs">
      <div className="px-2 py-1 flex items-center border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground backdrop-blur-xs supports-backdrop-filter:bg-background/55">
        {t('directoryTree.directories')}
      </div>
      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-auto p-1.5 outline-hidden scrollbar-gutter-stable"
        role="tree"
        onScroll={event => {
          if (windowed) setOffset(Math.floor(event.currentTarget.scrollTop / rowHeight));
          onSaveScroll?.(event.currentTarget.scrollTop);
        }}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        data-testid="directory-tree"
      >
        <div role="none" style={windowed ? { minHeight: visibleRows.length * rowHeight, paddingBlockStart: start * rowHeight } : undefined}>
          {visibleRows.slice(start, end).map((row) => {
            const hasLoadedChildren = nodes.has(row.path);
            const childCount = nodes.get(row.path)?.length ?? 0;
            const isExpanded = expanded.has(row.path);
            const isLoading = loading.has(row.path);
            const isSelected = row.path === selectedPath;
            const isFocused = row.path === focusPath;
            const canExpand = row.path === "/" || !hasLoadedChildren || childCount > 0;

            const rowContent = (
                <div
                  className={`group flex items-center rounded-sm ${
                    isSelected
                      ? "bg-accent"
                      : isFocused
                        ? "bg-muted"
                        : "hover:bg-muted/60"
                  }`}
                  // Scale all levels together so a narrow tree still has room for names.
                  style={{ paddingInlineStart: `calc(4px + min(${row.depth * 14}px, ${(row.depth / maxDepth) * 35}%))` }}
                  data-testid={`tree-row-${row.path}`}
                    ref={(element) => {
                      if (element) rowRefs.current.set(row.path, element);
                      else rowRefs.current.delete(row.path);
                    }}
                >
                  <Button
                    variant="ghost"
                    size="icon"
                      className="h-6 w-6 shrink-0"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (canExpand) {
                        toggleNode(row.path);
                      }
                    }}
                    title={isExpanded ? t('directoryTree.collapse', { name: row.name }) : t('directoryTree.expand', { name: row.name })}
                    aria-label={isExpanded ? t('directoryTree.collapse', { name: row.name }) : t('directoryTree.expand', { name: row.name })}
                    disabled={!canExpand || disabled}
                  >
                    <ChevronRight
                      className={`h-3 w-3 transition-transform ${isExpanded ? "rotate-90" : "rotate-0"}`}
                    />
                  </Button>

                  <button
                    type="button"
                    className="flex-1 min-w-0 h-6 pr-2 text-left text-sm flex items-center gap-2"
                    onClick={() => {
                      setFocusPath(row.path);
                      onNavigate(row.path);
                    }}
                    title={row.path}
                    aria-label={t('directoryTree.navigateTo', { path: row.path })}
                    disabled={disabled}
                  >
                    <Folder className="h-4 w-4 text-blue-500 shrink-0" />
                    <span className="truncate">{row.name}</span>
                    {isLoading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
                  </button>
                </div>
            );

            return (
              <div
                key={row.path}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-selected={isSelected}
                aria-expanded={canExpand ? isExpanded : undefined}
              >
                {renderContextMenu ? (
                  <ContextMenu>
                    <ContextMenuTrigger asChild disabled={disabled}>{rowContent}</ContextMenuTrigger>
                    {renderContextMenu(row.path)}
                  </ContextMenu>
                ) : rowContent}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
