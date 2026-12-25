import React, { useCallback, useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, ChevronDown, Folder, FolderOpen, FolderSync, FolderLock, Globe, Link, Star, Monitor, MonitorUp, ScreenShare, Server, HardDrive, Plus, Pencil, Copy, Trash2, FolderPlus, FolderEdit, Zap, Clock, Search, X, ArrowUpRight, FileDown, KeyRound } from 'lucide-react';
import { Button } from './ui/button';
import { currentPlatformIsMac } from '@/lib/keyboard-shortcut-model';
import { Badge } from './ui/badge';
import { Separator } from './ui/separator';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { ConnectionStorageManager, type ConnectionTreeNode as ConnectionNode } from '../lib/connection-storage';
import type { RecentConnection } from '../lib/use-recent-connections';
import { savedWebAddress } from '../lib/use-web-launcher';
import { DEFAULT_BAUD_RATE, isStreamProtocol, isSupportedProtocol } from '../lib/protocol-config';
import { SshConfigImportDialog } from './ssh-config-import-dialog';
import { SharedCredentialManager } from './shared-credential-manager';
import { FolderCredentialMenu } from './folder-credential-menu';
import { ConnectionNotes } from './connection-notes';
import {
  applyCollapsedState,
  collectCollapsedFolderIds,
  connectionAncestorIds,
  loadCollapsedFolderIds,
  saveCollapsedFolderIds,
} from '../lib/folder-expansion';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from './ui/context-menu';
import { notify } from '@/lib/notifications';
import { formatKeyboardShortcut } from '../lib/keyboard-shortcuts';
import { useShortcutBindings } from '../lib/shortcut-registry';
import { useConnectionListAppearance } from '../lib/connection-list-appearance';
import { cn } from '@/lib/utils';

export interface DetachedSession {
  terminalOnly?: boolean;
  connectionId: string;
  name: string;
  host?: string;
  username?: string;
  protocol?: string;
  originalConnectionId?: string;
  detachedAt?: number;
}

interface ConnectionManagerProps {
  onConnectionSelect: (connection: ConnectionNode) => void;
  onConnectionConnect?: (connection: ConnectionNode) => void;
  selectedConnectionId: string | null;
  /** The session shown in the status bar, independent of the selection for details. */
  currentSession?: { connectionId: string; savedConnectionId?: string } | null;
  activeConnections?: Set<string>;
  refreshTrigger?: number;
  onNewConnection?: (folderPath?: string) => void;
  onEditConnection?: (connection: ConnectionNode) => void;
  onDeleteConnection?: (connectionId: string) => void;
  onDuplicateConnection?: (connection: ConnectionNode) => void;
  recentConnections?: RecentConnection[];
  onQuickConnect?: (connectionId: string) => void;
  /** Xshell-style detached (background) sessions — reattach or terminate. */
  detachedSessions?: DetachedSession[];
  onReattachSession?: (session: DetachedSession) => void;
  onCloseDetachedSession?: (connectionId: string) => void;
}

type DropPosition = 'before' | 'after' | 'inside';
const ROOT_DROP_ID = '__root__';
const DETAILS_MAX_PERCENT = 35;

// Selecting a row can grow the details panel and scroll a different host
// under the pointer before the second click. Hold only the panel's height
// while a double click is likely, and only when a visible row could move.
function keepClickTargetStable(details: HTMLElement, clicked: Element, current: HTMLElement | null) {
  if (!details.animate || !details.parentElement) return;
  const panel = details.getBoundingClientRect();
  const maxHeight = details.parentElement.clientHeight * DETAILS_MAX_PERCENT / 100;
  const safeBottom = panel.bottom - maxHeight;
  const currentBottom = current?.getBoundingClientRect().bottom ?? 0;
  if (clicked.getBoundingClientRect().bottom <= safeBottom
    && (currentBottom <= safeBottom || currentBottom > panel.top + 1)) return;
  const height = `${panel.height}px`;
  details.animate({ height: [height, height] }, 400);
}

function revealCurrentRow(tree: HTMLElement, row: HTMLElement, previousHeight?: number) {
  const height = tree.clientHeight;
  if (!height) return;
  const top = tree.getBoundingClientRect().top + tree.clientTop;
  const bottom = top + height;
  let target = row.getBoundingClientRect();

  // When details grow, keep both previously visible rows in view. If they
  // no longer fit, give the user's explicit selection priority.
  if (previousHeight) {
    const wasVisible = (rect: DOMRect) => rect.top >= top - 1 && rect.bottom <= top + previousHeight + 1;
    if (!wasVisible(target)) return;
    const selected = tree.querySelector('[aria-pressed="true"]')?.closest('[data-conn-node-id]')?.getBoundingClientRect();
    if (selected && wasVisible(selected)
      && (selected.bottom > target.bottom || target.bottom - selected.top > height)) {
      target = selected;
    }
  }

  if (target.top < top) tree.scrollTop += target.top - top;
  else if (target.bottom > bottom) tree.scrollTop += target.bottom - bottom;
}

