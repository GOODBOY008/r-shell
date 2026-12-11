import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  /** Called (debounced ~300ms) whenever the expanded set or loaded nodes change. */
  onSaveState?: (expanded: Set<string>, nodes: Map<string, TreeNode[]>) => void;
  /** Called (debounced ~200ms) after the user scrolls the tree container. */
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

export function DirectoryTree({
  loadDirectory,
  currentPath,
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
  const [nodes, setNodes] = useState<Map<string, TreeNode[]>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set(["/"]));
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [focusPath, setFocusPath] = useState<string>(normalizePath(currentPath));
  const rowRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  // Path the tree last auto-scrolled to. Expanding or collapsing a directory
  // rebuilds `visibleRows`, and re-centering on the active row every time
  // yanked the tree away from the folder the user had just expanded.
  const lastAutoScrolledPathRef = useRef<string | null>(null);

  const nodesRef = useRef(nodes);
  const requestsRef = useRef(new Map<string, symbol>());

  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  const loadChildren = useCallback(
    async (path: string, refresh = false) => {
      const normalizedPath = normalizePath(path);
      if (disabled) return;
      if (!refresh && (nodesRef.current.has(normalizedPath) || requestsRef.current.has(normalizedPath))) return;

      // A refresh replaces any earlier request for this path. Connection
      // changes clear all requests so a response from the old host is ignored.
      const request = Symbol();
      requestsRef.current.set(normalizedPath, request);

      setLoading((prev) => {
        const next = new Set(prev);
        next.add(normalizedPath);
        return next;
      });

      try {
        const names = await loadDirectory(normalizedPath);
        if (requestsRef.current.get(normalizedPath) !== request) return;

        const childNodes = names
          .map((name) => ({
            path: childPath(normalizedPath, name),
            name,
          }))
          .sort((a, b) =>
            a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
          );

        setNodes((prev) => {
          const next = new Map(prev);
          next.set(normalizedPath, childNodes);
          return next;
        });
      } catch (err) {
        if (requestsRef.current.get(normalizedPath) === request) {
          notify.error(t('directoryTree.loadFailed'), {
            description: `${normalizedPath}: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      } finally {
        if (requestsRef.current.get(normalizedPath) === request) {
          requestsRef.current.delete(normalizedPath);
          setLoading((prev) => {
            const next = new Set(prev);
            next.delete(normalizedPath);
            return next;
          });
        }
      }
    },
    [loadDirectory, disabled],
  );

  // Reset or restore tree state when the data source changes (connection switch).
  // If the parent supplies cached state (initialExpanded / initialNodes) we
  // restore those — preserving which directories were expanded and already loaded.
  // Without cached state (fresh connection), fall back to clean defaults.
  //
  // Reset the refs before the loading effects below run. Otherwise a cached
  // listing or pending request from the old connection could skip a new load.
  useEffect(() => {
    const newNodes = new Map<string, TreeNode[]>(initialNodes);
    setNodes(newNodes);
    nodesRef.current = newNodes;

    setExpanded(initialExpanded ? new Set(initialExpanded) : new Set(["/"]));
    setLoading(new Set());
    requestsRef.current.clear();

    // Restore cached scroll position after the reset render.
    // The currentPath effect below will scroll to the active row afterwards,
    // which is fine — the active-row scroll takes visual precedence.
    if (typeof initialScrollTop === "number" && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = initialScrollTop;
    }
    // A connection switch resets the tree, so the active path may need to be
    // brought into view again even if it did not change.
    lastAutoScrolledPathRef.current = null;
  }, [loadDirectory, initialExpanded, initialNodes, initialScrollTop]);

  useEffect(() => {
    for (const path of refreshPaths ?? []) {
      void loadChildren(path, true);
    }
  }, [refreshPaths, loadChildren]);

  useEffect(() => {
    const normalized = normalizePath(currentPath);
    setFocusPath(normalized);

    const requiredExpanded = ancestorPaths(normalized);
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const path of requiredExpanded) {
        next.add(path);
      }
      return next;
    });

    for (const path of requiredExpanded) {
      void loadChildren(path);
    }
  }, [currentPath, loadChildren]);

  useEffect(() => {
    if (!disabled) {
      void loadChildren("/");
    }
  }, [disabled, loadChildren]);

  const visibleRows = useMemo<VisibleTreeRow[]>(() => {
    const rows: VisibleTreeRow[] = [];

    const walk = (path: string, depth: number, parent: string | null) => {
      rows.push({ path, name: basename(path), depth, parent });
      if (!expanded.has(path)) return;

      const children = nodes.get(path);
      if (!children) return;

      for (const child of children) {
        walk(child.path, depth + 1, path);
      }
    };

    walk("/", 0, null);
    return rows;
  }, [expanded, nodes]);

  useEffect(() => {
    const normalized = normalizePath(currentPath);
    // Only auto-scroll when the active path changes. `visibleRows` also
    // changes on every expand/collapse; re-running the centering then moved
    // the viewport away from the row the user had just clicked.
    if (lastAutoScrolledPathRef.current === normalized) return;
    const activeRow = rowRefs.current.get(normalized);
    if (activeRow && typeof activeRow.scrollIntoView === "function") {
      activeRow.scrollIntoView({ block: "center", inline: "nearest" });
      lastAutoScrolledPathRef.current = normalized;
    }
  }, [currentPath, visibleRows]);

  // Persist expanded + nodes state to the parent cache (debounced).
  // This allows restoring the exact tree state when the user switches back
  // to this connection later.
  useEffect(() => {
    if (!onSaveState) return;
    const timer = setTimeout(() => {
      onSaveState(expanded, nodes);
    }, 300);
    return () => clearTimeout(timer);
  }, [expanded, nodes, onSaveState]);

  // Persist scroll position to the parent cache (debounced).
  useEffect(() => {
    if (!onSaveScroll) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handleScroll = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        onSaveScroll(container.scrollTop);
      }, 200);
    };
    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScroll);
      if (timer) clearTimeout(timer);
    };
  }, [onSaveScroll]);

  const toggleNode = useCallback(
    (path: string) => {
      const normalized = normalizePath(path);
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(normalized)) {
          next.delete(normalized);
        } else {
          next.add(normalized);
          void loadChildren(normalized);
        }
        return next;
      });
    },
    [loadChildren],
  );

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
      if (next) setFocusPath(next.path);
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = visibleRows[Math.max(safeIndex - 1, 0)];
      if (prev) setFocusPath(prev.path);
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
        tabIndex={0}
        onKeyDown={handleKeyDown}
        data-testid="directory-tree"
      >
        {visibleRows.map((row) => {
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
                style={{ paddingLeft: `${row.depth * 14 + 4}px` }}
                data-testid={`tree-row-${row.path}`}
                  ref={(element) => {
                    rowRefs.current.set(row.path, element);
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
            <div key={row.path} role="treeitem" aria-expanded={canExpand ? isExpanded : undefined}>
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
  );
}
