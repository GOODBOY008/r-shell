import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from 'react-i18next';
import { invoke } from "@tauri-apps/api/core";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import { ScrollArea } from "./ui/scroll-area";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";
import {
  Upload,
  Download,
  X,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Clock,
  Ban,
  Trash2,
  RotateCcw,
  FileUp,
  FolderOpen,
} from "lucide-react";
import type {
  TransferItem,
  TransferAction,
} from "@/lib/transfer-queue-reducer";
import { getActiveTransferCount } from "@/lib/transfer-queue-reducer";
import { cancelTransfer, useTransferQueue } from "@/lib/transfer-queue-service";
import { formatSize, localParentPath } from "@/lib/file-entry-types";
import { ConnectionStorageManager } from '@/lib/connection-storage';
import { notify } from '@/lib/notifications';

// ---------- Legacy type export for backward compatibility ----------
export type { TransferItem } from "@/lib/transfer-queue-reducer";

// ---------- Types ----------

interface TransferQueueProps {
  transfers: TransferItem[];
  dispatch: React.Dispatch<TransferAction>;
  expanded: boolean;
  onToggleExpanded: () => void;
}

// ---------- Helpers ----------

function formatSpeed(bytesPerSec: number): string {
  if (bytesPerSec === 0) return "—";
  return `${formatSize(bytesPerSec)}/s`;
}

