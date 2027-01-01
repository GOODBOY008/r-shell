import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { classifyFileByExtension } from '@/lib/editor-config';
import { EDITOR_FILE_STATE_EVENT, EDITOR_FILE_SAVED_EVENT, EDITOR_FILE_STATE_REQUEST_EVENT, type EditorFileStateEvent, type EditorFileSavedEvent } from '@/lib/editor-windows-store';
import { writeText as writeClipboardText } from '@tauri-apps/plugin-clipboard-manager';
import { save, open as tauriOpen } from '@tauri-apps/plugin-dialog';
import { withRetry, CancelledError } from '@/lib/async-retry';
import { FALLBACK_REMOTE_HOME, resolveRemoteHome } from '@/lib/remote-home';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { useTransferQueue, onItemSettled } from '@/lib/transfer-queue-service';
import { confinedFileDownload } from '@/lib/confined-download';
import { breadcrumbSegments, localParentPath, parentPath, pathJoin } from '@/lib/file-entry-types';
import { buildFileUploadItems, directoryUploadItem, planDroppedUploads } from '@/lib/upload-paths';
import { useWebviewFileDrop } from '@/lib/use-webview-file-drop';
import { FileBreadcrumbs } from './file-breadcrumbs';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu';
import '@/styles/ssh-files.css';
import { TransferQueue } from './transfer-queue';
import { DirectoryTransferDialog } from './directory-transfer-dialog';
import { DirectoryTree } from './directory-tree';
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from './ui/resizable';
import { 
  Folder, 
  FolderUp,
  FolderDown,
  File, 
  Upload, 
  Download, 
  RefreshCw, 
  Home, 
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Trash2,
  FileText,
  Image,
  Archive,
  Code,
  Edit,
  Eye,
  Copy,
  Scissors,
  FolderPlus,
  FolderTree,
  Search,
  Ellipsis,
  PanelBottomOpen,
  PanelBottomClose,
  FilePlus2,
  X,
  FileEdit,
  ClipboardPaste,
  Info,
  Link,
  Layers,
  GripVertical,
  ScrollText,
  Loader2,
  CornerLeftUp,
  SearchX,
  LocateFixed,
} from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger, ContextMenuSeparator, ContextMenuShortcut } from './ui/context-menu';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "./ui/alert-dialog";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { notify } from '@/lib/notifications';
import { formatKeyboardShortcut, isEditableTarget, getShortcutContext, useCommandShortcuts } from '@/lib/keyboard-shortcuts';

import {
  type FileItem, type DirectoryView, newFileHistory, visitDirectory,
  sessionStateCache, treeStateCache, treeScrollCache,
} from '@/lib/file-browser-session';

interface FileClipboard {
  connectionId: string;
  files: FileItem[];
  operation: 'copy' | 'cut';
}

interface FileListChange {
  connectionId: string;
  directories: string[];
}

function FileMenuShortcut({ keys }: { keys: string }) {
  return (
    <ContextMenuShortcut aria-hidden="true" dir="ltr" className="shrink-0 font-mono text-[11px] tracking-normal">
      {formatKeyboardShortcut(keys)}
    </ContextMenuShortcut>
  );
}

function normalizePathSeparators(path: string) {
  return path.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
}

function pasteDestination(directory: string, name: string) {
  return pathJoin(normalizePathSeparators(directory), name);
}

function fileOperationError(error: unknown, fallback: string) {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  return message.trim() || fallback;
}

interface RemoteCreateTarget {
  kind: 'file' | 'folder';
  connectionId: string;
  directory: string;
  returnFocus: HTMLElement | null;
}