// Keep relative times fresh without re-rendering the whole tree every minute.
function LastConnected({ iso }: { iso: string }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  const date = new Date(iso);
  const elapsedMs = now - date.getTime();
  const recent = elapsedMs < 24 * 60 * 60_000;

  useEffect(() => {
    if (!recent) return;
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [recent]);

  if (Number.isNaN(elapsedMs)) return null;
  if (elapsedMs < 60_000) return t('welcome.timeAgo.justNow');
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) return t('welcome.timeAgo.minutes', { count: minutes });
  if (recent) return t('welcome.timeAgo.hours', { count: Math.floor(minutes / 60) });
  // A fixed YYYY-MM-DD HH:mm is unambiguous across locales.
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function ConnectionManager({
  onConnectionSelect,
  onConnectionConnect,
  selectedConnectionId,
  currentSession,
  activeConnections,
  refreshTrigger = 0,
  onNewConnection,
  onEditConnection,
  onDeleteConnection,
  onDuplicateConnection,
  recentConnections = [],
  onQuickConnect,
  detachedSessions = [],
  onReattachSession,
  onCloseDetachedSession,
}: ConnectionManagerProps) {
  const { t } = useTranslation();
  const { connectionListFontSize, showConnectionHost } = useConnectionListAppearance();
  const connectionNameStyle = { fontSize: connectionListFontSize, lineHeight: 1.3 };
  const connectionHostStyle = { fontSize: Math.max(10, connectionListFontSize - 2), lineHeight: 1.3 };
  // Badge follows the customizable binding (shortcut registry), not a fixed chord.
  const shortcutBindings = useShortcutBindings();
  const newConnectionShortcut = formatKeyboardShortcut(
    shortcutBindings.newSession,
    currentPlatformIsMac(),
  );
  // Load connections from storage
  // The storage backend returns every folder expanded; reapply the folders
  // the user collapsed so the tree survives rebuilds and app restarts.
  const loadConnections = useCallback((): ConnectionNode[] => {
    const tree = ConnectionStorageManager.buildConnectionTree(activeConnections);
    return tree.length > 0 ? applyCollapsedState(tree, loadCollapsedFolderIds()) : [];
  }, [activeConnections]);

  const [connections, setConnections] = useState<ConnectionNode[]>(loadConnections);

  const [sshImportOpen, setSshImportOpen] = useState(false);
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Folder management state
  const [newFolderDialogOpen, setNewFolderDialogOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderParentPath, setNewFolderParentPath] = useState<string | undefined>(undefined);
  const [deleteFolderDialogOpen, setDeleteFolderDialogOpen] = useState(false);
  const [folderToDelete, setFolderToDelete] = useState<{ path: string; name: string } | null>(null);
  const [renameFolderDialogOpen, setRenameFolderDialogOpen] = useState(false);
  const [folderToRename, setFolderToRename] = useState<{ path: string; name: string; parentPath?: string } | null>(null);
  const [renameFolderNewName, setRenameFolderNewName] = useState('');

  // Drag and drop state (pointer-based — HTML5 DnD is unusable in WKWebView)
  const [draggedItem, setDraggedItem] = useState<{ node: ConnectionNode; type: 'connection' | 'folder' } | null>(null);
  const [dropTarget, setDropTarget] = useState<{ nodeId: string; position: DropPosition } | null>(null);
  const [dragGhost, setDragGhost] = useState<{ x: number; y: number; name: string; type: 'connection' | 'folder' } | null>(null);
  const suppressClickRef = useRef(false);
  const treeContainerRef = useRef<HTMLDivElement>(null);
  const currentRowRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLDivElement>(null);
  const firstClickId = useRef<string | null>(null);

  const query = searchQuery.trim().toLocaleLowerCase();
  const searching = !!query;
  const currentConnectionId = currentSession?.savedConnectionId ?? currentSession?.connectionId;
  const currentAncestors = useMemo(
    () => currentConnectionId ? connectionAncestorIds(connections, currentConnectionId) : null,
    [connections, currentConnectionId],
  );
  // A session can appear before its saved record is loaded. Its live id also
  // distinguishes two tabs that share a single saved connection.
  const sessionId = currentAncestors ? currentSession?.connectionId : undefined;
  const [manualFolds, setManualFolds] = useState<{ sessionId: string; ids: Set<string> } | null>(null);
  if (manualFolds && (manualFolds.sessionId !== sessionId || searching)) {
    setManualFolds(null);
  }

  // Scroll just this viewport, without focusing the row or following status
  // updates, unrelated folder toggles, or each keystroke in the search box.
  const previousSessionId = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const tree = treeContainerRef.current;
    const switched = previousSessionId.current !== sessionId;
    previousSessionId.current = sessionId;
    if (!tree || !sessionId) return;
    if (currentRowRef.current && (switched || !searching)) {
      revealCurrentRow(tree, currentRowRef.current);
    }
    if (typeof ResizeObserver === 'undefined') return;
    let previousHeight = tree.clientHeight;
    const observer = new ResizeObserver(() => {
      const height = tree.clientHeight;
      if (currentRowRef.current && (!previousHeight || height < previousHeight)) {
        revealCurrentRow(tree, currentRowRef.current, previousHeight);
      }
      previousHeight = height;
    });
    observer.observe(tree);
    return () => observer.disconnect();
  }, [sessionId, currentConnectionId, searching]);

  // Reload saved records after sync as well as session changes, preserving
  // expand state without reconnecting or replacing active sessions.
  useEffect(() => {
    const refresh = () => {
      const newTree = loadConnections();
      setConnections(prev => {
        // Merge isExpanded from the previous tree to preserve the user's
        // expand/collapse state across tree rebuilds (the storage backend
        // always returns isExpanded: true).
        const mergeExpanded = (newNodes: ConnectionNode[]): ConnectionNode[] =>
          newNodes.map(newNode => {
            const prevNode = prev.find(n => n.id === newNode.id);
            const merged: ConnectionNode = {
              ...newNode,
              isExpanded: prevNode !== undefined ? prevNode.isExpanded : newNode.isExpanded,
            };
            if (newNode.children && prevNode?.children) {
              merged.children = mergeExpanded(newNode.children);
            }
            return merged;
          });
        return mergeExpanded(newTree);
      });
    };
    refresh();
    window.addEventListener('rshell-connections-changed', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener('rshell-connections-changed', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [loadConnections, refreshTrigger]);

  // Handle connection deletion
  const handleDelete = (connectionId: string) => {
    if (ConnectionStorageManager.deleteConnection(connectionId)) {
      setConnections(loadConnections());
      notify.success(t('connectionManager.connectionDeleted'));
      if (onDeleteConnection) {
        onDeleteConnection(connectionId);
      }
    } else {
      notify.error(t('connectionManager.failedToDeleteConnection'));
    }
  };

  const copyWebUrl = async (id: string) => {
    // Only explicit copies expose the full address. Re-read it in case the
    // record was changed or removed while the menu was open.
    try {
      const url = savedWebAddress(id);
      if (!url) {
        notify.error(t('webConnection.launch.invalid'));
        return;
      }
      await writeText(url);
      notify.success(t('webConnection.tree.copied'));
    } catch {
      notify.error(t('webConnection.tree.copyFailed'));
    }
  };

  // Handle connection duplication
  const handleDuplicate = (node: ConnectionNode) => {
    if (node.type === 'connection' && node.host) {
      // Load the full connection data to get authentication credentials
      const connectionData = ConnectionStorageManager.getConnection(node.id);
      if (connectionData) {
        // Duplicate from the full saved record so advanced/protocol-specific
        // fields are carried over (previously only auth + proxy were copied,
        // silently dropping ftpsEnabled, SSH keepalive/compression, RDP/VNC
        // settings, and favorite/color/tags/description). saveConnection is a
        // full spread of Omit<ConnectionData,'id'|'createdAt'>.
        const { id: _id, createdAt: _createdAt, sshConfigSource: _source, ...rest } = connectionData;
        const duplicated = ConnectionStorageManager.saveConnection({
          ...rest,
          // Duplicating the definition does not opt a second host into listening.
          forwardRules: rest.forwardRules?.map(rule => ({ ...rule, ruleId: crypto.randomUUID(), startOnConnect: false })),
          name: `${connectionData.name}${t('connectionManager.copySuffix')}`,
        });
        setConnections(loadConnections());
        notify.success(t('connectionManager.duplicated', { name: duplicated.name }));
        if (onDuplicateConnection) {
          onDuplicateConnection(node);
        }
      }
    }
  };

  // Handle creating new folder
  const handleCreateFolder = () => {
    if (!newFolderName.trim()) {
      notify.error(t('connectionManager.folderNameEmpty'));
      return;
    }

    try {
      ConnectionStorageManager.createFolder(newFolderName.trim(), newFolderParentPath);
      setConnections(loadConnections());
      notify.success(t('connectionManager.folderCreated', { name: newFolderName }));
      setNewFolderDialogOpen(false);
      setNewFolderName('');
      setNewFolderParentPath(undefined);
    } catch (_error) {
      notify.error(t('connectionManager.failedToCreateFolder'));
    }
  };

  // Handle deleting folder
  const handleDeleteFolder = () => {
    if (!folderToDelete) return;

    if (ConnectionStorageManager.deleteFolder(folderToDelete.path, true)) {
      setConnections(loadConnections());
      notify.success(t('connectionManager.folderDeleted', { name: folderToDelete.name }));
      setDeleteFolderDialogOpen(false);
      setFolderToDelete(null);
    } else {
      notify.error(t('connectionManager.failedToDeleteFolder'));
    }
  };

  // Open new folder dialog
  const openNewFolderDialog = (parentPath?: string) => {
    setNewFolderParentPath(parentPath);
    setNewFolderDialogOpen(true);
  };

  // Handle renaming folder
  const handleRenameFolder = () => {
    if (!folderToRename || !renameFolderNewName.trim()) {
      notify.error(t('connectionManager.folderNameEmpty'));
      return;
    }

    try {
      const newName = renameFolderNewName.trim();
      // Reuse the move path to preserve folder IDs and local defaults on rename.
      if (!ConnectionStorageManager.moveFolderRecursive(
        folderToRename.path, folderToRename.parentPath, newName,
      )) {
        notify.error(t('connectionManager.failedToRenameFolder'));
        return;
      }

      setConnections(loadConnections());
      notify.success(t('connectionManager.folderRenamed', { name: newName }));
      setRenameFolderDialogOpen(false);
      setFolderToRename(null);
      setRenameFolderNewName('');
    } catch (error) {
      notify.error(t('connectionManager.failedToRenameFolder'), {
        description: error instanceof Error ? error.message : 'Unable to rename folder.',
      });
    }
  };

  // Open rename folder dialog
  const openRenameFolderDialog = (path: string, name: string, parentPath?: string) => {
    setFolderToRename({ path, name, parentPath });
    setRenameFolderNewName(name);
    setRenameFolderDialogOpen(true);
  };

  // Open delete folder dialog
  const openDeleteFolderDialog = (path: string, name: string) => {
    setFolderToDelete({ path, name });
    setDeleteFolderDialogOpen(true);
  };

  // ── Pointer-based drag and drop (HTML5 DnD does not fire drop events in WKWebView) ──

  // Find a node's context in the tree: its parent path and same-type siblings
  const findNodeContext = (
    nodes: ConnectionNode[],
    nodeId: string,
    parentPath?: string
  ): { parentPath: string | undefined; sameTypeSiblings: ConnectionNode[] } | null => {
    const idx = nodes.findIndex(n => n.id === nodeId);
    if (idx !== -1) {
      return {
        parentPath,
        sameTypeSiblings: nodes.filter(n => n.type === nodes[idx].type),
      };
    }
    for (const n of nodes) {
      if (n.children) {
        const found = findNodeContext(n.children, nodeId, n.path);
        if (found) return found;
      }
    }
    return null;
  };

  // Find a node by id in the tree
  const findNodeById = (nodes: ConnectionNode[], id: string): ConnectionNode | null => {
    for (const n of nodes) {
      if (n.id === id) return n;
      if (n.children) {
        const found = findNodeById(n.children, id);
        if (found) return found;
      }
    }
    return null;
  };

  // Guard: dropping a folder into its own subtree is invalid
  const isInvalidFolderTarget = (draggedNode: ConnectionNode, targetNode: ConnectionNode): boolean => {
    if (draggedNode.type !== 'folder') return false;
    const draggedPath = draggedNode.path!;
    if (targetNode.type === 'folder' && (targetNode.path === draggedPath || targetNode.path?.startsWith(draggedPath + '/'))) {
      return true;
    }
    if (targetNode.type === 'connection') {
      const ctx = findNodeContext(connections, targetNode.id);
      const connParent = ctx?.parentPath ?? 'All Connections';
      if (connParent === draggedPath || connParent.startsWith(draggedPath + '/')) return true;
    }
    return false;
  };

  // Compute before/after/inside from pointer Y within a row
  const calcDropPosition = (targetNode: ConnectionNode, rowEl: HTMLElement, clientY: number): DropPosition => {
    if (targetNode.path === 'All Connections') return 'inside'; // root only accepts inside
    const rect = rowEl.getBoundingClientRect();
    const ratio = (clientY - rect.top) / rect.height;
    if (targetNode.type === 'folder') {
      return ratio < 0.25 ? 'before' : ratio > 0.75 ? 'after' : 'inside';
    }
    return ratio < 0.5 ? 'before' : 'after';
  };

  // Hit-test the element stack for a connection tree row
  const findRowAtPoint = (x: number, y: number): HTMLElement | null => {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.hasAttribute('data-conn-node-id')) return el as HTMLElement;
    }
    return null;
  };

  const isOverTreeContainer = (x: number, y: number): boolean => {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.hasAttribute('data-conn-tree-container')) return true;
    }
    return false;
  };

  // Update drop indicator from pointer position during drag
  const updateDropTargetFromPoint = (x: number, y: number, draggedNode: ConnectionNode) => {
    const rowEl = findRowAtPoint(x, y);
    if (rowEl) {
      const targetId = rowEl.getAttribute('data-conn-node-id')!;
      if (targetId === draggedNode.id) {
        setDropTarget(null);
        return;
      }
      const targetNode = findNodeById(connections, targetId);
      if (!targetNode || isInvalidFolderTarget(draggedNode, targetNode)) {
        setDropTarget(null);
        return;
      }
      const position = calcDropPosition(targetNode, rowEl, y);
      setDropTarget(prev =>
        prev?.nodeId === targetId && prev.position === position ? prev : { nodeId: targetId, position }
      );
      return;
    }
    // Empty space inside the tree container → drop to root
    if (isOverTreeContainer(x, y)) {
      setDropTarget(prev =>
        prev?.nodeId === ROOT_DROP_ID ? prev : { nodeId: ROOT_DROP_ID, position: 'inside' }
      );
      return;
    }
    setDropTarget(null);
  };

  // Execute the drop at the pointer position
  const performDropAtPoint = (x: number, y: number, draggedNode: ConnectionNode) => {
    const rowEl = findRowAtPoint(x, y);
    if (rowEl) {
      const targetId = rowEl.getAttribute('data-conn-node-id')!;
      if (targetId === draggedNode.id) return;
      const targetNode = findNodeById(connections, targetId);
      if (!targetNode) return;
      const position = calcDropPosition(targetNode, rowEl, y);
      executeDrop(draggedNode, targetNode, position);
    } else if (isOverTreeContainer(x, y)) {
      executeDrop(draggedNode, undefined, 'inside');
    }
  };

  const handleNodePointerDown = (e: React.PointerEvent, node: ConnectionNode) => {
    if (e.button !== 0) return; // left button only
    if (node.path === 'All Connections') return; // root folder is not draggable

    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;
    const DRAG_THRESHOLD = 5;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;

      if (!dragging) {
        if (Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return;
        dragging = true;
        suppressClickRef.current = true;
        setDraggedItem({ node, type: node.type });
        document.body.style.userSelect = 'none';
      }

      setDragGhost({ x: ev.clientX, y: ev.clientY, name: node.name, type: node.type });
      updateDropTargetFromPoint(ev.clientX, ev.clientY, node);

      // Auto-scroll the tree near vertical edges
      const container = treeContainerRef.current;
      if (container) {
        const rect = container.getBoundingClientRect();
        const EDGE = 40;
        const SPEED = 10;
        if (ev.clientY < rect.top + EDGE) {
          container.scrollTop -= SPEED;
        } else if (ev.clientY > rect.bottom - EDGE) {
          container.scrollTop += SPEED;
        }
      }
    };

    const onUp = (ev: PointerEvent | FocusEvent) => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      document.body.style.userSelect = '';

      if (dragging) {
        const clientX = 'clientX' in ev ? ev.clientX : 0;
        const clientY = 'clientY' in ev ? ev.clientY : 0;
        if (clientX || clientY) {
          performDropAtPoint(clientX, clientY, node);
        }
      }

      setDraggedItem(null);
      setDropTarget(null);
      setDragGhost(null);
      // Release click suppression after the synthetic click has fired
      setTimeout(() => { suppressClickRef.current = false; }, 0);
    };

    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  };

  const executeDrop = (draggedNode: ConnectionNode, targetNode?: ConnectionNode, position: DropPosition = 'inside') => {
    // Connections never accept 'inside' drops
    if (targetNode?.type === 'connection' && position === 'inside') {
      position = 'after';
    }

    // Resolve target parent path and insertion index among same-type siblings
    let targetParentPath: string | undefined;
    let newIndex: number;

    if (!targetNode) {
      // Dropped on empty container space → move into 'All Connections' at end
      targetParentPath = 'All Connections';
      const rootNode = connections.find(n => n.path === 'All Connections');
      newIndex = rootNode?.children?.filter(c => c.type === draggedNode.type).length ?? 0;
    } else if (position === 'inside') {
      // Dropped into a folder
      targetParentPath = targetNode.path!;
      newIndex = targetNode.children?.filter(c => c.type === draggedNode.type).length ?? 0;
    } else {
      // Dropped before/after a sibling node
      const ctx = findNodeContext(connections, targetNode.id);
      if (!ctx) return;
      targetParentPath = ctx.parentPath;
      const siblingsWithoutDragged = ctx.sameTypeSiblings.filter(s => s.id !== draggedNode.id);
      const targetIndexInFiltered = siblingsWithoutDragged.findIndex(s => s.id === targetNode.id);
      newIndex = position === 'before' ? targetIndexInFiltered : targetIndexInFiltered + 1;
    }

    // Guard: cannot move a folder into its own subtree
    if (draggedNode.type === 'folder' && targetParentPath !== undefined) {
      const draggedPath = draggedNode.path!;
      if (targetParentPath === draggedPath || targetParentPath.startsWith(draggedPath + '/')) {
        notify.error(t('connectionManager.cannotMoveIntoOwn'));
        return;
      }
    }

    // Skip no-op drops (same parent, same position)
    const draggedCtx = findNodeContext(connections, draggedNode.id);
    if (draggedCtx) {
      const currentParent = draggedCtx.parentPath ?? 'All Connections';
      const resolvedTarget = targetParentPath ?? 'All Connections';
      if (currentParent === resolvedTarget) {
        const currentIndex = draggedCtx.sameTypeSiblings.findIndex(s => s.id === draggedNode.id);
        if (currentIndex === newIndex) {
          return;
        }
      }
    }

    const sourceParentPath = draggedNode.type === 'connection'
      ? (ConnectionStorageManager.getConnection(draggedNode.id)?.folder || 'All Connections')
      : ConnectionStorageManager.getFolders().find(f => f.id === draggedNode.id)?.parentPath;

    let success: boolean;
    if (draggedNode.type === 'connection') {
      success = ConnectionStorageManager.reorderItem(draggedNode.id, 'connection', targetParentPath, newIndex);
    } else {
      // Move folder recursively (rewrites all nested paths), then set position
      success = ConnectionStorageManager.moveFolderRecursive(draggedNode.path!, targetParentPath);
      if (success) {
        success = ConnectionStorageManager.reorderItem(draggedNode.id, 'folder', targetParentPath, newIndex);
      }
    }

    if (success) {
      setConnections(loadConnections());
      // Only show a toast when the item changed parent folder
      const resolvedTargetParent = targetParentPath ?? 'All Connections';
      if (sourceParentPath !== targetParentPath) {
        if (resolvedTargetParent === 'All Connections') {
          notify.success(t('connectionManager.movedToRoot', { name: draggedNode.name }));
        } else {
          const targetName = position === 'inside' && targetNode
            ? targetNode.name
            : targetParentPath?.split('/').pop() ?? 'All Connections';
          if (draggedNode.type === 'connection') {
            notify.success(t('connectionManager.movedConnection', { source: draggedNode.name, target: targetName }));
          } else {
            notify.success(t('connectionManager.movedFolder', { source: draggedNode.name, target: targetName }));
          }
        }
      }
    } else {
      notify.error(t('connectionManager.failedToReorder'));
    }
  };

  const selectedConnection = selectedConnectionId === null ? null : findNodeById(connections, selectedConnectionId);
  const selectedWeb = selectedConnection?.protocol === 'WEB';
  const isSerial = selectedConnection?.protocol === 'Serial';

  const toggleExpanded = (folder: ConnectionNode) => {
    // Toggle the displayed state. Other folders revealed for the session
    // must retain their original collapsed flags when saving preferences.
    if (folder.isExpanded && sessionId && currentAncestors?.has(folder.id)) {
      setManualFolds({ sessionId, ids: new Set(manualFolds?.ids).add(folder.id) });
    }
    const updateNode = (nodes: ConnectionNode[]): ConnectionNode[] => {
      return nodes.map(node => {
        if (node.id === folder.id) {
          return { ...node, isExpanded: !folder.isExpanded };
        }
        if (node.children) {
          return { ...node, children: updateNode(node.children) };
        }
        return node;
      });
    };
    const next = updateNode(connections);
    // Persist on every change (folders that no longer exist drop out here).
    saveCollapsedFolderIds(collectCollapsedFolderIds(next));
    setConnections(next);
  };

  const getIcon = (node: ConnectionNode) => {
    if (node.type === 'folder') {
      return node.isExpanded ? <FolderOpen className="w-4 h-4" /> : <Folder className="w-4 h-4" />;
    }

    switch (node.protocol) {
      case 'WEB':
        return <Globe className="w-4 h-4 text-primary" />;
      case 'SSH':
        return <Server className="w-4 h-4 text-primary" />;
      case 'RDP':
        return <MonitorUp className="w-4 h-4 text-sky-600 dark:text-sky-400" />;
      case 'VNC':
        return <ScreenShare className="w-4 h-4 text-violet-600 dark:text-violet-400" />;
      case 'FTP':
        return <FolderSync className="w-4 h-4 text-amber-600 dark:text-amber-400" />;
      case 'SFTP':
        return <FolderLock className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />;
      case 'CMD':
      case 'PowerShell':
      case 'Shell':
        return <Monitor className="w-4 h-4 text-blue-500" />;
      case 'WSL':
        return <HardDrive className="w-4 h-4 text-orange-500" />;
      default:
        return <Monitor className="w-4 h-4" />;
    }
  };

  const nodeLabel = (node: ConnectionNode) =>
    node.type === 'folder' && node.path === 'All Connections'
      ? t('connectionManager.folder.allConnections')
      : node.name;

  // Filter a derived tree so searching never overwrites saved folder expansion.
  const filterNodes = (nodes: ConnectionNode[]): ConnectionNode[] => nodes.flatMap(node => {
    const tags = Array.isArray(node.tags) ? node.tags : [];
    const matches = [nodeLabel(node), node.name, node.host, node.username, node.protocol, node.webOrigin, ...tags]
      .some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(query));
    const children = node.children ? filterNodes(node.children) : undefined;
    if (matches) return [{ ...node, children: node.children?.map(expandForSearch), isExpanded: true }];
    if (children?.length) return [{ ...node, children, isExpanded: true }];
    return [];
  });
  function expandForSearch(node: ConnectionNode): ConnectionNode {
    return { ...node, isExpanded: true, children: node.children?.map(expandForSearch) };
  }
  const visibleConnections = query ? filterNodes(connections) : connections;

  const renderNode = (source: ConnectionNode, level: number = 0) => {
    // Reveal only the current path in the view, never in the persisted tree.
    const node = source.type === 'folder' && !source.isExpanded
      && currentAncestors?.has(source.id) && !manualFolds?.ids.has(source.id)
      ? { ...source, isExpanded: true }
      : source;
    const label = nodeLabel(node);
    const isWeb = node.protocol === 'WEB';
    const address = isWeb ? node.webOrigin : node.host;
    const openLabel = t(isWeb ? 'webConnection.tree.openNamed' : 'welcome.connectTo', { name: node.name });
    const isSelected = selectedConnectionId === node.id;
    const isCurrent = node.type === 'connection' && currentConnectionId === node.id;
    const isConnected = node.type === 'connection' && node.isConnected;
    const isDragging = draggedItem?.node.id === node.id;
    const isDropBefore = dropTarget?.nodeId === node.id && dropTarget.position === 'before';
    const isDropAfter = dropTarget?.nodeId === node.id && dropTarget.position === 'after';
    const isDropInside = dropTarget?.nodeId === node.id && dropTarget.position === 'inside';

    const handleNodeClick = (event: React.MouseEvent) => {
      // Suppress the synthetic click that follows a completed drag
      if (suppressClickRef.current) return;

      if (event.detail === 1) {
        firstClickId.current = node.id;
        if (detailsRef.current && !isSelected && node.type === 'connection') {
          keepClickTargetStable(detailsRef.current, event.currentTarget, currentRowRef.current);
        }
      } else if (event.detail === 2 && firstClickId.current !== node.id) {
        return;
      }

      // Select the node — folder toggle is handled separately by the chevron button
      onConnectionSelect(node);
    };

    const handleOpenNode = () => {
      if (node.type === 'connection') {
        if (onConnectionConnect) {
          onConnectionConnect(node);
        } else {
          onConnectionSelect(node);
        }
      }
    };

    const nodeContent = (
      <div
        ref={isCurrent ? currentRowRef : undefined}
        data-conn-node-id={node.id}
        className={cn(
          'relative mx-2 flex min-h-7 items-center gap-2 rounded-md px-2 py-0.5 hover:bg-accent/60 cursor-pointer select-none transition-colors',
          isCurrent && 'bg-primary/10 hover:bg-primary/15',
          isSelected && 'bg-accent text-accent-foreground',
          isDragging && 'opacity-50',
          isDropInside && 'bg-accent/60 ring-1 ring-primary/50 rounded-sm',
        )}
        style={{ paddingLeft: `${level * 16 + 8}px` }}
        onClick={handleNodeClick}
        onDoubleClick={(event) => {
          // A resize or sync can put a different host under the second click.
          if (event.detail === 2 && firstClickId.current !== node.id) return;
          handleOpenNode();
        }}
        onPointerDown={(e) => { if (!query) handleNodePointerDown(e, node); }}
        draggable={false}
        onDragStart={(e) => e.preventDefault()}
      >
        {isCurrent && (
          <span aria-hidden="true" className="pointer-events-none absolute inset-y-1 left-0 w-[3px] rounded-full bg-primary" />
        )}
        {isDropBefore && (
          <div className="absolute top-0 right-0 h-0.5 bg-primary rounded" style={{ left: `${level * 16 + 8}px` }} />
        )}
        {isDropAfter && (
          <div className="absolute bottom-0 right-0 h-0.5 bg-primary rounded" style={{ left: `${level * 16 + 8}px` }} />
        )}
        {node.type === 'folder' && (
          <Button
            variant="ghost"
            size="sm"
            className="p-0 h-5 w-5 shrink-0"
            aria-label={t(node.isExpanded ? 'connectionManager.collapseFolder' : 'connectionManager.expandFolder', { name: label })}
            aria-expanded={node.isExpanded}
            disabled={!!query}
            onClick={(e) => {
              e.stopPropagation();
              toggleExpanded(node);
            }}
          >
            {node.isExpanded ?
              <ChevronDown className="w-3 h-3" /> :
              <ChevronRight className="w-3 h-3" />
            }
          </Button>
        )}
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 rounded text-left"
          aria-label={label}
          title={address ? `${label} · ${address}` : label}
          aria-current={isCurrent || undefined}
          aria-pressed={isSelected}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && node.type === 'connection') {
              event.preventDefault();
              if (!event.repeat) handleOpenNode();
            }
          }}
        >
          {node.type === 'connection' && (
            <span className="flex w-5 shrink-0 justify-center" aria-hidden="true">
              {node.favorite && <Star className="size-3 fill-current text-amber-500" />}
            </span>
          )}
          <span className="shrink-0 text-muted-foreground">{getIcon(node)}</span>
          <span className="min-w-0 flex-1">
            <span className={cn('block truncate', isCurrent ? 'font-semibold' : 'font-medium')} style={connectionNameStyle}>{label}</span>
            {showConnectionHost && node.type === 'connection' && address && (
              <span className="block truncate font-mono text-muted-foreground" dir="ltr" style={connectionHostStyle}>{address}</span>
            )}
          </span>
        </button>
        {node.type === 'connection' && onConnectionConnect && (
          <Button
            variant="ghost"
            size="icon"
            className="size-6 shrink-0 text-muted-foreground hover:text-primary"
            aria-label={openLabel}
            title={openLabel}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              if (event.detail <= 1) onConnectionConnect(node);
            }}
          >
            <ArrowUpRight className="size-3.5" />
          </Button>
        )}
      </div>
    );

    return (
      <div key={node.id}>
        {node.type === 'connection' ? (
          <ContextMenu onOpenChange={(open) => {
            if (open) {
              // Select the connection when context menu opens (right-click)
              onConnectionSelect(node);
            }
          }}>
            <ContextMenuTrigger asChild>
              {nodeContent}
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem onClick={handleOpenNode}>
                {isWeb ? t('webConnection.launch.open') : isConnected ? t('connectionManager.switchToConnection') : t('connectionManager.connect')}
              </ContextMenuItem>
              {isWeb && (
                <ContextMenuItem onClick={() => void copyWebUrl(node.id)}>
                  <Link className="w-4 h-4 mr-2" />
                  {t('webConnection.tree.copyUrl')}
                </ContextMenuItem>
              )}
              {onEditConnection && (
                <ContextMenuItem
                  onClick={() => onEditConnection(node)}
                >
                  <Pencil className="w-4 h-4 mr-2" />
                  {t('connectionManager.edit')}
                </ContextMenuItem>
              )}
              <ContextMenuItem
                onClick={() => handleDuplicate(node)}
              >
                <Copy className="w-4 h-4 mr-2" />
                {t('connectionManager.duplicate')}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem
                onClick={() => handleDelete(node.id)}
                className="text-destructive"
              >
                <Trash2 className="w-4 h-4 mr-2" />
                {t('connectionManager.delete')}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        ) : node.type === 'folder' ? (
          <ContextMenu onOpenChange={(open) => {
            if (open && node.type === 'folder') {
              // Select the folder when context menu opens (right-click)
              onConnectionSelect(node);
            }
          }}>
            <ContextMenuTrigger asChild>
              {nodeContent}
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem
                onClick={() => onNewConnection?.(node.path)}
              >
                <Plus className="w-4 h-4 mr-2" />
                {t('connectionManager.newConnection')}
              </ContextMenuItem>
              <FolderCredentialMenu folderId={node.id} />
              <ContextMenuSeparator />
              <ContextMenuItem
                onClick={() => openNewFolderDialog(node.path)}
              >
                <FolderPlus className="w-4 h-4 mr-2" />
                {t('connectionManager.newSubfolder')}
              </ContextMenuItem>
              {node.path !== 'All Connections' && (
                <>
                  <ContextMenuItem
                    onClick={() => {
                      const folders = ConnectionStorageManager.getFolders();
                      const folder = folders.find(f => f.path === node.path);
                      openRenameFolderDialog(node.path!, node.name, folder?.parentPath);
                    }}
                  >
                    <FolderEdit className="w-4 h-4 mr-2" />
                    {t('connectionManager.folder.renameFolder')}
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    onClick={() => openDeleteFolderDialog(node.path!, node.name)}
                    className="text-destructive"
                  >
                    <Trash2 className="w-4 h-4 mr-2" />
                    {t('connectionManager.folder.deleteFolder')}
                  </ContextMenuItem>
                </>
              )}
            </ContextMenuContent>
          </ContextMenu>
        ) : (
          nodeContent
        )}

        {node.type === 'folder' && node.isExpanded && node.children && (
          <div>
            {node.children.map(child => renderNode(child, level + 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
    {sshImportOpen && <SshConfigImportDialog initialFolder={selectedConnectionId ? ConnectionStorageManager.getConnection(selectedConnectionId)?.folder ?? ConnectionStorageManager.getFolders().find(f => f.id === selectedConnectionId)?.path : undefined} onClose={() => setSshImportOpen(false)} onImported={() => setConnections(loadConnections())} />}
    <SharedCredentialManager open={credentialsOpen} onOpenChange={setCredentialsOpen} />
    <div className="bg-sidebar text-sidebar-foreground h-full flex flex-col">
      {/* Connection Browser */}
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="px-3 pt-4 pb-3 flex items-center gap-1">
          <h3 className="min-w-0 flex-1 truncate text-xs font-semibold" title={t('connectionManager.connectionsHeader')}>{t('connectionManager.connectionsHeader')}</h3>
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="sm" className="h-7 w-7 p-0"
                  aria-label={t('sharedCredentials.manage')} onClick={() => setCredentialsOpen(true)}>
                  <KeyRound className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('sharedCredentials.manage')}</TooltipContent>
            </Tooltip>
            {/* Quick Connect */}
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label={t('toolbar.quickConnect')}>
                      <Zap className="w-3.5 h-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>{t('toolbar.quickConnect')}</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuLabel className="flex items-center gap-2 text-xs">
                  <Clock className="w-3.5 h-3.5" />
                  {t('toolbar.recentConnections')}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {recentConnections.length > 0 ? (
                  recentConnections.map((conn) => (
                    <DropdownMenuItem
                      key={conn.id}
                      onClick={() => onQuickConnect?.(conn.id)}
                      className="flex min-h-7 items-start gap-2 py-1 cursor-pointer"
                    >
                      {conn.protocol === 'WEB'
                        ? <Globe className="size-3.5 mt-0.5 text-muted-foreground shrink-0" />
                        : <Server className="size-3.5 mt-0.5 text-muted-foreground shrink-0" />}
                      <div className="flex-1 min-w-0">
                        <div className="font-medium truncate" style={connectionNameStyle}>{conn.name}</div>
                        {showConnectionHost && (
                          <div className="text-muted-foreground truncate" dir="ltr" style={connectionHostStyle}>
                            {conn.protocol === 'WEB' ? conn.webOrigin : conn.username ? `${conn.username}@${conn.host}` : conn.host}
                          </div>
                        )}
                      </div>
                    </DropdownMenuItem>
                  ))
                ) : (
                  <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                    {t('toolbar.noRecentConnections')}
                  </div>
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label={t('openSsh.import.title')} onClick={() => setSshImportOpen(true)}><FileDown className="w-3.5 h-3.5" /></Button></TooltipTrigger><TooltipContent>{t('openSsh.import.title')}</TooltipContent></Tooltip>

            {/* New Folder */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => openNewFolderDialog()}
                  aria-label={t('connectionManager.newFolder')}
                  className="h-7 w-7 p-0"
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('connectionManager.newFolder')}</TooltipContent>
            </Tooltip>

            {/* New Connection */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => onNewConnection?.()}
                  aria-label={t('connectionManager.newConnection')}
                  className="h-7 w-7 p-0 text-primary bg-primary/10 hover:bg-primary/20"
                >
                  <Plus className="w-3.5 h-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent className="flex items-center gap-2">
                <span>{t('connectionManager.newConnection')}</span>
                <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {newConnectionShortcut}
                </kbd>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
        <div className="relative mx-3 mb-3">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
          <Input
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape') setSearchQuery(''); }}
            placeholder={t('connectionManager.searchPlaceholder')}
            aria-label={t('connectionManager.searchPlaceholder')}
            className="h-8 pl-8 pr-8 text-xs md:text-xs [&::-webkit-search-cancel-button]:appearance-none"
          />
          {searchQuery && (
            <button type="button" onClick={() => setSearchQuery('')} aria-label={t('connectionManager.clearSearch')} className="absolute right-1 top-1 flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent">
              <X className="size-3" />
            </button>
          )}
        </div>
        {detachedSessions.length > 0 && (
          <div className="border-b border-border px-3 py-2">
            <div className="flex items-center gap-2 mb-1.5">
              <Monitor className="w-3.5 h-3.5 text-muted-foreground" />
              <h4 className="text-xs font-medium text-muted-foreground flex-1">
                {t('connectionManager.detachedSessions')}
              </h4>
              <span className="text-[10px] text-muted-foreground">{detachedSessions.length}</span>
            </div>
            <div>
              {detachedSessions.map((session) => (
                <div
                  key={session.connectionId}
                  className="flex min-h-7 items-center gap-2 rounded-md px-1.5 py-0.5 hover:bg-muted/60 cursor-pointer group"
                  onClick={() => onReattachSession?.(session)}
                  title={t('connectionManager.reattachSession')}
                >
                  <div className="flex-1 min-w-0">
                    <div className="font-medium truncate" style={connectionNameStyle}>{session.name}</div>
                    {showConnectionHost && session.host && (
                      <div className="text-muted-foreground truncate" style={connectionHostStyle}>
                        {session.username ? `${session.username}@` : ''}{session.host}
                      </div>
                    )}
                  </div>
                  <button
                    className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive transition-opacity"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseDetachedSession?.(session.connectionId);
                    }}
                    title={t('connectionManager.closeDetachedSession')}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
        <div
          ref={treeContainerRef}
          data-conn-tree-container="true"
          className={`flex-1 overflow-auto ${dropTarget?.nodeId === ROOT_DROP_ID ? 'ring-1 ring-inset ring-primary/30' : ''}`}
        >
          {connections.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full p-4 text-center">
              <p className="text-sm text-muted-foreground mb-4">{t('connectionManager.noConnectionsYet')}</p>
              {onNewConnection && (
                <Button onClick={() => onNewConnection?.()} size="sm" variant="outline">
                  <Plus className="w-4 h-4 mr-2" />
                  {t('connectionManager.newConnection')}
                </Button>
              )}
            </div>
          ) : visibleConnections.length === 0 ? (
            <div role="status" className="px-4 py-8 text-center">
              <Search className="mx-auto mb-3 size-5 text-muted-foreground" aria-hidden="true" />
              <p className="text-xs font-medium">{t('connectionManager.noSearchResults')}</p>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t('connectionManager.searchHint')}</p>
            </div>
          ) : (
            visibleConnections.map(connection => renderNode(connection))
          )}
        </div>
      </div>

      {/* Connection Details */}
      <div ref={detailsRef} className="overflow-auto border-t border-border/70" style={{ maxHeight: `${DETAILS_MAX_PERCENT}%` }}>
        <div className="p-4">
          <h3 className="font-semibold text-[10px] uppercase tracking-wider text-muted-foreground mb-3">{t('connectionManager.connectionDetails')}</h3>

          {!selectedConnection || selectedConnection.type === 'folder' ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{t('connectionManager.noConnectionSelected')}</p>
          ) : (
            <div className="space-y-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium">{t('connectionDetails.name')}</span>
                  <span className="text-xs">{selectedConnection.name}</span>
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium">{t('connectionDetails.type')}</span>
                  <Badge variant="outline" className="text-xs py-0 px-1 h-5">
                    {selectedConnection.protocol}
                  </Badge>
                </div>

                {selectedConnection.lastConnected && (
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium">{t(selectedWeb ? 'webConnection.tree.lastOpened' : 'connectionDetails.lastConnected')}</span>
                    <span className="text-xs">
                      <LastConnected key={selectedConnection.lastConnected} iso={selectedConnection.lastConnected} />
                    </span>
                  </div>
                )}
              </div>

              {selectedWeb ? (
                <>
                  <Separator />
                  <div className="flex items-center justify-between gap-2">
                    <span className="break-all font-mono text-xs" dir="ltr">{selectedConnection.webOrigin}</span>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-6 shrink-0"
                      aria-label={t('webConnection.tree.copyUrl')}
                      title={t('webConnection.tree.copyUrl')}
                      onClick={() => void copyWebUrl(selectedConnection.id)}
                    >
                      <Link className="size-3.5" />
                    </Button>
                  </div>
                </>
              ) : selectedConnection.host && (
                <>
                  <Separator />
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0 text-xs font-medium">{t(isSerial ? 'terminalStream.serialDevice' : 'connectionManager.host')}</span>
                      <span className="break-all text-end text-xs" dir="ltr">{selectedConnection.host}</span>
                    </div>

                    {!isStreamProtocol(selectedConnection.protocol) && selectedConnection.username && (
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium">{t('connectionManager.username')}</span>
                        <span className="text-xs">{selectedConnection.username}</span>
                      </div>
                    )}

                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium">{t(isSerial ? 'terminalStream.baudRate' : 'connectionManager.port')}</span>
                      <span className="text-xs">
                        {isSerial
                          ? selectedConnection.baudRate ?? DEFAULT_BAUD_RATE
                          : selectedConnection.port ?? (selectedConnection.protocol === 'SSH' ? 22 : 23)}
                      </span>
                    </div>
                  </div>
                </>
              )}

              <Separator />

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-xs font-medium">{t(selectedWeb ? 'webConnection.tree.access' : 'connectionManager.protocol')}</span>
                  <span className="text-end text-xs">
                    {selectedWeb ? t('webConnection.tree.direct')
                      : selectedConnection.protocol && !isSupportedProtocol(selectedConnection.protocol)
                      ? t('connectionDialog.unsupportedProtocol', { protocol: selectedConnection.protocol })
                      : selectedConnection.protocol}
                  </span>
                </div>

                <ConnectionNotes notes={selectedConnection.notes} />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
    
    {/* New Folder Dialog */}
    <Dialog open={newFolderDialogOpen} onOpenChange={setNewFolderDialogOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('connectionManager.createNewFolder')}</DialogTitle>
          <DialogDescription>
            {t('connectionManager.createFolderDesc')}
            {newFolderParentPath && ` ${t('connectionManager.parent')}: ${newFolderParentPath}`}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { event.preventDefault(); handleCreateFolder(); }}>
          <div className="space-y-2 py-4">
            <Label htmlFor="folder-name">{t('connectionManager.folderName')}</Label>
            <Input
              id="folder-name"
              name="folderName"
              required
              placeholder={t('connectionManager.enterFolderName')}
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setNewFolderDialogOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit">{t('connectionManager.create')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    
    {/* Delete Folder Confirmation Dialog */}
    <AlertDialog open={deleteFolderDialogOpen} onOpenChange={setDeleteFolderDialogOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('connectionManager.deleteFolderTitle')}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('connectionManager.deleteFolderDesc', { name: folderToDelete?.name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={handleDeleteFolder} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
            {t('connectionManager.delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    
    {/* Rename Folder Dialog */}
    <Dialog open={renameFolderDialogOpen} onOpenChange={setRenameFolderDialogOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('connectionManager.renameFolder')}</DialogTitle>
          <DialogDescription>
            {t('connectionManager.renameFolderDesc', { name: folderToRename?.name })}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { event.preventDefault(); handleRenameFolder(); }}>
          <div className="space-y-2 py-4">
            <Label htmlFor="rename-folder-name">{t('connectionManager.folderName')}</Label>
            <Input
              id="rename-folder-name"
              name="folderName"
              required
              placeholder={t('connectionManager.enterNewFolderName')}
              value={renameFolderNewName}
              onChange={(e) => setRenameFolderNewName(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRenameFolderDialogOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit">{t('connectionManager.rename')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    {/* Drag ghost following the pointer (HTML5 drag image is unavailable in WKWebView) */}
    {dragGhost && (
      <div
        className="fixed z-50 pointer-events-none flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-popover text-popover-foreground shadow-md text-sm"
        style={{ left: dragGhost.x + 12, top: dragGhost.y + 12 }}
      >
        {dragGhost.type === 'folder' ? <Folder className="w-3.5 h-3.5" /> : <Server className="w-3.5 h-3.5 text-primary" />}
        <span className="max-w-[160px] truncate">{dragGhost.name}</span>
      </div>
    )}
    </>
  );
}