function formatEta(item: TransferItem): string {
  if (
    item.status !== "transferring" ||
    item.speed === 0 ||
    item.totalBytes === 0
  )
    return "—";
  const remaining = Math.max(0, item.totalBytes - item.bytesTransferred);
  const seconds = Math.ceil(remaining / item.speed);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.ceil((seconds % 3600) / 60)}m`;
}

function statusIcon(status: TransferItem["status"]) {
  switch (status) {
    case "queued":
      return <Clock className="h-3.5 w-3.5 text-muted-foreground" />;
    case "transferring":
      return <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-500" />;
    case "completed":
      return <CheckCircle2 className="h-3.5 w-3.5 text-green-500" />;
    case "failed":
      return <AlertCircle className="h-3.5 w-3.5 text-destructive" />;
    case "cancelled":
      return <Ban className="h-3.5 w-3.5 text-muted-foreground" />;
  }
}

// ---------- Component ----------

export function TransferQueue({
  transfers,
  dispatch,
  expanded,
  onToggleExpanded,
}: TransferQueueProps) {
  const { t } = useTranslation();
  const activeCount = getActiveTransferCount(transfers);
  const prevActiveCount = useRef(activeCount);

  // Auto-expand when new transfers arrive
  useEffect(() => {
    if (activeCount > prevActiveCount.current && !expanded) {
      onToggleExpanded();
    }
    prevActiveCount.current = activeCount;
  }, [activeCount, expanded, onToggleExpanded]);

  if (transfers.length === 0 && !expanded) {
    return null;
  }

  const completedCount = transfers.filter(
    (t) => t.status === "completed",
  ).length;
  const failedCount = transfers.filter((t) => t.status === "failed").length;

  return (
    <Collapsible
      open={expanded}
      onOpenChange={onToggleExpanded}
      className="border-t border-border bg-muted/30"
    >
      <div className="flex items-center justify-between">
        <CollapsibleTrigger asChild>
          <button className="flex flex-1 items-center px-3 py-1 text-xs hover:bg-muted/50 transition">
            <span className="flex items-center gap-2 font-medium">
              {expanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronUp className="h-3 w-3" />
              )}
              {t('transferQueue.transfers')}
              {activeCount > 0 && (
                <Badge
                  variant="secondary"
                  className="text-[10px] px-1.5 py-0 h-4"
                >
                  {t('transferQueue.active', { count: activeCount })}
                </Badge>
              )}
              {completedCount > 0 && (
                <span className="text-green-500">{t('transferQueue.done', { count: completedCount })}</span>
              )}
              {failedCount > 0 && (
                <span className="text-destructive">{t('transferQueue.failed', { count: failedCount })}</span>
              )}
            </span>
          </button>
        </CollapsibleTrigger>
        {transfers.length > 0 && (
          <Button variant="ghost" size="sm" className="h-5 px-1.5 text-[10px]"
            onClick={() => dispatch({ type: "CLEAR_COMPLETED" })}>
            <Trash2 className="h-3 w-3 mr-1" />{t('transferQueue.clear')}
          </Button>
        )}
      </div>
      <CollapsibleContent>
        <ScrollArea className="max-h-40 overflow-hidden *:data-[slot=scroll-area-viewport]:max-h-40">
          {transfers.length === 0 ? (
            <div className="flex items-center justify-center h-12 text-xs text-muted-foreground">
              {t('transferQueue.noTransfers')}
            </div>
          ) : (
            <div className="divide-y divide-border">
              {transfers.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-2 px-3 py-1 text-xs"
                >
                  {item.direction === "upload" ? (
                    <Upload className="h-3 w-3 text-blue-400 shrink-0" />
                  ) : (
                    <Download className="h-3 w-3 text-green-400 shrink-0" />
                  )}
                  {statusIcon(item.status)}
                  <span
                    className="truncate flex-1 min-w-0"
                    title={item.fileName}
                  >
                    {item.fileName}
                    {item.directoryProgress && <span className="block truncate text-muted-foreground">{t(`directoryTransferDialog.method.${item.directoryProgress.method}`)}</span>}
                  </span>

                  {item.status === "transferring" && (
                    <>
                      <progress className="w-20 h-1.5 accent-primary"
                        aria-label={t('transferQueue.fileProgress', { name: item.fileName })}
                        max={100} value={item.totalBytes && (!item.directoryProgress || item.directoryProgress.phase === 'transferring') ? item.progress : undefined} />
                      <span className="text-muted-foreground w-10 text-right">
                        {item.totalBytes ? `${item.progress}%` : '—'}
                      </span>
                      <span className="text-muted-foreground w-16 text-right">
                        {formatSpeed(item.speed)}
                      </span>
                      <span className="text-muted-foreground w-10 text-right">
                        {formatEta(item)}
                      </span>
                    </>
                  )}

                  {item.status === "completed" && <span className="text-muted-foreground shrink-0">{formatSize(item.totalBytes)}</span>}

                  {item.status === "failed" && (
                    <span
                      className="text-destructive truncate max-w-[150px]"
                      title={item.error}
                    >
                      {item.error}
                    </span>
                  )}

                  <TransferActions item={item} dispatch={dispatch} compact />
                </div>
              ))}
            </div>
          )}
        </ScrollArea>
      </CollapsibleContent>
    </Collapsible>
  );
}

function TransferActions({ item, dispatch, compact = false, retryDisabled = false }: {
  item: TransferItem;
  dispatch: React.Dispatch<TransferAction>;
  compact?: boolean;
  retryDisabled?: boolean;
}) {
  const { t } = useTranslation();
  const openPath = (path: string) => {
    void invoke('open_in_os', { path }).catch(error => {
      notify.error(t('fileEditorView.failedToOpenWithOs'), { description: String(error) });
    });
  };
  const iconClass = compact ? 'size-5 shrink-0' : 'size-7 shrink-0';
  if (item.status === 'completed') {
    if (item.direction !== 'download') return null;
    return <>
      <Button variant="ghost" size="icon" className={iconClass}
        title={t(item.directory ? 'fileBrowser.contextMenu.openFolder' : 'transferQueue.openFile')} aria-label={t(item.directory ? 'fileBrowser.contextMenu.openFolder' : 'transferQueue.openFile')}
        onClick={() => openPath(item.destinationPath)}><FileUp className="size-3.5" /></Button>
      <Button variant="ghost" size="icon" className={iconClass}
        title={t('transferQueue.showInFolder')} aria-label={t('transferQueue.showInFolder')}
        onClick={() => openPath(localParentPath(item.destinationPath))}><FolderOpen className="size-3.5" /></Button>
    </>;
  }

  const retry = item.status === 'failed' || item.status === 'cancelled';
  const label = t(retry ? 'transferQueue.retry' : 'transferQueue.cancel');
  const Icon = retry ? RotateCcw : X;
  return <Button variant={compact ? 'ghost' : 'outline'} size={compact ? 'icon' : 'sm'}
    className={compact ? iconClass : 'h-7 text-xs'} disabled={retry && retryDisabled} title={label}
    aria-label={t(retry ? 'transferQueue.retryFile' : 'transferQueue.cancelFile', { name: item.fileName })}
    onClick={() => retry ? dispatch({ type: 'RETRY', id: item.id }) : cancelTransfer(item.id)}>
    {compact ? <Icon className="size-3.5" /> : label}
  </Button>;
}

interface FileWorkspaceQueueProps {
  connectionId: string;
  connectionName: string;
  isConnected: boolean;
}

function TransferError({ error }: { error: string }) {
  if (error.length <= 32) return <span className="file-transfer-error">{error}</span>;
  // Keep the full server response available without pushing other jobs
  // below the fold. FTP errors often repeat both the path and reply code.
  const reply = error.match(/\[(\d{3})\]\s*(\1\b[^\r\n]+)/)?.[2];
  return <details className="file-transfer-error">
    <summary title={error}>{reply ?? error}</summary>
    <p>{error}</p>
  </details>;
}

const WorkspaceQueueRow = React.memo(function WorkspaceQueueRow({ item, owner, dispatch, retryDisabled }: {
  item: TransferItem;
  owner: string;
  dispatch: React.Dispatch<TransferAction>;
  retryDisabled: boolean;
}) {
  const { t } = useTranslation();
  const DirectionIcon = item.direction === 'upload' ? Upload : Download;
  const running = item.status === 'transferring';
  const completed = item.status === 'completed';
  const status = item.status === 'transferring'
    ? t(item.direction === 'upload' ? 'transferQueue.uploading' : 'transferQueue.downloading')
    : t(`fileBrowser.transfer.${item.status}`);
  const phase = running && item.directoryProgress
    ? t(`directoryTransferDialog.phase.${item.directoryProgress.phase}`)
    : undefined;
  const progress = completed ? 100 : item.totalBytes && (!item.directoryProgress || item.directoryProgress.phase === 'transferring')
    ? item.progress : undefined;
  const detail = [
    t(`transferQueue.${item.direction}`),
    phase,
    item.directoryProgress && t(`directoryTransferDialog.method.${item.directoryProgress.method}`),
    running && t('transferQueue.eta', { time: formatEta(item) }),
  ].filter(Boolean).join(' · ');

  return <li className="file-transfer-row" data-status={item.status}>
    <div className="file-transfer-status" title={detail}>
      {running ? <DirectionIcon className="size-3.5" /> : statusIcon(item.status)}
      <span>{phase ?? status}</span>
    </div>
    <bdi className="file-transfer-owner truncate" title={owner}>{owner}</bdi>
    <div className="file-transfer-route" dir="ltr">
      <span title={item.sourcePath}><bdi dir="ltr">{item.sourcePath}</bdi></span>
      <span aria-hidden="true">→</span>
      <span title={item.destinationPath}><bdi dir="ltr">{item.destinationPath}</bdi></span>
    </div>
    <div className="file-transfer-state" title={item.status === 'failed' ? item.error : detail}>
      {(running || completed) && <>
        <progress className="file-transfer-progress" max={100} value={progress}
          aria-label={t('transferQueue.fileProgress', { name: item.fileName })} />
        <span>{progress === undefined ? '—' : `${progress}%`}</span>
      </>}
      {item.status === 'failed' && item.error && <TransferError error={item.error} />}
    </div>
    <span className="file-transfer-speed" dir="ltr">
      {running ? formatSpeed(item.speed) : completed ? formatSize(item.totalBytes || item.bytesTransferred) : '—'}
    </span>
    <div className="file-transfer-actions">
      <TransferActions item={item} dispatch={dispatch} retryDisabled={retryDisabled} />
      {completed && <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground"
        aria-label={t('transferQueue.removeFile', { name: item.fileName })}
        onClick={() => dispatch({ type: 'CLEAR_SUCCEEDED', id: item.id })}>{t('common.remove')}</Button>}
    </div>
  </li>;
});

// Subscribe here so progress updates do not re-render both directory listings.
export function FileWorkspaceQueue({ connectionId, connectionName, isConnected }: FileWorkspaceQueueProps) {
  const { t } = useTranslation();
  const { transfers, dispatch } = useTransferQueue();
  const id = useId();
  // Show the first arriving job automatically, then respect an explicit choice.
  const [open, setOpen] = useState<boolean>();
  const expanded = open ?? transfers.length > 0;
  const [currentOnly, setCurrentOnly] = useState(false);
  const savedNames = useMemo(() => expanded
    ? new Map(ConnectionStorageManager.getConnections().map(connection => [connection.id, connection.name]))
    : new Map<string, string>(), [expanded]);
  // Show work in progress and actionable failures before older history,
  // preserving insertion order within each group and in the shared queue.
  const groups: Record<TransferItem['status'], TransferItem[]> = {
    transferring: [], failed: [], queued: [], cancelled: [], completed: [],
  };
  for (const item of transfers) {
    if (!currentOnly || item.connectionId === connectionId) groups[item.status].push(item);
  }
  const visible = [...groups.transferring, ...groups.failed, ...groups.queued, ...groups.cancelled, ...groups.completed];
  const running = groups.transferring[0];
  const queued = groups.queued.length;
  const failed = groups.failed.length;
  const completed = groups.completed.length;
  const summary = [
    running && t('fileBrowser.transfer.inProgress'),
    running && running.speed > 0 && formatSpeed(running.speed),
    queued > 0 && t('transferQueue.queuedCount', { count: queued }),
    completed > 0 && t('transferQueue.done', { count: completed }),
    failed > 0 && t('transferQueue.failedCount', { count: failed }),
  ].filter(Boolean).join(' · ');

  return <section className="file-transfer-queue" aria-label={t('transferQueue.title')} data-expanded={expanded}>
    <div className="file-transfer-summary">
      <button type="button" className="file-transfer-toggle" aria-expanded={expanded} aria-controls={id} onClick={() => setOpen(!expanded)}>
        {expanded ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}{t('transferQueue.title')}
      </button>
      <div className="file-transfer-options" role="group" aria-label={t('transferQueue.show')}>
        <button type="button" aria-pressed={!currentOnly} onClick={() => setCurrentOnly(false)}>
          {t('transferQueue.all')} ({transfers.length})
        </button>
        <button type="button" aria-pressed={currentOnly} onClick={() => setCurrentOnly(true)}>
          {t('transferQueue.onlyCurrent')}
        </button>
      </div>
      {!expanded && <span className="file-transfer-counts" role="status">{summary || t('transferQueue.empty')}</span>}
      <button type="button" className="file-transfer-clear" disabled={!completed}
        onClick={() => dispatch({ type: 'CLEAR_SUCCEEDED', connectionId: currentOnly ? connectionId : undefined })}>
        {t('transferQueue.clearCompleted')}
      </button>
    </div>
    <div id={id} className="file-transfer-details" role="region" aria-label={t('transferQueue.transfers')} tabIndex={0} hidden={!expanded}>
      {expanded && (visible.length === 0
        ? <p className="p-4 text-center text-xs text-muted-foreground">{t('transferQueue.noTransfers')}</p>
        : <ul>{visible.map(item => {
          const savedId = item.connectionId.replace(/-dup-\d+$/, '');
          const owner = item.connectionName ?? (item.connectionId === connectionId ? connectionName : savedNames.get(savedId)) ?? item.connectionId;
          return <WorkspaceQueueRow key={item.id} item={item} owner={owner} dispatch={dispatch}
            retryDisabled={item.connectionId === connectionId && !isConnected} />;
        })}</ul>)}
    </div>
  </section>;
}