function RemoteCreateDialog({ target, onCreate, onClose }: {
  target: RemoteCreateTarget;
  onCreate: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = inputRef.current?.value;
    if (!name || submittingRef.current) return;
    if (invalidEntryName(name)) {
      setError(t('filePanel.dialog.invalidName'));
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onCreate(name);
      onClose();
    } catch (error) {
      const fallback = t(target.kind === 'folder' ? 'fileBrowser.toast.folderCreateFailedDesc' : 'fileBrowser.toast.fileCreateFailedDesc');
      setError(fileOperationError(error, fallback));
      inputRef.current?.focus();
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submittingRef.current) onClose(); }}>
      <DialogContent onCloseAutoFocus={(event) => {
        event.preventDefault();
        target.returnFocus?.focus({ preventScroll: true });
      }}>
        <DialogHeader>
          <DialogTitle>{t(target.kind === 'folder' ? 'fileBrowser.contextMenu.newFolder' : 'fileBrowser.contextMenu.newFile')}</DialogTitle>
          <DialogDescription className="break-all">{t('fileBrowser.createDialog.destination', { path: target.directory })}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { void handleSubmit(event); }} aria-busy={submitting} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor={inputId}>{t('fileBrowser.column.name')}</Label>
            <Input
              id={inputId}
              ref={inputRef}
              name="name"
              required
              autoFocus
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              readOnly={submitting}
              aria-describedby={error ? `${inputId}-error` : undefined}
              onChange={() => setError(null)}
            />
            {error && <p id={`${inputId}-error`} role="alert" className="break-words text-sm text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={submitting}>{t('common.cancel')}</Button>
            </DialogClose>
            <Button type="submit" disabled={submitting}>
              {submitting && <Loader2 className="size-3.5 animate-spin" />}
              {t('common.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface IntegratedFileBrowserProps {
  revealFileRef?: React.RefObject<((path: string) => void) | null>;
  connectionId: string;
  host?: string;
  raised?: boolean;
  onToggleHeight?: () => void;
  isConnected: boolean;
  terminalWorkingDirectory?: { path: string; sequence: number };
  onClose: () => void;
  /** Called when user wants to open a file in the Log Monitor */
  onOpenInLogMonitor?: (filePath: string) => void;
  /** Opens or focuses the remote file editor tab. */
  onOpenInEditor?: (filePath: string, fileName: string) => void | Promise<void>;
}

// Render a bounded number of Radix menus, even on hosts with very large directories.
const UNLOADED_LISTING: FileItem[] = [];
const ROW_HEIGHT = 28;
const OVERSCAN = 12;

function invalidEntryName(name: string) {
  return !name.trim() || name === '.' || name === '..' || /[/\\\0]/.test(name);
}

const FOLLOW_TERMINAL_DIRECTORY_KEY = 'rshell-follow-terminal-directory';

export function IntegratedFileBrowser({ revealFileRef, connectionId, host, isConnected, terminalWorkingDirectory, raised, onToggleHeight, onClose, onOpenInLogMonitor, onOpenInEditor }: IntegratedFileBrowserProps) {
  const { t } = useTranslation();
  const [restoredFor, setRestoredFor] = useState<string | null>(null);
  const [currentPath, setCurrentPath] = useState('/home');
  // Real remote home directory. `/home` is only the provisional fallback used
  // until `get_remote_home_dir` answers for the current connection.
  const [homePath, setHomePath] = useState('/home');
  const [homeResolvedFor, setHomeResolvedFor] = useState<string | null>(null);
  const [files, setFiles] = useState<FileItem[]>(UNLOADED_LISTING);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [openingFiles, setOpeningFiles] = useState<Set<string>>(new Set());
  const openingRef = useRef(new Set<string>());
  const browserRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<{ top: number; left: number; focus: boolean } | null>(null);
  const fileListRef = useRef<HTMLDivElement | null>(null);
  const revealAfterRender = useRef<string | null>(null);
  const [editorStates, setEditorStates] = useState<Record<string, EditorFileStateEvent['state']>>({});
  const [lastSavedFile, setLastSavedFile] = useState<{ connectionId: string; name: string } | null>(null);

  // Global transfer queue — the transfer-queue-service owns the execution
  // loop; this component only enqueues and reacts to settled items.
  const { transfers, dispatch: dispatchTransfer } = useTransferQueue();
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [showLoadingOverlay, setShowLoadingOverlay] = useState(false);
  const [followTerminalDirectory, setFollowTerminalDirectory] = useState(
    () => localStorage.getItem(FOLLOW_TERMINAL_DIRECTORY_KEY) !== 'false',
  );
  const loadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFailedFollowPathRef = useRef<string | null>(null);
  // Monotonic counter: each loadFiles call stamps its own gen; stale responses are discarded.
  const loadGenRef = useRef(0);
  // A completion from a previous view must not refresh or clear a new one,
  // including a round trip through another session with the same path.
  const viewEpoch = useRef(0);
  useLayoutEffect(() => () => { viewEpoch.current++; }, [connectionId, currentPath, isConnected]);
  const renamePending = useRef(new Set<FileItem>());
  const [firstRow, setFirstRow] = useState(0);
  const [rowCount, setRowCount] = useState(32);
  const [listWidth, setListWidth] = useState(0);
  const [compactPane, setCompactPane] = useState(false);
  const [treeOverlay, setTreeOverlay] = useState(false);
  const treeToggleRef = useRef<HTMLButtonElement>(null);
  const [showAllColumns, setShowAllColumns] = useState(false);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      setRowCount(Math.max(12, Math.ceil(element.clientHeight / ROW_HEIGHT)));
      setListWidth(element.clientWidth);
      const width = browserRef.current?.clientWidth;
      if (width) {
        setCompactPane(width < 460);
        if (width >= 460) setTreeOverlay(false);
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (browserRef.current) observer.observe(browserRef.current);
    measure();
    return () => observer.disconnect();
  }, [isConnected]);
  const [pathError, setPathError] = useState('');
  const [treePreference, setTreePreference] = useState(() => localStorage.getItem('rshell-file-tree') !== 'false');
  // In a narrow pane the same tree temporarily covers the list. Keep both
  // the saved split and the wide-window visibility preference untouched.
  const showTree = compactPane ? treeOverlay : treePreference;
  const inlineTree = showTree && !compactPane;
  useLayoutEffect(() => {
    if (treeOverlay) browserRef.current?.querySelector<HTMLElement>('[role=tree]')?.focus({ preventScroll: true });
  }, [treeOverlay]);
  const [showFilter, setShowFilter] = useState(false);
  const filterRef = useRef<HTMLInputElement>(null);
  const manualLoad = useRef(false);
  const followLoad = useRef(false);
  const cancelListing = () => {
    loadGenRef.current++;
    if (loadingTimerRef.current) clearTimeout(loadingTimerRef.current);
    setShowLoadingOverlay(false);
    setIsLoading(false);
    manualLoad.current = false;
    followLoad.current = false;
  };
  const committedPathRef = useRef(currentPath);
  useLayoutEffect(() => {
    committedPathRef.current = currentPath;
  }, [currentPath, connectionId]);
  const freshConnectionRef = useRef<string | null>(null);
  const [fileClipboard, setFileClipboard] = useState<FileClipboard | null>(null);
  const clipboard = fileClipboard?.connectionId === connectionId ? fileClipboard : null;
  const [isPasting, setIsPasting] = useState(false);
  const pasteInProgressRef = useRef(false);
  const pendingFileListChangesRef = useRef<FileListChange[]>([]);
  const [treeRefresh, setTreeRefresh] = useState<{ connectionId: string; paths: string[] } | null>(null);
  const [renamingFile, setRenamingFile] = useState<FileItem | null>(null);
  const [newFileName, setNewFileName] = useState('');
  const [createTarget, setCreateTarget] = useState<RemoteCreateTarget | null>(null);
  const [deletingFiles, setDeletingFiles] = useState<FileItem[] | null>(null);
  const [directoryTransfer, setDirectoryTransfer] = useState<{
    sourcePath: string;
    destinationRoot: string;
    destinationDirectoryName: string;
  } | null>(null);
  
  // Column widths state
  const [columnWidths, setColumnWidths] = useState({
    name: 128,
    size: 64,
    permissions: 94,
    owner: 142,
    modified: 164
  });
  const [resizingColumn, setResizingColumn] = useState<{
    field: keyof typeof columnWidths; left: number; width: number;
  } | null>(null);
  
  // Sort state
  type SortField = 'name' | 'size' | 'modified' | 'permissions' | 'owner';
  type SortDirection = 'asc' | 'desc';
  // The table shares its scrollbar with the header. Drop whole optional
  // columns at narrow widths instead of exposing part of a metadata value.
  // Manual sizing still uses the actual user widths and can scroll horizontally.
  const compact = listWidth > 0 && listWidth < 616 && !showAllColumns;
  const showModified = !compact || listWidth >= 380;
  const showPermissions = !compact || listWidth >= 474;
  const columns = (Object.keys(columnWidths) as SortField[]).filter(field => {
    if (field === 'size') return !compact || listWidth >= 216;
    if (field === 'modified') return showModified;
    if (field === 'permissions') return showPermissions;
    if (field === 'owner') return !compact;
    return true;
  });
  const [sortField, setSortField] = useState<SortField>('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  
  // Drag and drop state — driven by the `useWebviewFileDrop` hook below,
  // which owns the global Tauri `onDragDropEvent` subscription.

  const [history, setHistory] = useState(() => newFileHistory('/home'));

  // Editable address bar state
  const [isEditingPath, setIsEditingPath] = useState(false);
  const [editPathValue, setEditPathValue] = useState('');
  const pathInputRef = React.useRef<HTMLInputElement>(null);

  // Restore the whole listing before rendering the next session. The clipboard
  // and ongoing paste belong to the browser and must survive a tab switch.
  if (restoredFor !== connectionId) {
    const cached = sessionStateCache.get(connectionId);
    const path = cached?.currentPath ?? '/home';
    setRestoredFor(connectionId);
    setHomeResolvedFor(cached ? connectionId : null);
    setHomePath(cached?.homePath ?? '/home');
    setCurrentPath(path);
    setFiles(cached?.files ?? UNLOADED_LISTING);
    setSelectedFiles(cached?.selectedFiles ?? new Set());
    setSearchTerm(cached?.searchTerm ?? '');
    setHistory(cached?.history ?? newFileHistory(path));
    setFollowTerminalDirectory(cached?.follow ?? (localStorage.getItem(FOLLOW_TERMINAL_DIRECTORY_KEY) !== 'false'));
    setPathError('');
    setShowFilter(!!cached?.searchTerm);
    setTreeOverlay(false);
    setIsLoading(false);
    setShowLoadingOverlay(false);
    setIsEditingPath(false);
    setRenamingFile(null);
    setDeletingFiles(null);
    setDirectoryTransfer(null);
  }
  if (createTarget && (!isConnected || createTarget.connectionId !== connectionId)) {
    setCreateTarget(null);
  }

  useLayoutEffect(() => {
    const cached = sessionStateCache.get(connectionId);
    pendingScroll.current = cached ? { top: cached.scrollTop, left: cached.scrollLeft, focus: false } : null;
    manualLoad.current = false;
    followLoad.current = false;
    lastFailedFollowPathRef.current = null;
    freshConnectionRef.current = sessionStateCache.has(connectionId) ? null : connectionId;
    return () => {
      // Invalidate outstanding listings and timers on switch or unmount.
      loadGenRef.current += 1;
      if (loadingTimerRef.current !== null) clearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    };
  }, [connectionId]);

  if (!isConnected && (isLoading || showLoadingOverlay)) {
    setIsLoading(false);
    setShowLoadingOverlay(false);
  }
  useLayoutEffect(() => {
    if (isConnected) return;
    loadGenRef.current++;
    if (loadingTimerRef.current) clearTimeout(loadingTimerRef.current);
    manualLoad.current = false;
    followLoad.current = false;
  }, [isConnected]);

  // Resolve the real home directory before the first listing of a fresh
  // connection. Without this the browser asked for `/home` unconditionally,
  // which fails on macOS/BSD/`/root` hosts.
  useEffect(() => {
    if (!connectionId || !isConnected) return;
    let cancelled = false;
    void resolveRemoteHome(connectionId).then((resolved) => {
      if (cancelled) return;
      const home = resolved ?? FALLBACK_REMOTE_HOME;
      setHomePath(home);
      setHomeResolvedFor(connectionId);
      // Move a fresh connection off the provisional /home once. Cached
      // connections already restored their own path above.
      if (
        freshConnectionRef.current === connectionId
        && committedPathRef.current === '/home'
        && home !== '/home'
      ) {
        committedPathRef.current = home;
        setCurrentPath(home);
        setHistory(newFileHistory(home));
      }
      freshConnectionRef.current = null;
    });
    return () => {
      cancelled = true;
    };
  }, [connectionId, isConnected]);

  // A provisional /home is not a visited directory. If the panel is closed
  // while lookup is in flight, the next mount must still resolve the home.
  const homeReady = homeResolvedFor === connectionId;
  useLayoutEffect(() => {
    if (!homeReady) return;
    const cached = sessionStateCache.get(connectionId);
    sessionStateCache.set(connectionId, {
      currentPath, homePath, files, selectedFiles, searchTerm, history, follow: followTerminalDirectory,
      scrollTop: cached?.scrollTop ?? 0, scrollLeft: cached?.scrollLeft ?? 0,
    });
  }, [connectionId, currentPath, homePath, homeReady, files, selectedFiles, searchTerm, history, followTerminalDirectory]);

  useLayoutEffect(() => {
    const pending = pendingScroll.current;
    const container = scrollRef.current;
    if (!pending || !container) return;
    pendingScroll.current = null;
    container.scrollTop = pending.top;
    setFirstRow(Math.floor(container.scrollTop / ROW_HEIGHT));
    container.scrollLeft = pending.left;
    const row = container.querySelector<HTMLElement>('[data-selected="true"]');
    if (pending.focus) (row ?? fileListRef.current)?.focus({ preventScroll: true });
    if (row && container.clientHeight) {
      const bounds = container.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      const top = bounds.top + (container.querySelector<HTMLElement>('[data-file-list-header]')?.offsetHeight ?? 0);
      if (rect.top < top) container.scrollTop += rect.top - top;
      else if (rect.bottom > bounds.bottom) container.scrollTop += rect.bottom - bounds.bottom;
    }
  }, [connectionId, currentPath, files, isConnected, fileListRef]);

  // Path changes are committed together with their listing by loadFiles.
  // Only the first mount, tab switches and reconnects need a separate refresh.
  useEffect(() => {
    if (isConnected && connectionId && homeReady) void loadFiles();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a navigation already fetched the listing
  }, [connectionId, isConnected, homeReady]);

  useEffect(() => {
    if (
      !followTerminalDirectory
      || manualLoad.current
      || !isConnected
      || !homeReady
      || !terminalWorkingDirectory
    ) {
      return;
    }

    if (terminalWorkingDirectory.path === committedPathRef.current) {
      if (followLoad.current) cancelListing();
      return;
    }
    void loadFiles(terminalWorkingDirectory.path, { kind: 'follow' });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- sequence intentionally re-runs follow after every completed prompt
  }, [connectionId, isConnected, homeReady, followTerminalDirectory, terminalWorkingDirectory?.path, terminalWorkingDirectory?.sequence]);

  const focusFilter = () => {
    setTreeOverlay(false);
    setShowFilter(true);
    requestAnimationFrame(() => filterRef.current?.focus());
  };

  useCommandShortcuts({
    refreshFiles: () => { void loadFiles(); },
    filterFiles: focusFilter,
  }, { enabled: isConnected, element: () => browserRef.current });

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.getModifierState('AltGraph') || isEditableTarget(event.target) || getShortcutContext(event.target) !== 'files' || !(event.target instanceof Node) || !browserRef.current?.contains(event.target)) {
        return;
      }

      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        if (event.key === 'ArrowLeft') goBack();
        else if (event.key === 'ArrowRight') goForward();
        else goUp();
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        switch (event.key) {
          case 'l':
            event.preventDefault();
            editPath();
            break;
          case 'c':
            if (!isLoading && selectedFiles.size > 0) {
              event.preventDefault();
              const selectedFileItems = files.filter(f => selectedFiles.has(f.name));
              handleCopyFiles(selectedFileItems);
            }
            break;
          case 'x':
            if (!isLoading && selectedFiles.size > 0) {
              event.preventDefault();
              const selectedFileItems = files.filter(f => selectedFiles.has(f.name));
              handleCutFiles(selectedFileItems);
            }
            break;
          case 'v':
            if (clipboard) {
              event.preventDefault();
              void handlePasteFiles(currentPath);
            }
            break;
          case 'a':
            event.preventDefault();
            // Select all real entries, never the ".." parent row.
            setSelectedFiles(new Set(filteredFiles.filter(f => f.name !== '..').map(f => f.name)));
            break;
        }
      } else if (event.key === 'Enter' && selectedFiles.size === 1 && !(event.target instanceof Element && event.target.closest('button, [role=menuitem]'))) {
        event.preventDefault();
        const selected = files.find(file => selectedFiles.has(file.name));
        if (selected) void handleFileDoubleClick(selected);
      } else if (event.key === 'Delete' && selectedFiles.size > 0) {
        event.preventDefault();
        handleDeleteSelected();
      } else if (event.key === 'F2' && selectedFiles.size === 1) {
        event.preventDefault();
        const selectedFile = files.find(f => selectedFiles.has(f.name));
        if (selectedFile) {
          handleRenameFile(selectedFile);
        }
      } else if (event.key === 'Escape') {
        setSelectedFiles(new Set());
        if (renamingFile) {
          handleRenameCancel();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- inline handlers close over the view state listed below
  }, [selectedFiles, files, clipboard, renamingFile, isConnected, onOpenInEditor, connectionId, currentPath, isLoading, isPasting, editorStates, history, searchTerm]);

  // Column resize effect
  useEffect(() => {
    if (!resizingColumn) return;

    const handleMouseMove = (e: MouseEvent) => {
      const { field, left, width } = resizingColumn;
      const newWidth = Math.max(field === 'name' ? 110 : 54, width + e.clientX - left);
      setColumnWidths(previous => ({ ...previous, [field]: newWidth }));
    };

    const handleMouseUp = () => {
      setResizingColumn(null);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);

    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [resizingColumn]);

  // Transfer completion reactions — the queue service drives the invokes;
  // this component refreshes the listing and raises toasts for its own
  // connection's transfers.
  useEffect(() => {
    return onItemSettled((item) => {
      if (item.connectionId !== connectionId) return;
      if (item.status === 'completed') {
        if (item.direction === 'upload') {
          notify.success(t('fileBrowser.toast.uploaded', { name: item.fileName }));
          const parent = parentPath(item.destinationPath);
          if (item.directory && connectionId) setTreeRefresh({ connectionId, paths: [parent] });
          if (isConnected && parent === committedPathRef.current) void loadFiles(parent);
        } else {
          const destPath = item.destinationPath;
          const destDir = localParentPath(destPath);
          notify.success(t('fileBrowser.toast.downloaded', { name: item.fileName }), {
            duration: 5000,
            action: {
              label: t(item.directory ? 'fileBrowser.contextMenu.openFolder' : 'fileBrowser.transfer.openFile'),
              onClick: () => { void invoke('open_in_os', { path: destPath }).catch(() => {}); },
            },
            cancel: {
              label: t('fileBrowser.transfer.showInFolder'),
              onClick: () => { void invoke('open_in_os', { path: destDir }).catch(() => {}); },
            },
          });
        }
      } else if (item.status === 'failed') {
        const toastKey = item.direction === 'upload'
          ? t('fileBrowser.toast.uploadFailed', { name: item.fileName })
          : t('fileBrowser.toast.downloadFailed', { name: item.fileName });
        notify.error(toastKey, {
          description: item.error ?? 'Unknown error',
        });
      }
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh with the current directory's loader
  }, [connectionId, currentPath, isConnected, t]);

  const handleResizeStart = (field: SortField, event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setResizingColumn({ field, left: event.clientX, width: event.currentTarget.parentElement?.clientWidth ?? columnWidths[field] });
  };

  /** SSH-specific directory loader for the DirectoryTree component. */
  const loadSSHDirectories = useCallback(async (path: string): Promise<string[]> => {
    if (!connectionId || !isConnected) return [];
    // Let the tree report failures and keep the branch retryable. Only a
    // successful listing can establish that a directory has no children.
    const entries = await invoke<Array<{ name: string; file_type: 'File' | 'Directory' | 'Symlink' }>>(
      'list_files',
      { connectionId, path },
    );
    return entries.filter(entry => entry.file_type === 'Directory').map(entry => entry.name);
  }, [connectionId, isConnected]);

  // Stable callbacks for DirectoryTree to persist its state per connection.
  // These read connectionId from the closure, but since they're only invoked
  // by DirectoryTree (which re-sets up its save effects on loadDirectory
  // change), they always write to the correct connection's cache slot.
  const handleSaveTreeState = useCallback(
    (exp: Set<string>, nds: Map<string, Array<{ path: string; name: string }>>) => {
      if (connectionId) treeStateCache.set(connectionId, { expanded: exp, nodes: nds });
    },
    [connectionId],
  );

  const handleSaveTreeScroll = useCallback(
    (scrollTop: number) => {
      if (connectionId) treeScrollCache.set(connectionId, scrollTop);
    },
    [connectionId],
  );

  // Compute the initial tree state from cache for the current connection.
  // Memoized so DirectoryTree's reset effect sees stable deps between
  // connection switches.
  const treeInitialExpanded = useMemo(() => {
    const cached = showTree && connectionId ? treeStateCache.get(connectionId) : undefined;
    return cached ? new Set(cached.expanded) : undefined;
  }, [connectionId, showTree]);

  const treeInitialNodes = useMemo(() => {
    const cached = showTree && connectionId ? treeStateCache.get(connectionId) : undefined;
    return cached ? new Map(cached.nodes) : undefined;
  }, [connectionId, showTree]);

  const treeInitialScrollTop = useMemo(
    () => (showTree && connectionId ? treeScrollCache.get(connectionId) : undefined),
    [connectionId, showTree],
  );

  async function loadFiles(
    pathOverride?: string,
    request: { kind: 'navigate' | 'follow' | 'refresh' | 'save'; at?: number; reveal?: string } = { kind: 'refresh' },
  ) {
    if (!connectionId || !isConnected) {
      // Don't clear files on disconnect — preserve the cached file list so
      // the user still sees their directory contents when reconnecting or
      // when isConnected briefly flickers during a tab switch.
      return;
    }
    
    const targetPath = pathOverride ?? currentPath;
    const navigating = request.kind === 'navigate';
    const following = request.kind === 'follow';
    if ((manualLoad.current && !navigating) || (followLoad.current && !navigating && !following)) return;
    manualLoad.current = navigating;
    followLoad.current = following;
    if (navigating) setPathError('');
    const gen = ++loadGenRef.current;
    const isCancelled = () => gen !== loadGenRef.current;
    setIsLoading(true);
    // Fast listings should not flash an overlay over the terminal workspace.
    if (loadingTimerRef.current) clearTimeout(loadingTimerRef.current);
    loadingTimerRef.current = setTimeout(() => setShowLoadingOverlay(true), 200);
    try {
      // withRetry checks isCancelled() before each attempt and after the
      // successful await, so stale calls from a previous connection are
      // discarded without showing an error toast.  maxRetries=2 means up
      // to 3 total attempts with 1 s → 2 s backoff.
      const entries = await withRetry(
        () => invoke<Array<{ name: string; size: number; modified: string | null; permissions: string | null; file_type: 'File' | 'Directory' | 'Symlink'; owner: string | null; group: string | null }>>(
          'list_files',
          { connectionId, path: targetPath },
        ),
        isCancelled,
        { maxRetries: 2, baseDelayMs: 1000 },
      );

      if (isCancelled()) return;
      const parsedFiles: FileItem[] = (entries ?? []).map(entry => {
        const modified = entry.modified ? new Date(entry.modified.replace(' ', 'T')) : null;
        return {
          name: entry.name,
          type: entry.file_type === 'Directory' ? 'directory' : 'file',
          size: entry.size,
          modified: modified && !isNaN(modified.getTime()) ? modified : null,
          permissions: entry.permissions ?? '',
          owner: entry.owner ?? '-',
          group: entry.group ?? '-',
          path: pathJoin(targetPath, entry.name),
        };
      });
      if (targetPath !== '/') parsedFiles.unshift({
        name: '..', type: 'directory', size: 0, modified: null,
        permissions: '', owner: '-', group: '-', path: parentPath(targetPath),
      });

      if (targetPath !== currentPath) {
        const previous: DirectoryView = {
          path: currentPath, selectedFiles, searchTerm,
          scrollTop: scrollRef.current?.scrollTop ?? 0, scrollLeft: scrollRef.current?.scrollLeft ?? 0,
        };
        const { view, history: next } = visitDirectory(history, previous, targetPath, parsedFiles, request.at);
        pendingScroll.current = {
          top: view.scrollTop, left: view.scrollLeft,
          focus: navigating && !request.reveal && !!browserRef.current?.contains(document.activeElement),
        };
        setHistory(next);
        setCurrentPath(targetPath);
        setSearchTerm(view.searchTerm);
        setSelectedFiles(view.selectedFiles);
        setShowFilter(!!view.searchTerm);
        if (request.reveal) revealEntry(request.reveal, parsedFiles, view.selectedFiles, view.searchTerm);
        if (navigating) {
          setIsEditingPath(false);
          // Only explicit toggles change the default for new connections.
          setFollowTerminalDirectory(false);
        }
      } else {
        const names = new Set(parsedFiles.map(file => file.name));
        setSelectedFiles(selected => new Set([...selected].filter(name => names.has(name))));
      }
      setFiles(parsedFiles);
      setPathError('');
      lastFailedFollowPathRef.current = null;
    } catch (error) {
      // CancelledError means a newer load superseded this one — discard silently.
      if (error instanceof CancelledError || gen !== loadGenRef.current) return;

      if (request.kind === 'save') {
        notify.warning(t('fileBrowser.editor.refreshFailed'));
        return;
      }
      if (following) {
        const failedPath = `${connectionId}:${targetPath}`;
        if (lastFailedFollowPathRef.current !== failedPath) {
          lastFailedFollowPathRef.current = failedPath;
          notify.warning(t('fileBrowser.toast.followDirectoryFailed', { path: targetPath }), {
            description: error instanceof Error ? error.message : t('fileBrowser.toast.loadFailedDesc'),
          });
        }
        return;
      }

      // Failed navigation must not replace the list or mutate history.
      setPathError(t('fileBrowser.toolbar.pathFailed', {
        path: targetPath, error: fileOperationError(error, t('fileBrowser.toast.loadFailedDesc')),
      }));
    } finally {
      if (gen === loadGenRef.current) {
        manualLoad.current = false;
        followLoad.current = false;
        setIsLoading(false);
        if (loadingTimerRef.current) clearTimeout(loadingTimerRef.current);
        setShowLoadingOverlay(false);
      }
    }
  }

  const navigateTo = (path: string, at?: number) => {
    if (treeOverlay) {
      setTreeOverlay(false);
      requestAnimationFrame(() => fileListRef.current?.focus({ preventScroll: true }));
    }
    // Retain the path typed by the user. Normalization is only for comparisons.
    const target = path;
    if (target === currentPath) {
      if (manualLoad.current || followLoad.current) cancelListing();
      setIsEditingPath(false);
      setPathError('');
      return;
    }
    void loadFiles(target, { kind: 'navigate', at });
  };

  function revealEntry(path: string, listing: FileItem[], selected: Set<string>, filter: string) {
    const file = listing.find(entry => entry.path === path);
    if (!file) return;
    if (!file.name.toLowerCase().includes(filter.toLowerCase())) {
      setSearchTerm('');
      setShowFilter(false);
    }
    revealAfterRender.current = path;
    setSelectedFiles(selected.has(file.name) ? new Set(selected) : new Set([file.name]));
  }

  // A second editor or manual browsing can move the shared pane away from
  // the source directory. Back to terminal intentionally skips this step.
  React.useImperativeHandle(revealFileRef, () => (path: string) => {
    if (!isConnected) return;
    fileListRef.current?.focus({ preventScroll: true });
    const directory = parentPath(path);
    if (directory === currentPath) {
      navigateTo(directory);
      revealEntry(path, files, selectedFiles, searchTerm);
      return;
    }
    const at = history.entries.map(view => view.path).lastIndexOf(directory);
    void loadFiles(directory, { kind: 'navigate', reveal: path, at: at < 0 ? undefined : at });
  });

  const canGoBack = history.index > 0;
  const canGoForward = history.index < history.entries.length - 1;
  const goBack = () => {
    if (canGoBack) navigateTo(history.entries[history.index - 1].path, history.index - 1);
  };
  const goForward = () => {
    if (canGoForward) navigateTo(history.entries[history.index + 1].path, history.index + 1);
  };
  const goUp = () => navigateTo(parentPath(currentPath));

  const editPath = () => {
    setEditPathValue(currentPath);
    setIsEditingPath(true);
    setPathError('');
    requestAnimationFrame(() => pathInputRef.current?.select());
  };

  const handlePathSubmit = () => {
    const trimmed = editPathValue.trim();
    if (trimmed && trimmed !== currentPath) {
      navigateTo(trimmed.startsWith('/') ? trimmed : '/' + trimmed);
    } else setIsEditingPath(false);
  };

  const formatFileSize = (bytes: number) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  const pad = (n: number) => String(n).padStart(2, '0');

  const formatModified = (date: Date | null) => {
    if (!date) return '—';
    const y = date.getFullYear();
    const m = pad(date.getMonth() + 1);
    const d = pad(date.getDate());
    const hh = pad(date.getHours());
    const mm = pad(date.getMinutes());
    const ss = pad(date.getSeconds());
    return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
  };

  const getFileIcon = (file: FileItem) => {
    if (file.name === '..') {
      return <CornerLeftUp className="h-4 w-4 text-muted-foreground/60" />;
    }
    if (file.type === 'directory') {
      return <Folder className="h-4 w-4 text-info" />;
    }
    
    const ext = file.name.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'txt':
      case 'md':
      case 'log':
        return <FileText className="h-4 w-4 text-muted-foreground" />;
      case 'jpg':
      case 'png':
      case 'gif':
      case 'jpeg':
        return <Image className="h-4 w-4 text-success" />;
      case 'zip':
      case 'tar':
      case 'gz':
        return <Archive className="h-4 w-4 text-warning" />;
      case 'js':
      case 'py':
      case 'sh':
      case 'json':
        return <Code className="h-4 w-4 text-info" />;
      default:
        return <File className="h-4 w-4 text-muted-foreground" />;
    }
  };

  const openActionLabel = (file: FileItem) => t(`fileBrowser.editor.${classifyFileByExtension(file.name) === 'text' ? 'edit' : classifyFileByExtension(file.name) === 'image' ? 'preview' : 'open'}`);
  const handleFileDoubleClick = async (file: FileItem) => {
    if (!isConnected) return;
    if (file.type === 'directory') { navigateTo(file.path); return; }
    const key = `${connectionId}\0${file.path}`;
    if (openingRef.current.has(key)) return;
    if (!onOpenInEditor) { notify.info(t('app.noEditorHandler', { name: file.name })); return; }
    openingRef.current.add(key);
    setOpeningFiles(new Set(openingRef.current));
    try { await onOpenInEditor(file.path, file.name); }
    catch (error) { notify.error(t('app.couldNotOpenWindow'), { description: String(error) }); }
    finally { openingRef.current.delete(key); setOpeningFiles(new Set(openingRef.current)); }
  };

  useEffect(() => {
    let disposed = false;
    const off: Array<() => void> = [];
    const register = (subscription: Promise<() => void>) => {
      void subscription.then(fn => { if (disposed) fn(); else { off.push(fn); void emit(EDITOR_FILE_STATE_REQUEST_EVENT, { connectionId }).catch(() => {}); } }).catch(() => {});
    };
    register(listen<EditorFileStateEvent>(EDITOR_FILE_STATE_EVENT, ({ payload }) => {
      if (disposed || payload.connectionId !== connectionId) return;
      setEditorStates(previous => ({ ...previous, [`${connectionId}\0${payload.filePath}`]: payload.state }));
    }));
    register(listen<EditorFileSavedEvent>(EDITOR_FILE_SAVED_EVENT, ({ payload }) => {
      if (disposed || payload.connectionId !== connectionId) return;
      setLastSavedFile({ connectionId, name: payload.fileName });
      // Re-read server metadata while keeping the current selection and scroll.
      if (parentPath(payload.filePath) === committedPathRef.current) void loadFiles(committedPathRef.current, { kind: 'save' });
    }));
    return () => { disposed = true; off.forEach(fn => fn()); };
  // loadFiles is an inline handler; subscribe again when its connection/path changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, currentPath, isConnected]);

  // Index (within the current sorted list) of the last plain click, used as
  // the anchor for Shift+Click range selection. Reset when the list changes.
  const lastSelectedIndexRef = useRef<number | null>(null);

  const handleFileSelect = (fileName: string, event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const index = sortedFiles.findIndex((f) => f.name === fileName);
    const lastIndex = lastSelectedIndexRef.current;

    if (event.shiftKey && lastIndex !== null && index !== -1) {
      // Shift+Click: select the contiguous range from the anchor to this row,
      // excluding the ".." parent row which is never part of a selection.
      const [start, end] = lastIndex <= index ? [lastIndex, index] : [index, lastIndex];
      const rangeNames = sortedFiles
        .slice(start, end + 1)
        .map((f) => f.name)
        .filter((name) => name !== '..');
      const newSelected = new Set(selectedFiles);
      rangeNames.forEach((name) => newSelected.add(name));
      // Keep non-range selections only when Ctrl/Cmd is also held; a plain
      // Shift+Click behaves like the platform default and replaces the range.
      if (!event.ctrlKey && !event.metaKey) {
        setSelectedFiles(new Set(rangeNames));
      } else {
        setSelectedFiles(newSelected);
      }
      return;
    }

    if (event.ctrlKey || event.metaKey) {
      // Ctrl/Cmd + Click: toggle this row in/out of the selection and move
      // the range anchor so a following Shift+Click ranges from this row.
      const newSelected = new Set(selectedFiles);
      if (newSelected.has(fileName)) {
        newSelected.delete(fileName);
      } else {
        newSelected.add(fileName);
      }
      setSelectedFiles(newSelected);
      lastSelectedIndexRef.current = index;
    } else {
      // Plain click: single-select this row (keeps double-click navigation).
      setSelectedFiles(new Set([fileName]));
      lastSelectedIndexRef.current = index;
    }
  };

  const handleFileClick = (file: FileItem, event: React.MouseEvent) => {
    // The ".." row is navigation-only: it is never selectable, and any click
    // (plain or modifier) navigates back to the parent directory.
    if (file.name === '..') {
      navigateTo(file.path);
      return;
    }
    handleFileSelect(file.name, event);
  };

  const handleUpload = async () => {
    try {
      const selected = await tauriOpen({
        multiple: true,
        directory: false,
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      if (paths.length === 0) return;

      dispatchTransfer({
        type: "ENQUEUE",
        items: buildFileUploadItems(paths, currentPath).map((item) => ({
          ...item,
          connectionId,
        })),
      });
      notify.info(t('fileBrowser.toast.queuedUpload', { count: paths.length }));
    } catch (error) {
      console.error('Upload dialog error:', error);
    }
  };

  const handleUploadFolder = async () => {
    try {
      const selected = await tauriOpen({
        multiple: true,
        directory: true,
        recursive: true,
      });
      if (!selected) return;

      const directoryPaths = Array.isArray(selected) ? selected : [selected];
      if (directoryPaths.length === 0) return;

      dispatchTransfer({
        type: "ENQUEUE",
        items: directoryPaths.map(path => ({ ...directoryUploadItem(path, currentPath), connectionId })),
      });
      notify.info(t('transferQueue.queuedCount', { count: directoryPaths.length }));
    } catch (error) {
      console.error('Upload folder dialog error:', error);
      notify.error(t('fileBrowser.toast.uploadFolderFailed'), {
        description:
          error instanceof Error ? error.message : t('fileBrowser.toast.uploadFolderFailedDesc'),
      });
    }
  };

  const handleDownload = async (file: FileItem) => {
    try {
      const destPath = await save({ defaultPath: file.name });
      if (!destPath) return;

      dispatchTransfer({
        type: "ENQUEUE",
        items: [{
          connectionId,
          fileName: file.name,
          direction: "download" as const,
          sourcePath: file.path,
          destinationPath: destPath,
          totalBytes: file.size,
        }],
      });
    } catch (error) {
      console.error('Download dialog error:', error);
    }
  };

  const handleDownloadMultiple = async (selectedFileItems: FileItem[]) => {
    if (!selectedFileItems.length) return;
    try {
      const destDir = await tauriOpen({ directory: true });
      if (!destDir || Array.isArray(destDir)) return;
      dispatchTransfer({
        type: "ENQUEUE",
        items: selectedFileItems.map(file => ({
          ...confinedFileDownload(connectionId, parentPath(file.path), destDir, file.name, file.size),
          ...(file.type === 'directory' ? { directory: { localPath: destDir, directoryName: file.name } } : {}),
        })),
      });
      notify.info(t('transferQueue.queuedCount', { count: selectedFileItems.length }));
    } catch (error) {
      console.error('Download dialog error:', error);
    }
  };

  const handleDownloadDirectory = async (directory: FileItem) => {
    try {
      const destDir = await tauriOpen({ directory: true });
      if (!destDir || Array.isArray(destDir)) return;

      setDirectoryTransfer({
        sourcePath: directory.path,
        destinationRoot: destDir,
        destinationDirectoryName: directory.name,
      });
    } catch (error) {
      console.error('Download directory dialog error:', error);
    }
  };

  const openCreateDialog = (kind: RemoteCreateTarget['kind'], returnFocus: HTMLElement | null) => {
    setCreateTarget({ kind, connectionId, directory: currentPath, returnFocus });
  };

  const createRemoteItem = async (target: RemoteCreateTarget, name: string) => {
    if (target.directory === currentPath && files.some(file => file.name === name)) {
      throw new Error(t('workbench.nameTaken'));
    }
    const path = pathJoin(target.directory, name);
    const isFolder = target.kind === 'folder';
    const created = isFolder
      ? await invoke<boolean>('create_directory', { connectionId: target.connectionId, path })
      : await invoke<boolean>('create_file', { connectionId: target.connectionId, path, content: '', createOnly: true });
    if (!created) {
      throw new Error(t(isFolder ? 'fileBrowser.toast.folderCreateFailedDesc' : 'fileBrowser.toast.fileCreateFailedDesc'));
    }
    notify.success(t(isFolder ? 'fileBrowser.toast.folderCreated' : 'fileBrowser.toast.fileCreated', { name }));
    pendingFileListChangesRef.current.push({
      connectionId: target.connectionId,
      directories: [normalizePathSeparators(target.directory)],
    });
  };

  function handleDeleteFile(file: FileItem) {
    setDeletingFiles([file]);
  };

  function handleDeleteSelected() {
    const selectedItems = files.filter(f => selectedFiles.has(f.name) && f.name !== '..');
    if (selectedItems.length === 0) return;
    setDeletingFiles(selectedItems);
  }

  const hasOpenEditor = (file: FileItem) => {
    const key = `${connectionId}\0${file.path}`;
    return Object.entries(editorStates).some(([path, state]) => state !== 'closed'
      && (path === key || (file.type === 'directory' && path.startsWith(`${key}/`))));
  };

  const confirmDeleteFile = async () => {
    if (!deletingFiles || deletingFiles.length === 0) return;
    if (deletingFiles.some(hasOpenEditor)) {
      notify.warning(t('filePanel.dialog.closeEditorFirst'));
      return;
    }

    const epoch = viewEpoch.current;
    const failed: string[] = [];

    for (const file of deletingFiles) {
      try {
        await invoke<boolean>('delete_file', {
          connectionId,
          path: file.path,
          isDirectory: file.type === 'directory',
        });
      } catch (error) {
        console.error('[FileBrowser] Failed to delete file:', error);
        failed.push(file.name);
      }
    }

    if (deletingFiles.length === 1 && failed.length === 0) {
      notify.success(t('fileBrowser.toast.deleted', { name: deletingFiles[0].name }));
    } else if (failed.length === 0) {
      notify.success(t('fileBrowser.toast.deletedMultiple', { count: deletingFiles.length }));
    } else if (failed.length === deletingFiles.length) {
      notify.error(t('fileBrowser.toast.deleteFailed'), {
        description: t('fileBrowser.toast.deleteFailedDesc'),
      });
    } else {
      notify.error(t('fileBrowser.toast.deleteSomeFailed', { failed: failed.length, total: deletingFiles.length }));
    }

    if (epoch !== viewEpoch.current) return;
    setDeletingFiles(null);
    setSelectedFiles(new Set());
    void loadFiles();
  };

  const cancelDeleteFile = () => {
    setDeletingFiles(null);
  };

  function handleCopyFiles(files: FileItem[]) {
    if (files.length === 0) return;
    setFileClipboard({ connectionId, files, operation: 'copy' });
    notify.success(t('fileBrowser.toast.copiedToClipboard', { count: files.length }));
  };

  function handleCutFiles(files: FileItem[]) {
    if (files.length === 0) return;
    setFileClipboard({ connectionId, files, operation: 'cut' });
    notify.success(t('fileBrowser.toast.cutToClipboard', { count: files.length }));
  };

  const pasteSources = useMemo(() => {
    const parentDirectories = new Set<string>();
    const copiedDirectories = new Set<string>();
    for (const file of clipboard?.files ?? []) {
      parentDirectories.add(parentPath(file.path));
      if (file.type === 'directory') copiedDirectories.add(normalizePathSeparators(file.path));
    }
    return { parentDirectories, copiedDirectories };
  }, [clipboard]);

  function canPasteInto(directory: string) {
    if (!clipboard || !isConnected || isLoading || isPasting) return false;
    let path = normalizePathSeparators(directory);
    if (pasteSources.parentDirectories.has(path)) return false;
    // Check destination ancestors against copied folders, independent of the clipboard size.
    while (path !== '/') {
      if (pasteSources.copiedDirectories.has(path)) return false;
      path = parentPath(path);
    }
    return true;
  }

  const canPasteHere = canPasteInto(currentPath);

  async function handlePasteFiles(directory: string) {
    if (!clipboard || pasteInProgressRef.current || !canPasteInto(directory)) return;
    const { files: entries, operation } = clipboard;
    if (operation === 'cut' && entries.some(hasOpenEditor)) {
      notify.warning(t('filePanel.dialog.closeEditorFirst'));
      return;
    }

    pasteInProgressRef.current = true;
    setIsPasting(true);
    const pastedEntries: FileItem[] = [];
    const remaining: FileItem[] = [];
    let firstFailure = '';
    try {
      for (const file of entries) {
        const destPath = pasteDestination(directory, file.name);
        try {
          if (operation === 'copy') {
            await invoke<boolean>('copy_file', { connectionId, sourcePath: file.path, destPath });
          } else {
            await invoke<boolean>('rename_file', { connectionId, oldPath: file.path, newPath: destPath });
          }
          pastedEntries.push(file);
        } catch (error) {
          remaining.push(file);
          firstFailure ||= fileOperationError(error, t('fileBrowser.toast.pasteFailedDesc'));
        }
      }
      if (remaining.length) {
        notify.error(t('fileBrowser.toast.pasteFailed'), {
          description: t('workbench.pasteSkipped', {
            failed: remaining.length, total: entries.length, name: remaining[0].name, reason: firstFailure,
          }),
        });
      } else {
        notify.success(t('fileBrowser.toast.pasted', { count: pastedEntries.length, path: directory }));
      }
    } finally {
      if (operation === 'cut' && pastedEntries.length) {
        setFileClipboard(previous => {
          if (previous !== clipboard) return previous;
          return remaining.length ? { ...clipboard, files: remaining } : null;
        });
      }
      if (pastedEntries.length) {
        pendingFileListChangesRef.current.push({
          connectionId,
          directories: operation === 'cut'
            ? [normalizePathSeparators(directory), ...pastedEntries.map(file => parentPath(file.path))]
            : [normalizePathSeparators(directory)],
        });
        const pastedFolders = pastedEntries.filter(file => file.type === 'directory');
        if (pastedFolders.length) {
          const paths = new Set([normalizePathSeparators(directory)]);
          if (operation === 'cut') {
            for (const folder of pastedFolders) paths.add(parentPath(folder.path));
          }
          // A paste can complete after switching sessions. Invalidate the
          // source session's saved listings as well as refreshing the live tree.
          const cached = treeStateCache.get(connectionId);
          if (cached) {
            const nodes = new Map(cached.nodes);
            for (const path of paths) nodes.delete(path);
            treeStateCache.set(connectionId, { ...cached, nodes });
          }
          setTreeRefresh({ connectionId, paths: [...paths] });
        }
      }
      pasteInProgressRef.current = false;
      setIsPasting(false);
    }
  }

  // Refresh a changed directory if it is still visible when the operation finishes.
  // Wait for pending navigation so the refresh cannot pull the user away.
  useEffect(() => {
    const changes = pendingFileListChangesRef.current;
    if (!changes.length || isLoading || isPasting) return;
    pendingFileListChangesRef.current = [];
    const visiblePath = normalizePathSeparators(currentPath);
    if (isConnected && changes.some(change => change.connectionId === connectionId && change.directories.includes(visiblePath))) {
      void loadFiles();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- loadFiles closes over the view state listed below
  }, [connectionId, currentPath, isConnected, isLoading, isPasting, createTarget]);

  const pasteLabel = clipboard
    ? t('fileBrowser.contextMenu.pasteWithCount', { count: clipboard.files.length })
    : t('fileBrowser.contextMenu.paste');

  function pasteMenuItem(path: string, label = pasteLabel, enabled = canPasteInto(path)) {
    return (
      <ContextMenuItem disabled={!enabled} onSelect={() => { void handlePasteFiles(path); }}>
        <ClipboardPaste className="h-4 w-4" />
        {label}
        {path === currentPath && <FileMenuShortcut keys="Mod+V" />}
      </ContextMenuItem>
    );
  }

  function handleRenameFile(file: FileItem) {
    setRenamingFile(file);
    setNewFileName(file.name);
  };

  const handleRenameConfirm = async () => {
    if (renamingFile && !renamePending.current.has(renamingFile)) {
      if (newFileName === renamingFile.name) { handleRenameCancel(); return; }
      if (invalidEntryName(newFileName)) {
        notify.error(t('filePanel.dialog.invalidName'));
        return;
      }
      if (files.some(file => file.name === newFileName)) {
        notify.error(t('workbench.nameTaken'));
        return;
      }
      const epoch = viewEpoch.current;
      if (hasOpenEditor(renamingFile)) {
        notify.warning(t('filePanel.dialog.closeEditorFirst'));
        return;
      }
      renamePending.current.add(renamingFile);
      try {
        await invoke<boolean>('rename_file', {
          connectionId,
          oldPath: renamingFile.path,
          newPath: pathJoin(currentPath, newFileName),
        });
        if (epoch !== viewEpoch.current) return;
        setSelectedFiles(new Set([newFileName]));
        notify.success(t('fileBrowser.toast.renamed', { oldName: renamingFile.name, newName: newFileName }));
        setRenamingFile(null);
        setNewFileName('');
        void loadFiles();
      } catch (error) {
        console.error('Failed to rename file:', error);
        notify.error(t('fileBrowser.toast.renameFailed'), {
          description: error instanceof Error ? error.message : t('fileBrowser.toast.renameFailedDesc'),
        });
      } finally {
        renamePending.current.delete(renamingFile);
      }
    }
  };

  function handleRenameCancel() {
    setRenamingFile(null);
    setNewFileName('');
  };

  const handleCopyPath = (file: FileItem) => {
    void writeClipboardText(file.path);
    notify.success(t('fileBrowser.toast.pathCopied'));
  };

  const handleFileInfo = (file: FileItem) => {
    notify.info(t('fileBrowser.toast.fileInfo', {
      name: file.name,
      size: formatFileSize(file.size),
      modified: formatModified(file.modified),
      permissions: file.permissions,
    }), { description: t('fileBrowser.column.owner') + ' · ' + file.owner + ':' + file.group });
  };

  const handleDuplicateFile = async (file: FileItem) => {
    const epoch = viewEpoch.current;
    const dot = file.type === 'file' ? file.name.lastIndexOf('.') : -1;
    const hasExtension = dot > 0 && dot < file.name.length - 1;
    const stem = hasExtension ? file.name.slice(0, dot) : file.name;
    const extension = hasExtension ? file.name.slice(dot) : '';
    const existingNames = new Set(files.map(entry => entry.name));
    let newName = `${stem}_copy${extension}`;
    for (let n = 2; existingNames.has(newName); n += 1) {
      newName = `${stem}_copy_${n}${extension}`;
    }
    try {
      await invoke<boolean>('copy_file', {
        connectionId,
        sourcePath: file.path,
        destPath: pasteDestination(parentPath(file.path), newName),
      });
      
      notify.success(t('fileBrowser.toast.duplicated', { name: file.name, newName }));
      if (epoch === viewEpoch.current) void loadFiles();
    } catch (error) {
      console.error('Failed to duplicate file:', error);
      notify.error(t('fileBrowser.toast.duplicateFailed'), {
        description: fileOperationError(error, t('fileBrowser.toast.duplicateFailedDesc')),
      });
    }
  };

  // Drag and drop: the hook owns the Tauri `onDragDropEvent` subscription and
  // hit-tests `event.position` (physical px → CSS px) against `dropZoneRef`.
  const dropZoneRef = useRef<HTMLDivElement>(null);
  // Stable ref to the hook's `clearDragOver`; captured via ref so the drop
  // handler can clear the overlay defensively without creating a circular
  // callback dependency (the hook takes `handleOsFilesDropped` as `onDrop`,
  // and we need to call `clearDragOver` from inside that same handler).
  const clearDragOverRef = useRef<() => void>(() => {});

  const handleOsFilesDropped = useCallback(async (paths: string[]) => {
    // Defensive: clear the overlay immediately before any async work. The hook
    // already clears on `drop`, but some OS/driver combinations never deliver
    // the drop event (observed intermittently on macOS) and the overlay would
    // otherwise remain visible until the 10 s safety timer fires.
    clearDragOverRef.current();
    if (!isConnected || paths.length === 0) return;
    try {
      // Stat each path in parallel so we know which are files vs directories.
      const { items, skipped } = await planDroppedUploads(paths, currentPath);
      if (items.length) {
        dispatchTransfer({ type: "ENQUEUE", items: items.map(item => ({ ...item, connectionId })) });
        notify.info(t('transferQueue.queuedCount', { count: items.length }));
      }
      if (skipped.length) {
        notify.warning(t('fileBrowser.toast.droppedPathsSkipped', { count: skipped.length }), {
          description: skipped.slice(0, 3).join("\n"),
        });
      }
    } catch (error) {
      console.error("OS drop handler error:", error);
      notify.error(t('fileBrowser.toast.dropUploadFailed'), {
        description:
          error instanceof Error ? error.message : t('fileBrowser.toast.dropUploadFailedDesc'),
      });
    }
  }, [connectionId, currentPath, isConnected, dispatchTransfer, t]);

  const { isDragOver: isDraggingOver, clearDragOver } = useWebviewFileDrop({
    enabled: isConnected,
    targetRef: dropZoneRef,
    onDrop: handleOsFilesDropped,
    priority: 0,
  });
  // Keep the ref in sync with the latest clearDragOver identity.
  clearDragOverRef.current = clearDragOver;

  // Share the unfiltered result with the tree. A refresh, upload, rename or
  // deletion should update both panes without another remote directory read.
  const currentDirectories = useMemo(() => files
    .filter(file => file.type === 'directory' && file.name !== '..')
    .map(file => file.name), [files]);
  const filteredFiles = useMemo(() => {
    const query = searchTerm.toLowerCase();
    return query ? files.filter(file => file.name.toLowerCase().includes(query)) : files;
  }, [files, searchTerm]);
  const collator = useMemo(() => new Intl.Collator(undefined, { sensitivity: 'base' }), []);

  // Sort files (directories first, then by selected field)
  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const sortedFiles = useMemo(() => [...filteredFiles].sort((a, b) => {
    // Always keep ".." at the top
    if (a.name === '..') return -1;
    if (b.name === '..') return 1;
    
    // Always keep directories before files (unless sorting by type explicitly)
    if (a.type !== b.type) {
      return a.type === 'directory' ? -1 : 1;
    }
    
    let comparison = 0;
    
    switch (sortField) {
      case 'name':
        comparison = collator.compare(a.name, b.name);
        break;
      case 'size':
        comparison = a.size - b.size;
        break;
      case 'modified':
        comparison = (a.modified?.getTime() ?? -Infinity) - (b.modified?.getTime() ?? -Infinity);
        break;
      case 'permissions':
        comparison = a.permissions.localeCompare(b.permissions);
        break;
      case 'owner':
        comparison = a.owner.localeCompare(b.owner);
        break;
    }
    
    return sortDirection === 'asc' ? comparison : -comparison;
  }), [filteredFiles, sortField, sortDirection, collator]);
  const windowed = sortedFiles.length > 160;
  const start = windowed ? Math.max(0, Math.min(firstRow, sortedFiles.length - rowCount) - OVERSCAN) : 0;
  const end = windowed ? Math.min(sortedFiles.length, start + rowCount + 2 * OVERSCAN) : sortedFiles.length;

  useLayoutEffect(() => {
    const path = revealAfterRender.current;
    const container = scrollRef.current;
    if (!path || !container) return;
    revealAfterRender.current = null;
    const index = sortedFiles.findIndex(file => file.path === path);
    if (index < 0) return;
    if (windowed) {
      const available = container.clientHeight - (container.querySelector<HTMLElement>('[data-file-list-header]')?.offsetHeight ?? 0);
      if (index * ROW_HEIGHT < container.scrollTop || (index + 1) * ROW_HEIGHT > container.scrollTop + available) {
        container.scrollTop = Math.max(0, index * ROW_HEIGHT - Math.max(0, available - ROW_HEIGHT) / 2);
        setFirstRow(Math.floor(container.scrollTop / ROW_HEIGHT));
      }
    } else {
      fileListRef.current?.querySelectorAll<HTMLElement>('[data-file-path]')[index]?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [selectedFiles, sortedFiles, windowed]);

  const clearFileSelection = () => {
    setSelectedFiles(new Set());
    lastSelectedIndexRef.current = null;
  };

  // Reset the Shift+Click range anchor whenever the visible list changes
  // (files, search, or sort), before the rows become interactive. A passive
  // effect can run after the first click and erase the newly chosen anchor.
  useLayoutEffect(() => {
    lastSelectedIndexRef.current = null;
  }, [files, searchTerm, sortField, sortDirection]);

  // Count actual files/folders (excluding ".." navigation entry)
  const actualItemCount = filteredFiles.filter(file => file.name !== '..').length;
  
    // Status footer stats
    const statusStats = useMemo(() => {
      const items = files.filter(f => f.name !== '..');
      const dirs = items.filter(f => f.type === 'directory').length;
      const fileCount = items.length - dirs;
      const selectedSize = files
        .filter(f => selectedFiles.has(f.name) && f.type === 'file')
        .reduce((sum, f) => sum + f.size, 0);
      return { dirs, fileCount, selectedSize };
    }, [files, selectedFiles]);

  const heightLabel = t(raised ? 'fileBrowser.toolbar.restoreHeight' : 'fileBrowser.toolbar.raise');
  const goHome = () => navigateTo(homeResolvedFor === connectionId ? homePath : '/home');
  const setFilter = (value: string) => {
    setSearchTerm(value);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setFirstRow(0);
    setSelectedFiles(selected => new Set([...selected].filter(name => name.toLowerCase().includes(value.toLowerCase()))));
  };
  const clearFilter = () => {
    setFilter('');
    setShowFilter(false);
    fileListRef.current?.focus({ preventScroll: true });
  };

  if (!isConnected) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground">
        <div className="text-center">
          <Folder className="h-12 w-12 mx-auto mb-4 opacity-50" />
          <p>{t('fileBrowser.connectPrompt')}</p>
        </div>
      </div>
    );
  }

  const directoryTree = showTree && (
    <DirectoryTree
      key={connectionId}
      loadDirectory={loadSSHDirectories}
      currentPath={currentPath}
      currentDirectories={files === UNLOADED_LISTING ? undefined : currentDirectories}
      onNavigate={navigateTo}
      disabled={!isConnected}
      initialExpanded={treeInitialExpanded}
      initialNodes={treeInitialNodes}
      initialScrollTop={treeInitialScrollTop}
      onSaveState={handleSaveTreeState}
      onSaveScroll={handleSaveTreeScroll}
      refreshPaths={treeRefresh?.connectionId === connectionId ? treeRefresh.paths : undefined}
      renderContextMenu={path => (
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => navigateTo(path)}>
            <Folder className="h-4 w-4" />
            {t('fileBrowser.contextMenu.openFolder')}
          </ContextMenuItem>
          {pasteMenuItem(path, t('fileBrowser.contextMenu.pasteIntoFolder'))}
        </ContextMenuContent>
      )}
    />
  );

  return (
    <div ref={browserRef} data-shortcut-scope="files" className={`ssh-files h-full min-h-0 flex flex-col bg-canvas ${resizingColumn ? 'cursor-col-resize select-none' : ''}`}>
      <div className="ssh-file-tools" role="toolbar" aria-label={t('app.fileBrowser')}>
        <button ref={treeToggleRef} type="button" title={t('fileBrowser.toolbar.tree')} aria-pressed={showTree} onClick={() => {
          if (compactPane) { setTreeOverlay(!treeOverlay); return; }
          localStorage.setItem('rshell-file-tree', String(!showTree));
          setTreePreference(!showTree);
        }}><FolderTree /></button>
        <button type="button" title={t('fileBrowser.toolbar.back')} disabled={!canGoBack} onClick={goBack}><ArrowLeft /></button>
        <button type="button" title={t('fileBrowser.toolbar.forward')} disabled={!canGoForward} onClick={goForward}><ArrowRight /></button>
        <button type="button" title={t('fileBrowser.toolbar.parentDir')} disabled={currentPath === '/'} onClick={goUp}><ArrowUp /></button>
        <button type="button" className="ssh-secondary-tool" title={t('fileBrowser.toolbar.home')} onClick={goHome}><Home /></button>
        {host && <bdi className="ssh-host-chip" title={host}>{host}</bdi>}
        <div className="ssh-path" onClick={isEditingPath ? undefined : editPath}>
          {isEditingPath ? (
            <input
              ref={pathInputRef}
              dir="ltr"
              aria-label={t('fileBrowser.toolbar.editPath')}
              aria-invalid={!!pathError}
              autoFocus
              className="h-full w-full bg-transparent px-1 text-xs outline-hidden"
              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
              value={editPathValue}
              onChange={event => { setEditPathValue(event.target.value); setPathError(''); }}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === 'Enter') { event.preventDefault(); handlePathSubmit(); }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  if (manualLoad.current) cancelListing();
                  setPathError('');
                  setIsEditingPath(false);
                  fileListRef.current?.focus({ preventScroll: true });
                }
              }}
              onBlur={() => setIsEditingPath(false)}
            />
          ) : (
            <FileBreadcrumbs segments={breadcrumbSegments(currentPath)} onNavigate={navigateTo} onEdit={editPath} />
          )}
        </div>
        <button type="button" className="ssh-secondary-tool" title={t('fileBrowser.toolbar.refresh')} onClick={() => void loadFiles()} disabled={isLoading}>
          <RefreshCw className={isLoading ? 'animate-spin' : ''} />
        </button>
        <button type="button" aria-pressed={followTerminalDirectory} data-state={followTerminalDirectory ? 'on' : 'off'}
          title={t('fileBrowser.toolbar.followTerminalDirectory')} aria-label={t('fileBrowser.toolbar.followTerminalDirectory')}
          onClick={() => {
            if (followLoad.current) cancelListing();
            setFollowTerminalDirectory(!followTerminalDirectory);
            localStorage.setItem(FOLLOW_TERMINAL_DIRECTORY_KEY, String(!followTerminalDirectory));
          }}
        >
          <LocateFixed /><span className="ssh-tool-label">{t('fileBrowser.toolbar.follow')}</span>
        </button>
        <button type="button" className="ssh-secondary-tool" title={t('fileBrowser.toolbar.newFolder')} aria-label={t('fileBrowser.toolbar.newFolder')} onClick={event => openCreateDialog('folder', event.currentTarget)}>
          <FolderPlus /><span className="ssh-tool-label">{t('fileBrowser.toolbar.newFolder')}</span>
        </button>
        <button type="button" className="ssh-secondary-tool" title={t('fileBrowser.toolbar.uploadFiles')} aria-label={t('fileBrowser.toolbar.uploadFiles')} onClick={handleUpload}>
          <Upload /><span className="ssh-tool-label">{t('fileBrowser.toolbar.upload')}</span>
        </button>
        <button type="button" className="ssh-secondary-tool" title={t('fileBrowser.toolbar.uploadFolder')} onClick={handleUploadFolder}><FolderUp /></button>
        <button type="button" className="ssh-secondary-tool" title={pasteLabel} aria-label={pasteLabel} disabled={!canPasteHere} onClick={() => void handlePasteFiles(currentPath)}>
          <ClipboardPaste />
        </button>
        <div className="ssh-filter">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={filterRef}
            placeholder={t('common.filter')}
            aria-label={t('fileBrowser.searchFiles')}
            data-file-filter
            value={searchTerm}
            onChange={event => setFilter(event.target.value)}
            onBlur={event => { if (!event.currentTarget.parentElement?.contains(event.relatedTarget)) setShowFilter(false); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape') clearFilter();
              if (event.key === 'Enter') fileListRef.current?.querySelector<HTMLElement>('[data-file-path]:not([data-parent])')?.focus();
            }}
            className="min-w-0 flex-1 bg-transparent outline-hidden"
          />
          {(searchTerm || showFilter) && <button type="button" title={t('common.close')} onClick={clearFilter}><X className="size-3.5" /></button>}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" title={t('common.options')}><Ellipsis /></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => openCreateDialog('file', fileListRef.current)}><FilePlus2 />{t('fileBrowser.toolbar.newFile')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openCreateDialog('folder', fileListRef.current)}><FolderPlus />{t('fileBrowser.toolbar.newFolder')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={handleUpload}><Upload />{t('fileBrowser.toolbar.uploadFiles')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={handleUploadFolder}><FolderUp />{t('fileBrowser.toolbar.uploadFolder')}</DropdownMenuItem>
            <DropdownMenuItem disabled={!canPasteHere} onSelect={() => void handlePasteFiles(currentPath)}><ClipboardPaste />{pasteLabel}</DropdownMenuItem>
            {(showAllColumns || compact) && (
              <DropdownMenuCheckboxItem checked={showAllColumns} onCheckedChange={setShowAllColumns}>
                {t('workbench.allColumns')}
              </DropdownMenuCheckboxItem>
            )}
            <DropdownMenuItem onSelect={goHome}><Home />{t('fileBrowser.toolbar.home')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void loadFiles()}><RefreshCw />{t('fileBrowser.toolbar.refresh')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {onToggleHeight && <button type="button" className="ssh-raise" title={heightLabel} aria-label={heightLabel} aria-pressed={raised} onClick={onToggleHeight}>
          {raised ? <PanelBottomClose /> : <PanelBottomOpen />}<span className="ssh-tool-label">{heightLabel}</span>
        </button>}
        <button type="button" title={t('fileBrowser.toolbar.hide')} onClick={onClose}><X /></button>
      </div>
      {pathError && (
        <div role="alert" className="flex min-h-6 shrink-0 items-center gap-2 border-b bg-destructive/10 px-2 text-xs text-destructive">
          <span className="min-w-0 flex-1 truncate" title={pathError}>{pathError}</span>
          <button type="button" title={t('common.close')} onClick={() => setPathError('')}><X className="size-3.5" /></button>
        </div>
      )}

      {/* File List + Directory Tree */}
      <div className="relative min-h-0 flex-1">
        {treeOverlay && <div className="absolute inset-0 z-30 bg-canvas" onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setTreeOverlay(false);
            treeToggleRef.current?.focus();
          }
        }}>{directoryTree}</div>}
        <ResizablePanelGroup
          direction="horizontal"
          autoSaveId={inlineTree ? 'integrated-file-browser-split' : undefined}
          className="h-full"
        >
          {inlineTree && <>
          <ResizablePanel
            id="ssh-dir-tree"
            order={1}
            defaultSize={22}
            minSize={14}
            maxSize={40}
          >
            {directoryTree}
          </ResizablePanel>

          <ResizableHandle />
          </>}

          {/* File list panel */}
          <ResizablePanel id="ssh-file-list" order={2} defaultSize={inlineTree ? 78 : 100} minSize={40}>
            <div
              inert={treeOverlay}
              ref={dropZoneRef}
              className="relative flex flex-col h-full min-h-0 overflow-hidden bg-canvas"
              // Required on Linux/WebKit2GTK: without preventDefault the browser
              // never signals "drop accepted", so Tauri's native drop signal
              // never fires. Also suppresses the browser's default file-open
              // behavior on drop.
              onDragOver={(e) => e.preventDefault()}
            >
              {/* Loading overlay */}
              {showLoadingOverlay && files.length > 0 && (
                <div className="absolute inset-0 z-40 flex items-center justify-center bg-background/50 pointer-events-none">
                  <div className="flex flex-col items-center gap-1.5 bg-background/90 rounded-lg px-4 py-3 shadow-xs border border-border">
                    <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                    <span className="text-[11px] text-muted-foreground">{t('fileBrowser.loading')}</span>
                  </div>
                </div>
              )}

              {/* Drag overlay */}
              {isDraggingOver && (
                <div className="absolute inset-0 bg-accent/20 border-2 border-dashed border-primary z-50 flex items-center justify-center pointer-events-none">
                  <div className="bg-background/90 rounded-lg p-6 shadow-lg">
                    <Upload className="h-12 w-12 mx-auto mb-3 text-primary" />
                    <p className="font-medium">{t('fileBrowser.dropOverlay')}</p>
                    <p className="text-sm text-muted-foreground mt-1">{t('fileBrowser.dropUploadTo', { path: currentPath })}</p>
                  </div>
                </div>
              )}

              {/* Share horizontal scrolling so resized headers always align with their cells. */}
              <div
                className="flex-1 min-h-0 overflow-auto overscroll-contain"
                data-file-list-scroll
                ref={scrollRef}
                onScroll={event => {
                  if (windowed) setFirstRow(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT));
                  const cached = sessionStateCache.get(connectionId);
                  if (!cached || cached.currentPath !== currentPath) return;
                  cached.scrollTop = event.currentTarget.scrollTop;
                  cached.scrollLeft = event.currentTarget.scrollLeft;
                }}
              >
                <div className="min-h-full flex flex-col" style={{ minWidth: columns.reduce((total, field) => total + columnWidths[field], 24) }}>
                  <div className="sticky top-0 z-20 flex h-6 shrink-0 border-b border-border px-3" data-file-list-header>
                    {columns.map(field => (
                      <div
                        key={field}
                        className={`relative flex min-w-0 shrink-0 items-center ${field === 'name' ? 'grow' : ''}`}
                        style={{ width: columnWidths[field] }}
                      >
                        <button
                          type="button"
                          onClick={() => handleSort(field)}
                          title={t(`fileBrowser.column.${field}`)}
                          className={`flex h-full min-w-0 w-full items-center gap-1 text-xs hover:text-foreground ${field === 'name' ? '' : field === 'size' ? 'justify-end pe-1' : 'px-2'} ${sortField === field ? 'text-foreground' : 'text-muted-foreground'}`}
                        >
                          <span className="truncate">{t(`fileBrowser.column.${field}`)}</span>
                          {sortField === field && (sortDirection === 'asc'
                            ? <ArrowUp className="size-3 shrink-0 text-primary" />
                            : <ArrowDown className="size-3 shrink-0 text-primary" />)}
                        </button>
                        <div
                          className="group absolute -right-1 inset-y-0 z-10 flex w-2 cursor-col-resize items-center justify-center hover:bg-muted"
                          onMouseDown={event => handleResizeStart(field, event)}
                        >
                          <GripVertical className="size-3 opacity-0 group-hover:opacity-70" />
                        </div>
                      </div>
                    ))}
                  </div>

                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <div
                      ref={fileListRef}
                      className={`flex-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring transition-opacity duration-150 ${showLoadingOverlay && files.length > 0 ? 'opacity-40' : ''}`}
                      data-columns-container
                      // Keep the full extent during a window swap. WebKit clamps
                      // scrollTop when the previous spacer unmounts before the new rows.
                      style={windowed ? { minHeight: sortedFiles.length * ROW_HEIGHT, paddingBlockStart: start * ROW_HEIGHT } : undefined}
                      role="region"
                      aria-label={t('fileBrowser.fileList')}
                      tabIndex={0}
                      onClick={event => {
                        if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target) || event.target.closest('[data-file-path]')) return;
                        event.currentTarget.focus({ preventScroll: true });
                        clearFileSelection();
                      }}
                    >
                      {/* Initial loading indicator */}
                      {isLoading && files.length === 0 && (
                        <div className="flex flex-col items-center justify-center h-40 gap-2">
                          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground/60" />
                          <span className="text-[11px] text-muted-foreground/60">{t('fileBrowser.loading')}</span>
                        </div>
                      )}
                      {/* File Rows */}
                      {actualItemCount === 0 && !isLoading && (
                        <div className="flex flex-col items-center justify-center py-6 gap-2 text-muted-foreground">
                          {searchTerm ? <SearchX className="h-6 w-6" /> : <Folder className="h-6 w-6" />}
                          <span className="text-xs">{t(searchTerm ? 'fileBrowser.empty.noResults' : 'fileBrowser.empty.folder')}</span>
                        </div>
                      )}
                      {sortedFiles.slice(start, end).map((file, offset) => {
                        const index = start + offset;
                        const isParent = file.name === '..';
                        const isDir = file.type === 'directory' && !isParent;
                        const isSel = selectedFiles.has(file.name);
                        const opening = openingFiles.has(`${connectionId}\0${file.path}`);
                        const editorState = editorStates[`${connectionId}\0${file.path}`];
                        return (
                        <ContextMenu key={file.path}>
                          <ContextMenuTrigger asChild>
                            <div
                              data-file-path={file.path}
                              style={windowed ? { height: ROW_HEIGHT } : undefined}
                              data-selected={isSel}
                              data-parent={isParent || undefined}
                              tabIndex={0}
                              aria-label={file.name}
                              aria-busy={opening}
                              className={`group/file select-none flex items-center px-3 py-0.5 cursor-pointer focus-visible:outline-2 focus-visible:outline-ring ${
                                isSel ? 'bg-accent/80' : isParent ? 'text-muted-foreground hover:bg-muted' : 'hover:bg-muted'
                              }`}
                              onClick={(e) => { e.currentTarget.focus(); handleFileClick(file, e); }}
                              onKeyDown={event => {
                                if (event.target !== event.currentTarget || event.nativeEvent.isComposing || event.keyCode === 229) return;
                                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                                  event.preventDefault();
                                  const next = event.key === 'ArrowDown' ? event.currentTarget.nextElementSibling : event.currentTarget.previousElementSibling;
                                  if (next instanceof HTMLElement && next.hasAttribute('data-file-path')) next.focus();
                                  return;
                                }
                                if (event.key !== 'Enter') return;
                                event.preventDefault(); event.stopPropagation();
                                if (file.name !== '..') setSelectedFiles(new Set([file.name]));
                                void handleFileDoubleClick(file);
                              }}
                              onDoubleClick={() => { if (!isParent) void handleFileDoubleClick(file); }}
                              onContextMenu={() => {
                                // Right-clicking a non-selected row singles it out,
                                // except the ".." parent row, which is never selectable.
                                if (file.name !== '..' && !selectedFiles.has(file.name)) {
                                  setSelectedFiles(new Set([file.name]));
                                  lastSelectedIndexRef.current = index;
                                }
                              }}
                            >
                    <div className="flex grow shrink-0 items-center gap-2 min-w-0" style={{ width: columnWidths.name }}>
                      {getFileIcon(file)}
                      {renamingFile?.name === file.name ? (
                        <Input
                          aria-label={t('fileBrowser.column.name')}
                          value={newFileName}
                          onChange={(e) => setNewFileName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === 'Enter') void handleRenameConfirm();
                            if (e.key === 'Escape') handleRenameCancel();
                          }}
                          onContextMenu={event => event.stopPropagation()}
                          onBlur={handleRenameConfirm}
                          className="text-sm h-6 px-1"
                          autoFocus
                        />
                      ) : (
                        <span className={`overflow-hidden text-ellipsis whitespace-pre text-xs ${isDir ? 'font-medium' : ''}`} title={file.name}>{file.name}</span>
                      )}
                      {file.type === 'file' && !renamingFile && (<>
                        {editorState && editorState !== 'closed' && <span className={`shrink-0 text-[10px] ${editorState === 'modified' || editorState === 'error' ? 'text-warning' : 'text-muted-foreground'}`} title={t(`fileBrowser.editor.state.${editorState}`)} aria-label={t(`fileBrowser.editor.state.${editorState}`)}>{editorState === 'modified' ? '●' : editorState === 'saving' ? <Loader2 className="h-3 w-3 animate-spin" /> : editorState === 'error' ? '!' : '↗'}</span>}
                        <button type="button" className="ssh-open-action ml-auto mr-1 shrink-0 rounded px-1.5 py-0.5 text-[11px] text-primary hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring" aria-label={`${openActionLabel(file)}: ${file.name}`} disabled={opening} onClick={event => { event.stopPropagation(); setSelectedFiles(new Set([file.name])); void handleFileDoubleClick(file); }} onDoubleClick={event => event.stopPropagation()}>
                          {opening ? <Loader2 className="h-3 w-3 animate-spin" /> : openActionLabel(file)}
                        </button>
                      </>
                      )}
                    </div>
                    <div className="shrink-0 truncate text-right pr-2 text-muted-foreground" style={{ width: columnWidths.size }}>
                      {file.type === 'file' ? formatFileSize(file.size) : ''}
                    </div>
                    {showPermissions && <div className="shrink-0 truncate px-2 text-muted-foreground" title={file.permissions} style={{ width: columnWidths.permissions }}>
                      {isParent ? '' : file.permissions}
                    </div>}
                    {!compact && <div className="shrink-0 truncate px-2 text-muted-foreground" title={isParent ? undefined : file.owner + ':' + file.group} style={{ width: columnWidths.owner }}>
                      {isParent ? '' : `${file.owner}:${file.group}`}
                    </div>}
                    {showModified && <div className="shrink-0 truncate px-2 text-muted-foreground" title={isParent ? undefined : formatModified(file.modified)} style={{ width: columnWidths.modified }}>
                      {!isParent ? formatModified(file.modified) : ''}
                    </div>}
                            </div>
                          </ContextMenuTrigger>

                          <ContextMenuContent className="ssh-file-menu" collisionPadding={8}>
                  {/* File-specific actions */}
                  {file.type === 'file' && (
                    <>
                      <ContextMenuItem onClick={() => handleFileDoubleClick(file)}>
                        {classifyFileByExtension(file.name) === 'text' ? <Edit className="mr-2 h-4 w-4" /> : <Eye className="mr-2 h-4 w-4" />}
                        {openActionLabel(file)}
                        <FileMenuShortcut keys="Enter" />
                      </ContextMenuItem>
                      {onOpenInLogMonitor && (
                        <ContextMenuItem onClick={() => {
                          const fullPath = currentPath.endsWith('/')
                            ? `${currentPath}${file.name}`
                            : `${currentPath}/${file.name}`;
                          onOpenInLogMonitor(fullPath);
                        }}>
                          <ScrollText className="mr-2 h-4 w-4" />
                          {t('fileBrowser.contextMenu.openInLogMonitor')}
                        </ContextMenuItem>
                      )}
                      <ContextMenuSeparator />
                    </>
                  )}
                  
                  {/* Directory-specific actions */}
                  {file.type === 'directory' && (
                    <>
                      <ContextMenuItem onClick={() => handleFileDoubleClick(file)}>
                        <Folder className="mr-2 h-4 w-4" />
                        {t('fileBrowser.contextMenu.openFolder')}
                        <FileMenuShortcut keys="Enter" />
                      </ContextMenuItem>
                      {pasteMenuItem(file.path, t('fileBrowser.contextMenu.pasteIntoFolder'))}
                      {!isParent && (
                        <ContextMenuItem onClick={() => selectedFiles.size > 1 && selectedFiles.has(file.name)
                          ? handleDownloadMultiple(files.filter(f => selectedFiles.has(f.name) && f.name !== '..'))
                          : handleDownloadDirectory(file)}>
                          <FolderDown className="mr-2 h-4 w-4" />
                          {t('fileBrowser.contextMenu.downloadDirectory')}
                        </ContextMenuItem>
                      )}
                      <ContextMenuSeparator />
                    </>
                  )}

                  {/* Common actions */}
                  {file.name !== '..' && (
                    <>
                      <ContextMenuItem disabled={isLoading} onSelect={() => handleCopyFiles(selectedFiles.has(file.name) && selectedFiles.size > 1 ? files.filter(f => selectedFiles.has(f.name) && f.name !== '..') : [file])}>
                        <Copy className="mr-2 h-4 w-4" />
                        {t('fileBrowser.contextMenu.copy')}
                        <FileMenuShortcut keys="Mod+C" />
                      </ContextMenuItem>
                      <ContextMenuItem disabled={isLoading} onSelect={() => handleCutFiles(selectedFiles.has(file.name) && selectedFiles.size > 1 ? files.filter(f => selectedFiles.has(f.name) && f.name !== '..') : [file])}>
                        <Scissors className="mr-2 h-4 w-4" />
                        {t('fileBrowser.contextMenu.cut')}
                        <FileMenuShortcut keys="Mod+X" />
                      </ContextMenuItem>
                      {file.type === 'file' && clipboard && pasteMenuItem(currentPath, pasteLabel, canPasteHere)}
                      <ContextMenuSeparator />
                      
                      <ContextMenuItem onClick={() => handleRenameFile(file)}>
                        <FileEdit className="mr-2 h-4 w-4" />
                        {t('fileBrowser.contextMenu.rename')}
                        {selectedFiles.size === 1 && <FileMenuShortcut keys="F2" />}
                      </ContextMenuItem>
                      <ContextMenuItem disabled={isLoading} onSelect={() => { void handleDuplicateFile(file); }}>
                        <Layers className="mr-2 h-4 w-4" />
                        {t('fileBrowser.contextMenu.duplicate')}
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                    </>
                  )}

                  {/* Download */}
                  {file.type === 'file' && (
                    <>
                      <ContextMenuItem
                        onClick={() => selectedFiles.size > 1 && selectedFiles.has(file.name)
                          ? handleDownloadMultiple(files.filter(f => selectedFiles.has(f.name) && f.name !== '..'))
                          : handleDownload(file)}
                      >
                        <Download className="mr-2 h-4 w-4" />
                        {t('fileBrowser.contextMenu.download')}
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                    </>
                  )}

                  {/* Information and sharing */}
                  <ContextMenuItem onClick={() => handleCopyPath(file)}>
                    <Link className="mr-2 h-4 w-4" />
                    {t('fileBrowser.contextMenu.copyPath')}
                  </ContextMenuItem>
                  <ContextMenuItem onClick={() => handleFileInfo(file)}>
                    <Info className="mr-2 h-4 w-4" />
                    {t('fileBrowser.contextMenu.fileInfo')}
                  </ContextMenuItem>

                  {/* Destructive actions */}
                  {file.name !== '..' && (
                    <>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        variant="destructive"
                        onClick={() => selectedFiles.size > 1 && selectedFiles.has(file.name)
                          ? handleDeleteSelected()
                          : handleDeleteFile(file)}
                      >
                        <Trash2 className="mr-2 h-4 w-4" />
                        {t('fileBrowser.contextMenu.delete')}
                        <FileMenuShortcut keys="Delete" />
                      </ContextMenuItem>
                    </>
                  )}
                          </ContextMenuContent>
                        </ContextMenu>
                      );
                      })}
                    </div>
                  </ContextMenuTrigger>

                  {/* Empty space context menu */}
                  <ContextMenuContent className="ssh-file-menu" collisionPadding={8}>
              {pasteMenuItem(currentPath, pasteLabel, canPasteHere)}
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={() => openCreateDialog('file', fileListRef.current)}>
                <File className="mr-2 h-4 w-4" />
                {t('fileBrowser.contextMenu.newFile')}
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => openCreateDialog('folder', fileListRef.current)}>
                <FolderPlus className="mr-2 h-4 w-4" />
                {t('fileBrowser.contextMenu.newFolder')}
              </ContextMenuItem>
              <ContextMenuSeparator />
              
              <ContextMenuItem onClick={handleUpload}>
                <Upload className="mr-2 h-4 w-4" />
                {t('fileBrowser.contextMenu.upload')}
              </ContextMenuItem>
              <ContextMenuItem onClick={handleUploadFolder}>
                <FolderUp className="mr-2 h-4 w-4" />
                {t('fileBrowser.contextMenu.uploadFolder')}
              </ContextMenuItem>
              <ContextMenuItem onClick={() => loadFiles()}>
                <RefreshCw className="mr-2 h-4 w-4" />
                {t('fileBrowser.contextMenuRefresh')}
              </ContextMenuItem>
              <ContextMenuSeparator />
              
              <ContextMenuItem disabled={selectedFiles.size === 0} onSelect={clearFileSelection}>
                <X className="mr-2 h-4 w-4" />
                {t('fileBrowser.clearSelection')}
                <FileMenuShortcut keys="Escape" />
              </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
                </div>
              </div>

              <div className="ssh-file-status" title={t('fileBrowser.multiSelectHint')}>
                <span title={t('fileBrowser.status.items', { dirs: statusStats.dirs, files: statusStats.fileCount })}>
                  {t('fileBrowser.items', { count: actualItemCount })}
                </span>
                <bdi className="min-w-0 flex-1 truncate font-mono">{currentPath}</bdi>
                {lastSavedFile?.connectionId === connectionId && <span role="status" className="truncate text-success">{t('fileBrowser.editor.saved', { name: lastSavedFile.name })}</span>}
                {selectedFiles.size > 0 && <>
                  <span className="shrink-0 text-primary" title={t('fileBrowser.status.selectedSize', { size: formatFileSize(statusStats.selectedSize) })}>
                    {t('fileBrowser.selected', { count: selectedFiles.size })}
                  </span>
                  <button type="button" title={t('fileBrowser.contextMenu.copy')} onClick={() => handleCopyFiles(files.filter(file => selectedFiles.has(file.name)))}><Copy /></button>
                  <button type="button" title={t('fileBrowser.contextMenu.cut')} onClick={() => handleCutFiles(files.filter(file => selectedFiles.has(file.name)))}><Scissors /></button>
                  <button type="button" title={t('fileBrowser.toolbar.delete')} onClick={handleDeleteSelected}><Trash2 /></button>
                  <button type="button" title={t('common.close')} onClick={clearFileSelection}><X /></button>
                </>}
              </div>
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>

      {/* Transfer Queue */}
      <TransferQueue
        transfers={transfers}
        dispatch={dispatchTransfer}
        expanded={queueExpanded}
        onToggleExpanded={() => setQueueExpanded(p => !p)}
      />

      {directoryTransfer && (
        <DirectoryTransferDialog
          open
          onOpenChange={(open) => {
            if (!open) setDirectoryTransfer(null);
          }}
          direction="download"
          connectionId={connectionId}
          sourcePath={directoryTransfer.sourcePath}
          destPath={directoryTransfer.destinationRoot}
          destinationDirectoryName={directoryTransfer.destinationDirectoryName}
          onComplete={() => {}}
        />
      )}

      {createTarget?.connectionId === connectionId && (
        <RemoteCreateDialog
          target={createTarget}
          onCreate={(name) => createRemoteItem(createTarget, name)}
          onClose={() => setCreateTarget((active) => active === createTarget ? null : active)}
        />
      )}

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={!!deletingFiles} onOpenChange={(open) => !open && setDeletingFiles(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deletingFiles && deletingFiles.length > 1
                ? t('fileBrowser.deleteMultipleTitle', { count: deletingFiles.length })
                : deletingFiles?.[0]?.type === 'directory'
                  ? t('fileBrowser.deleteFolderTitle')
                  : t('fileBrowser.deleteFileTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deletingFiles && deletingFiles.length > 1 ? (
                <span>
                  {t('fileBrowser.deleteMultipleConfirm', { count: deletingFiles.length })}
                  {deletingFiles.some(f => f.type === 'directory') && (
                    <span className="block mt-2 text-destructive font-medium">
                      {t('fileBrowser.deleteFolderWarning')}
                    </span>
                  )}
                  <span className="mt-2 block max-h-40 overflow-y-auto rounded border border-border bg-muted/40 p-2 text-xs">
                    {deletingFiles.map(f => f.name).join(', ')}
                  </span>
                </span>
              ) : (
                <>
                  {t('fileBrowser.deleteConfirm', { name: deletingFiles?.[0]?.name })}
                  {deletingFiles?.[0]?.type === 'directory' && (
                    <span className="block mt-2 text-destructive font-medium">
                      {t('fileBrowser.deleteFolderWarning')}
                    </span>
                  )}
                </>
              )}
              {t('fileBrowser.cannotBeUndone')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={cancelDeleteFile}>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDeleteFile} className="bg-destructive hover:bg-destructive/90">
              {t('common.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

    </div>
  );
}
