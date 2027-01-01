/**
 * Directory Synchronization Dialog
 *
 * FileZilla-style sync: compares local & remote directories,
 * shows a diff preview with checkboxes, then executes the sync.
 *
 * Flow: Configure → Compare → Review → Sync
 */
import { useState, useCallback, useEffect, useRef } from "react";
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { invoke } from "@tauri-apps/api/core";
import { notify } from '@/lib/notifications';
import { confinedFileDownload } from "@/lib/confined-download";
import { submit, getTransferById, type SubmittedTransfer } from "@/lib/transfer-queue-service";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "./ui/dialog";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Progress } from "./ui/progress";
import { Label } from "./ui/label";
import { Switch } from "./ui/switch";
import { Badge } from "./ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import {
  Upload,
  Download,
  FolderPlus,
  Trash2,
  Equal,
  AlertTriangle,
  RefreshCw,
  Play,
  X,
  CheckCheck,
  ChevronRight,
  Filter,
  ArrowRightLeft,
} from "lucide-react";
import type { FileEntry } from "@/lib/file-entry-types";
import { pathJoin, formatSize } from "@/lib/file-entry-types";
import {
  type SyncEntry,
  type SyncListingEntry,
  toggleSyncEntry,
  transferBytes,
  type SyncConfig,
  type SyncProgress,
  type SyncCriteria,
  type SyncDirection,
  type SyncSummary,
  DEFAULT_SYNC_CONFIG,
  INITIAL_SYNC_PROGRESS,
  computeSyncSummary,
  compareDirectoryPreview,
} from "@/lib/sync-types";

// ── Props ──

export interface SyncDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  localPath: string;
  remotePath: string;
  /** Callbacks for actual file operations */
  onLoadLocalDir: (path: string) => Promise<FileEntry[]>;
  onLoadRemoteDir: (path: string) => Promise<FileEntry[]>;
  onCreateRemoteDir: (path: string) => Promise<void>;
  onDeleteRemoteItem: (path: string, isDirectory: boolean) => Promise<void>;
  /** Called when sync completes to refresh panels */
  onSyncComplete: () => void;
}

// ── Action icons ──

function actionIcon(action: SyncEntry["action"]) {
  switch (action) {
    case "upload":
      return <Upload className="h-3.5 w-3.5 text-blue-500" />;
    case "download":
      return <Download className="h-3.5 w-3.5 text-green-500" />;
    case "create-dir":
      return <FolderPlus className="h-3.5 w-3.5 text-yellow-500" />;
    case "delete-remote":
      return <Trash2 className="h-3.5 w-3.5 text-destructive" />;
    case "skip":
      return <Equal className="h-3.5 w-3.5 text-muted-foreground" />;
    case "conflict":
      return <AlertTriangle className="h-3.5 w-3.5 text-orange-500" />;
  }
}

function actionLabel(action: SyncEntry["action"], t: TFunction<"translation", undefined>): string {
  switch (action) {
    case "upload":
      return t('syncDialog.actionUpload');
    case "download":
      return t('syncDialog.actionDownload');
    case "create-dir":
      return t('syncDialog.actionCreateDir');
    case "delete-remote":
      return t('syncDialog.actionDelete');
    case "skip":
      return t('syncDialog.actionIdentical');
    case "conflict":
      return t('syncDialog.actionConflict');
  }
}

// ── Component ──

export function SyncDialog(props: SyncDialogProps) {
  if (!props.open) return null;
  // A preview belongs to exactly one pair of roots in one session.
  const key = JSON.stringify([props.connectionId, props.localPath, props.remotePath]);
  return <SyncDialogContent key={key} {...props} />;
}

function SyncDialogContent({
  open,
  onOpenChange,
  connectionId,
  localPath,
  remotePath,
  onLoadLocalDir,
  onLoadRemoteDir,
  onCreateRemoteDir,
  onDeleteRemoteItem,
  onSyncComplete,
}: SyncDialogProps) {
  const { t, i18n } = useTranslation();
  const zeroBytes = `${(0).toLocaleString(i18n.resolvedLanguage)} B`;
  const comparedSize = (size?: number, directory = false) => {
    if (size == null) return "—";
    return size === 0 && !directory ? zeroBytes : formatSize(size);
  };
  // Config
  const [config, setConfig] = useState<SyncConfig>({ ...DEFAULT_SYNC_CONFIG });
  const [excludeInput, setExcludeInput] = useState(
    DEFAULT_SYNC_CONFIG.excludePatterns.join(", "),
  );

  // Comparison results
  const [entries, setEntries] = useState<SyncEntry[]>([]);
  const [retained, setRetained] = useState<string[]>([]);
  const [compared, setCompared] = useState(false);

  // Progress
  const [progress, setProgress] = useState<SyncProgress>({
    ...INITIAL_SYNC_PROGRESS,
  });
  const operation = useRef<AbortController | null>(null);
  // The in-flight transfer submitted to the global queue service, so the
  // Cancel button can stop it for real (backend cancel_transfer).
  const activeTransferRef = useRef<SubmittedTransfer | null>(null);

  useEffect(() => () => {
    operation.current?.abort();
    activeTransferRef.current?.cancel();
  }, []);

  function updateConfig(changes: Partial<SyncConfig>) {
    setConfig(current => ({ ...current, ...changes }));
    setCompared(false);
  }

  // Filter for result table
  const [showSkipped, setShowSkipped] = useState(false);

  // ── Parse exclude patterns ──
  const parseExcludes = useCallback(() => {
    return excludeInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }, [excludeInput]);

  // ── Compare directories ──
  const handleCompare = useCallback(async () => {
    const controller = new AbortController();
    operation.current = controller;
    setCompared(false);
    setEntries([]);
    setRetained([]);
    setProgress({ ...INITIAL_SYNC_PROGRESS, phase: "comparing" });

    const excludePatterns = parseExcludes();
    try {
      const [localEntries, remoteEntries] = await Promise.all(
        config.recursive ? [
          invoke<SyncListingEntry[]>("list_local_files_recursive", { path: localPath, excludePatterns }),
          invoke<SyncListingEntry[]>("list_remote_files_recursive", { connectionId, path: remotePath, excludePatterns }),
        ] : [
          onLoadLocalDir(localPath),
          onLoadRemoteDir(remotePath),
        ],
      );
      if (controller.signal.aborted) return;
      const preview = compareDirectoryPreview(localEntries, remoteEntries, "", { ...config, excludePatterns });
      setEntries(preview.entries);
      setRetained(preview.retained);
      setCompared(true);
      setProgress((p) => ({ ...p, phase: "completed" }));
    } catch (err) {
      if (controller.signal.aborted) return;
      notify.error(t('syncDialog.comparisonFailed'), {
        description: err instanceof Error ? err.message : String(err),
      });
      setProgress((p) => ({
        ...p,
        phase: "error",
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [
    config,
    parseExcludes,
    localPath,
    remotePath,
    connectionId,
    onLoadLocalDir,
    onLoadRemoteDir,
    t,
  ]);

  // ── Execute sync ──
  const handleSync = useCallback(async () => {
    const checkedEntries = entries.filter((e) => e.checked);
    if (checkedEntries.length === 0) {
      notify.info(t('syncDialog.noItemsSelected'));
      return;
    }

    const controller = new AbortController();
    operation.current = controller;
    const totalBytes = checkedEntries.reduce((sum, entry) => sum + transferBytes(entry), 0);
    setProgress({
      phase: "syncing",
      totalItems: checkedEntries.length,
      processedItems: 0,
      bytesTransferred: 0,
      totalBytes,
    });

    let processedItems = 0;
    let bytesTransferred = 0;
    let errorCount = 0;

    for (const entry of checkedEntries) {
      if (controller.signal.aborted) return;

      setProgress((p) => ({
        ...p,
        processedItems,
        currentItem: entry.relativePath,
        bytesTransferred,
      }));

      try {
        switch (entry.action) {
          case "create-dir": {
            if (config.direction === "remote-to-local") {
              await invoke("create_local_directory_confined", {
                destinationRoot: localPath,
                relativePath: entry.relativePath,
              });
            } else {
              await onCreateRemoteDir(pathJoin(remotePath, entry.relativePath));
            }
            break;
          }
          case "delete-remote": {
            await onDeleteRemoteItem(pathJoin(remotePath, entry.relativePath), entry.isDirectory);
            break;
          }
          case "upload":
          case "download": {
            const size = transferBytes(entry);
            const baseBytes = bytesTransferred;
            const transfer = submit(
              entry.action === "download"
                ? confinedFileDownload(connectionId, remotePath, localPath, entry.relativePath, size)
                : {
                    connectionId,
                    fileName: entry.relativePath,
                    direction: "upload",
                    sourcePath: pathJoin(localPath, entry.relativePath),
                    destinationPath: pathJoin(remotePath, entry.relativePath),
                    totalBytes: size,
                  },
              {
                onRawProgress: (event) => {
                  if (controller.signal.aborted) return;
                  setProgress((p) => ({ ...p, bytesTransferred: baseBytes + event.transferred }));
                },
              },
            );
            activeTransferRef.current = transfer;
            let outcome;
            try {
              outcome = await transfer.done;
            } finally {
              activeTransferRef.current = null;
            }
            if (controller.signal.aborted) return;
            if (outcome === "cancelled") {
              setCompared(false);
              onSyncComplete();
              setProgress((p) => ({ ...p, phase: "cancelled" }));
              notify.info(t('syncDialog.syncCancelled'));
              return;
            }
            if (outcome === "failed") {
              throw new Error(getTransferById(transfer.id)?.error ?? t("syncDialog.syncFailed"));
            }
            bytesTransferred += size;
            break;
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        errorCount++;
        notify.error(t('syncDialog.toastFailed', { path: entry.relativePath }), {
          description: err instanceof Error ? err.message : String(err),
        });
      }

      processedItems++;
    }

    if (controller.signal.aborted) return;
    setCompared(false);
    setProgress((p) => ({
      ...p,
      phase: "completed",
      processedItems,
      bytesTransferred,
    }));

    if (errorCount === 0) {
      notify.success(
        t('syncDialog.toastComplete', { count: processedItems }),
      );
    } else {
      notify.warning(
        t('syncDialog.toastFinishedWithErrors', { errorCount, processedItems }),
      );
    }

    onSyncComplete();
  }, [
    config.direction,
    entries,
    localPath,
    remotePath,
    connectionId,
    onCreateRemoteDir,
    onDeleteRemoteItem,
    onSyncComplete,
    t,
  ]);

  // ── Bulk selection ──
  const selectAll = () =>
    setEntries((prev) =>
      prev.map((e) =>
        e.action !== "skip" && e.action !== "conflict" ? { ...e, checked: true } : e,
      ),
    );
  const selectNone = () =>
    setEntries((prev) => prev.map((e) => ({ ...e, checked: false })));

  // ── Filtered entries for display ──
  const displayEntries = showSkipped
    ? entries
    : entries.filter((e) => e.action !== "skip");

  const summary: SyncSummary = computeSyncSummary(entries);
  const checkedCount = summary.toUpload + summary.toDownload + summary.toCreateDir + summary.toDelete;
  const isBusy =
    progress.phase === "comparing" || progress.phase === "syncing";
  const progressPercent =
    progress.totalItems > 0
      ? Math.round((progress.processedItems / progress.totalItems) * 100)
      : 0;

  return (
    <Dialog open={open} onOpenChange={isBusy ? undefined : onOpenChange}>
      <DialogContent aria-describedby={undefined} className={`sync-preview top-0! left-0! translate-x-0! translate-y-0! inset-0! m-auto! flex! flex-col! sm:max-w-3xl! max-h-[calc(100dvh-2rem)]! overflow-y-auto ${compared ? "h-[min(720px,calc(100dvh-2rem))]!" : "h-fit!"}`}>
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <ArrowRightLeft className="h-5 w-5" />
            {t('syncDialog.title')}
          </DialogTitle>
        </DialogHeader>

        {/* ── Paths ── */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs shrink-0">
          <div className="min-w-0">
            <Label className="text-muted-foreground text-[11px]">
              {t('syncDialog.localDirectory')}
            </Label>
            <div className="mt-0.5 px-2 py-1 bg-muted/50 rounded text-xs font-mono truncate" dir="ltr" title={localPath}>
              {localPath}
            </div>
          </div>
          <div className="min-w-0">
            <Label className="text-muted-foreground text-[11px]">
              {t('syncDialog.remoteDirectory')}
            </Label>
            <div className="mt-0.5 px-2 py-1 bg-muted/50 rounded text-xs font-mono truncate" dir="ltr" title={remotePath}>
              {remotePath}
            </div>
          </div>
        </div>

        {/* ── Configuration ── */}
        <div className="space-y-3 border border-border rounded-md p-3 shrink-0">
          <div className="flex items-center gap-4 flex-wrap">
            {/* Direction */}
            <div className="flex items-center gap-2">
              <Label className="text-xs whitespace-nowrap">{t('syncDialog.direction')}</Label>
              <Select
                value={config.direction}
                onValueChange={(v) =>
                  updateConfig({ direction: v as SyncDirection, deleteOrphaned: false })
                }
                disabled={isBusy}
              >
                <SelectTrigger aria-label={t('syncDialog.direction')} className="h-8! text-xs w-[160px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="local-to-remote">
                    {t('syncDialog.directionLocalToRemote')}
                  </SelectItem>
                  <SelectItem value="remote-to-local">
                    {t('syncDialog.directionRemoteToLocal')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Criteria */}
            <div className="flex items-center gap-2">
              <Label className="text-xs whitespace-nowrap">{t('syncDialog.compareBy')}</Label>
              <Select
                value={config.criteria}
                onValueChange={(v) =>
                  updateConfig({ criteria: v as SyncCriteria })
                }
                disabled={isBusy}
              >
                <SelectTrigger aria-label={t('syncDialog.compareBy')} className="h-8! text-xs w-[140px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="size">{t('syncDialog.criteriaSize')}</SelectItem>
                  <SelectItem value="modified">{t('syncDialog.criteriaDate')}</SelectItem>
                  <SelectItem value="size+modified">
                    {t('syncDialog.criteriaSizeDate')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex items-center gap-4 flex-wrap">
            {/* Recursive */}
            <div className="flex items-center gap-2">
              <Switch
                id="sync-recursive"
                checked={config.recursive}
                onCheckedChange={(v) =>
                  updateConfig({ recursive: v })
                }
                disabled={isBusy}
              />
              <Label htmlFor="sync-recursive" className="text-xs">
                {t('syncDialog.recursive')}
              </Label>
            </div>

            {/* Delete orphaned */}
            <div className="flex items-center gap-2">
              <Switch
                id="sync-delete"
                checked={config.deleteOrphaned}
                onCheckedChange={(v) =>
                  updateConfig({ deleteOrphaned: v })
                }
                disabled={isBusy || config.direction !== "local-to-remote"}
              />
              <Label htmlFor="sync-delete" className="text-xs text-destructive">
                {t('syncDialog.deleteOrphaned')}
              </Label>
            </div>
          </div>

          {/* Exclude patterns */}
          <div className="flex items-center gap-2">
            <Filter className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <Label className="text-xs whitespace-nowrap">{t('syncDialog.exclude')}</Label>
            <input
              aria-label={t('syncDialog.exclude')}
              className="min-w-0 flex-1 h-8 text-xs bg-muted/50 rounded px-2 outline-hidden placeholder:text-muted-foreground/50"
              placeholder={t('syncDialog.excludePlaceholder')}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={excludeInput}
              onChange={(e) => {
                setExcludeInput(e.target.value);
                setCompared(false);
              }}
              disabled={isBusy}
            />
          </div>
        </div>

        {/* ── Comparison Results ── */}
        {compared && (
          <div className="flex-1 min-h-56 shrink-0 flex flex-col overflow-auto">
            {/* Summary bar */}
            <div className="flex items-center gap-2 text-xs py-1 flex-wrap shrink-0">
              {summary.toUpload > 0 && (
                <Badge
                  variant="secondary"
                  className="text-[11px] gap-1 h-5"
                >
                  <Upload className="h-3 w-3 text-blue-500" />
                  {t('syncDialog.badgeUpload', { count: summary.toUpload })}
                </Badge>
              )}
              {summary.toCreateDir > 0 && (
                <Badge
                  variant="secondary"
                  className="text-[11px] gap-1 h-5"
                >
                  <FolderPlus className="h-3 w-3 text-yellow-500" />
                  {t('syncDialog.badgeMkdir', { count: summary.toCreateDir })}
                </Badge>
              )}
              {summary.toDelete > 0 && (
                <Badge
                  variant="secondary"
                  className="text-[11px] gap-1 h-5"
                >
                  <Trash2 className="h-3 w-3 text-destructive" />
                  {t('syncDialog.badgeDelete', { count: summary.toDelete })}
                </Badge>
              )}
              {summary.toDownload > 0 && (
                <Badge
                  variant="secondary"
                  className="text-[11px] gap-1 h-5"
                >
                  <Download className="h-3 w-3 text-green-500" />
                  {t('syncDialog.badgeDownload', { count: summary.toDownload })}
                </Badge>
              )}
              {summary.skipped > 0 && (
                <Badge
                  variant="outline"
                  className="text-[11px] gap-1 h-5"
                >
                  <Equal className="h-3 w-3" />
                  {t('syncDialog.badgeIdentical', { count: summary.skipped })}
                </Badge>
              )}
              {summary.conflicts > 0 && (
                <Badge
                  variant="outline"
                  className="text-[11px] gap-1 h-5 border-orange-400"
                >
                  <AlertTriangle className="h-3 w-3 text-orange-500" />
                  {t('syncDialog.badgeConflict', { count: summary.conflicts })}
                </Badge>
              )}
              <span className="text-muted-foreground text-[11px] ml-auto">
                {t('syncDialog.badgeTotal', { size: comparedSize(summary.totalBytes) })}
              </span>
            </div>

            {retained.length > 0 && (
              <details className="sync-retained">
                <summary>{t(config.direction === 'local-to-remote' ? 'nightShift.retainedRemote' : 'nightShift.retainedLocal',
                  { total: retained.length })}</summary>
                <pre dir="ltr" tabIndex={0}>{retained.join('\n')}</pre>
              </details>
            )}

            {/* Bulk actions */}
            <div className="flex flex-wrap items-center gap-2 mb-1 shrink-0">
              <Button
                variant="ghost"
                size="sm"
                className="h-6 text-[11px] px-2"
                onClick={selectAll}
                disabled={isBusy}
              >
                <CheckCheck className="h-3 w-3 mr-1" />
                {t('syncDialog.selectAll')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 text-[11px] px-2"
                onClick={selectNone}
                disabled={isBusy}
              >
                {t('syncDialog.deselectAll')}
              </Button>
              <div className="flex items-center gap-1 ml-auto">
                <Checkbox
                  id="show-skipped"
                  checked={showSkipped}
                  onCheckedChange={(v) => setShowSkipped(v === true)}
                  className="h-3.5 w-3.5"
                />
                <Label
                  htmlFor="show-skipped"
                  className="text-[11px] text-muted-foreground"
                >
                  {t('syncDialog.showIdentical')}
                </Label>
              </div>
            </div>

            {/* Result table */}
            <div className="flex-1 min-h-32 overflow-auto border border-border rounded">
              <table className="w-full min-w-[520px] text-xs" style={{ tableLayout: "fixed" }}>
                <colgroup>
                  <col style={{ width: 28 }} />
                  <col />
                  <col style={{ width: 80 }} />
                  <col style={{ width: 70 }} />
                  <col style={{ width: 70 }} />
                </colgroup>
                <thead className="sticky top-0 bg-muted z-10">
                  <tr className="border-b border-border text-muted-foreground">
                    <th className="px-1 py-0.5" />
                    <th className="text-left px-2 py-0.5 font-medium">
                      {t('syncDialog.columnPath')}
                    </th>
                    <th className="text-center px-1 py-0.5 font-medium">
                      {t('syncDialog.columnAction')}
                    </th>
                    <th className="text-right px-2 py-0.5 font-medium">
                      {t('syncDialog.columnLocal')}
                    </th>
                    <th className="text-right px-2 py-0.5 font-medium">
                      {t('syncDialog.columnRemote')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {displayEntries.map((entry) => (
                    <tr
                      key={entry.relativePath}
                      className={`border-b border-border/40 ${
                        entry.action === "delete-remote"
                          ? "bg-destructive/5"
                          : entry.action === "skip"
                            ? "opacity-50"
                            : ""
                      }`}
                    >
                      <td className="px-1 py-0.5 text-center">
                        {entry.action !== "skip" && entry.action !== "conflict" && (
                          <Checkbox
                            aria-label={entry.relativePath}
                            checked={entry.checked}
                            onCheckedChange={() => setEntries(prev => toggleSyncEntry(prev, entry))}
                            className="h-3.5 w-3.5"
                            disabled={isBusy}
                          />
                        )}
                      </td>
                      <td className="px-2 py-0.5 truncate">
                        <div className="flex items-center gap-1 min-w-0">
                          {entry.isDirectory ? (
                            <FolderPlus className="h-3 w-3 text-yellow-500 shrink-0" />
                          ) : (
                            <ChevronRight className="h-3 w-3 text-muted-foreground shrink-0" />
                          )}
                          <span
                            className="truncate"
                            title={entry.relativePath}
                          >
                            {entry.relativePath}
                          </span>
                        </div>
                      </td>
                      <td className="px-1 py-0.5">
                        <div className="flex items-center justify-center gap-1">
                          {actionIcon(entry.action)}
                          <span className="text-[11px]">
                            {actionLabel(entry.action, t)}
                          </span>
                        </div>
                      </td>
                      <td className="text-right px-2 py-0.5 text-muted-foreground">
                        {comparedSize(entry.localSize, entry.isDirectory)}
                      </td>
                      <td className="text-right px-2 py-0.5 text-muted-foreground">
                        {comparedSize(entry.remoteSize, entry.isDirectory)}
                      </td>
                    </tr>
                  ))}
                  {displayEntries.length === 0 && (
                    <tr>
                      <td
                        colSpan={5}
                        className="text-center py-6 text-muted-foreground"
                      >
                        {retained.length > 0
                          ? t('nightShift.noSyncActions')
                          : entries.length === 0
                            ? t('syncDialog.noDifferences')
                            : `${t('syncDialog.allIdentical')} ✓`}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ── Progress Bar ── */}
        {isBusy && (
          <div className="space-y-1 shrink-0">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {progress.phase === "comparing"
                  ? t('syncDialog.comparing')
                  : t('syncDialog.syncingItem', { item: progress.currentItem ?? "" })}
              </span>
              <span>
                {progress.processedItems}/{progress.totalItems}
              </span>
            </div>
            <Progress value={progressPercent} className="h-1.5" />
          </div>
        )}

        {/* ── Footer ── */}
        <DialogFooter className="gap-2 sm:gap-2 shrink-0">
          {isBusy && (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                operation.current?.abort();
                activeTransferRef.current?.cancel();
                setProgress(p => ({ ...p, phase: "cancelled" }));
                if (progress.phase === "syncing") {
                  setCompared(false);
                  onSyncComplete();
                  notify.info(t('syncDialog.syncCancelled'));
                }
              }}
            >
              <X className="h-4 w-4 mr-1" />
              {t('common.cancel')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={handleCompare}
            disabled={isBusy}
          >
            <RefreshCw
              className={`h-4 w-4 mr-1 ${progress.phase === "comparing" ? "animate-spin" : ""}`}
            />
            {compared ? t('syncDialog.recompareButton') : t('syncDialog.compareButton')}
          </Button>
          {compared && (
            <Button
              size="sm"
              onClick={handleSync}
              disabled={isBusy || checkedCount === 0}
            >
              <Play className="h-4 w-4 mr-1" />
              {t('syncDialog.syncItems', { count: checkedCount })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
