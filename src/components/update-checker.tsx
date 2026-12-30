import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { relaunch } from '@tauri-apps/plugin-process';
// relaunch() calls the process plugin's restart command (process:allow-restart capability)
import { toast } from 'sonner';
import { notify } from '@/lib/notifications';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';
import { Progress } from './ui/progress';
import { Button } from './ui/button';
import { APP_SETTINGS_CHANGED_EVENT, APP_SETTINGS_STORAGE_KEY } from '@/lib/keyboard-shortcuts';
import { normalizeUpdateProxy } from '@/lib/update-proxy';
import {
  type UpdateMeta,
  type UpdateChannel,
  getUpdateChannel,
  isCurrentChannelEligible,
  type UpdateContext,
} from '@/lib/update-channel';

/** Update availability surfaced outside the dialog (MenuBar pill, auto toast). */
export interface UpdateAnnouncement {
  version: string;
  /** true once the update is downloaded+installed and a relaunch is pending. */
  ready: boolean;
}

interface UpdateCheckerProps {
  checkSignal?: number;
  /** Increment to open the update dialog from outside (MenuBar pill click). */
  openDialogSignal?: number;
  /** Notified whenever the outside-facing update availability changes. */
  onAnnouncement?: (announcement: UpdateAnnouncement | null) => void;
}

type Job =
  | { kind: 'checking'; manual: boolean }
  | { kind: 'downloading'; selectionId: string }
  | { kind: 'restarting' };

// Auto-check scheduling, following the VS Code pattern: a delayed first
// check after launch plus periodic re-checks for long-lived sessions
// (SSH clients often stay open for days — a launch-only check would miss
// every release published after startup).
export const FIRST_CHECK_DELAY_MS = 30_000;
export const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
// Non-blocking auto-discovery toast; disappears on its own, never blocks.
const AUTO_TOAST_DURATION_MS = 30_000;

interface UpdaterProgressPayload {
  selectionId: string | null;
  downloaded: number;
  total: number | null;
  fallbackSource?: 'GitHub' | 'Cloudflare';
}

interface Preferences {
  channel: UpdateChannel;
  proxy: string | null;
}

function readSettings() {
  try {
    const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isAutoCheckEnabled() {
  const settings = readSettings();
  return !('checkUpdates' in settings) || settings.checkUpdates !== false;
}

function preferences(): Preferences {
  const settings = readSettings();
  return {
    channel: getUpdateChannel(),
    proxy: normalizeUpdateProxy('updateProxy' in settings ? settings.updateProxy : undefined) ?? null,
  };
}

function stillSelected(previous: Preferences | null) {
  try {
    const next = preferences();
    return previous?.channel === next.channel && previous.proxy === next.proxy;
  } catch {
    return false;
  }
}

function errorText(error: unknown, fallback: string) {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : fallback;
  // The backend retires this selection even when installer details are redacted.
  if (message.startsWith('INSTALL_FAILED:')) return 'INSTALL_FAILED';
  // Errors can reach notification history. Never echo proxy credentials.
  return /https?:\/\/[^\s/]*@/i.test(message) ? fallback : message;
}

export function UpdateChecker({ checkSignal, openDialogSignal, onAnnouncement }: UpdateCheckerProps) {
  const { t } = useTranslation();
  const [activity, setActivity] = useState<Job['kind'] | null>(null);
  const [update, setUpdate] = useState<UpdateMeta | null>(null);
  const [progress, setProgress] = useState(0);
  const [fallbackSource, setFallbackSource] = useState<UpdaterProgressPayload['fallbackSource']>();
  const [error, setError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const lastSignalRef = useRef(checkSignal);
  const lastOpenSignalRef = useRef(openDialogSignal);
  const currentVersionRef = useRef<string | null>(null);
  const autoToastShownRef = useRef(false);
  const context = useRef<Promise<UpdateContext> | null>(null);
  const checkedSettings = useRef<Preferences | null>(null);
  const checkedChannel = useRef<UpdateChannel>('stable');
  // A job is also its generation. Invalidate the object before another check
  // or cleanup so that an old response cannot dismiss or replace a newer one.
  const job = useRef<Job | null>(null);
  const selection = useRef<UpdateMeta | null>(null);
  const busy = activity !== null;
  const announcement = useMemo(() => update && ({
    version: update.version, ready: update.ready,
  }), [update]);

  useEffect(() => {
    onAnnouncement?.(announcement);
  }, [announcement, onAnnouncement]);

  const select = useCallback((next: UpdateMeta | null) => {
    selection.current = next;
    setUpdate(next);
    setError(null);
    if (!next) setDialogOpen(false);
    if (!next || next.ready) toast.dismiss('update-available');
  }, []);

  const invalidate = useCallback(() => {
    const active = job.current;
    if (selection.current?.ready || (active && active.kind !== 'checking')) return;
    if (!checkedSettings.current || stillSelected(checkedSettings.current)) return;
    if (active) toast.dismiss('update-check');
    job.current = null;
    checkedSettings.current = null;
    setActivity(null);
    autoToastShownRef.current = false;
    select(null);
  }, [select]);

  const loadContext = useCallback(() => {
    context.current ??= invoke<UpdateContext>('get_update_context').catch((err: unknown) => {
      context.current = null;
      throw err;
    });
    return context.current;
  }, []);

  const checkForUpdates = useEffectEvent(async (manual: boolean) => {
    invalidate();
    // A manual check can join a running timer check. Show its result
    // without starting a second request or changing the selected release.
    if (job.current) {
      if (manual && job.current.kind === 'checking' && !job.current.manual) {
        job.current.manual = true;
        toast.loading(t('updateChecker.checking'), { id: 'update-check' });
      }
      return;
    }
    if (!manual && (dialogOpen || !isAutoCheckEnabled())) return;
    if (selection.current?.ready) {
      if (manual) setDialogOpen(true);
      return;
    }

    const task: Job = { kind: 'checking', manual };
    job.current = task;
    setActivity(task.kind);
    setFallbackSource(undefined);
    setError(null);
    if (task.manual) toast.loading(t('updateChecker.checking'), { id: 'update-check' });

    try {
      const settings = preferences();
      checkedSettings.current = settings;
      const env = await loadContext();
      if (job.current !== task) return;
      if (env.readyUpdate) {
        select(env.readyUpdate);
        if (task.manual) setDialogOpen(true);
        return;
      }
      if (!task.manual && (env.autoCheckDisabled || !isAutoCheckEnabled())) return;
      const channel = settings.channel === 'current' && isCurrentChannelEligible(env)
        ? 'current' : 'stable';
      checkedChannel.current = channel;
      const result = await invoke<UpdateMeta | null>('updater_check', { channel, proxy: settings.proxy });
      if (job.current !== task) return;
      if (!stillSelected(settings)) {
        invalidate();
        return;
      }
      if (!task.manual && !isAutoCheckEnabled() && !result?.ready) {
        select(null);
        return;
      }
      select(result);
      if (!result) {
        if (task.manual) {
          notify.success(currentVersionRef.current
            ? t('updateChecker.upToDateDesc', { version: currentVersionRef.current })
            : t('updateChecker.upToDate'));
        }
      } else if (task.manual) {
        setDialogOpen(true);
      } else if (!result.ready && !autoToastShownRef.current && isAutoCheckEnabled()) {
        autoToastShownRef.current = true;
        notify.info(t('updateChecker.autoToastTitle', { version: result.version }), {
          description: t('updateChecker.autoToastDesc'),
          duration: AUTO_TOAST_DURATION_MS,
          id: 'update-available',
          closeButton: true,
          action: {
            label: t('updateChecker.reviewUpdate'),
            onClick: () => {
              if (selection.current?.selectionId === result.selectionId) setDialogOpen(true);
            },
          },
        });
      }
    } catch (caught) {
      if (job.current !== task) return;
      if (!task.manual) {
        console.warn('[update-checker] automatic update check failed');
        return;
      }
      const raw = errorText(caught, t('updateChecker.checkFailedFallback'));
      const lower = raw.toLowerCase();
      const description = raw === 'Invalid update proxy URL'
        ? t('settings.advanced.updateProxyInvalid')
        : raw === 'CURRENT_UNAVAILABLE'
          ? t('settings.updates.channel.currentUnavailable')
          : lower.includes('404') || lower.includes('not found')
            ? t('updateChecker.errorNotConfigured')
            : /network|dns|timeout|connection refused|failed to connect/.test(lower)
              ? t('updateChecker.errorNetwork')
              : /signature|verify|verification|invalid/.test(lower)
                ? t('updateChecker.errorVerification')
                : raw;
      if (raw === 'CURRENT_UNAVAILABLE') context.current = null;
      notify.error(t('updateChecker.checkFailed'), { description });
    } finally {
      if (job.current === task) {
        if (task.manual) toast.dismiss('update-check');
        job.current = null;
        setActivity(null);
      }
    }
  });

  async function handleDownload() {
    if (!update || update.ready || job.current || update !== selection.current) return;
    if (!stillSelected(checkedSettings.current)) {
      invalidate();
      notify.error(t('updateChecker.stale'));
      return;
    }
    const task = { kind: 'downloading', selectionId: update.selectionId } as const;
    job.current = task;
    setActivity(task.kind);
    setFallbackSource(undefined);
    setProgress(0);
    setError(null);
    try {
      await invoke('updater_download_and_install', {
        selectionId: update.selectionId, channel: checkedChannel.current, version: update.version,
      });
      if (job.current === task) select({ ...update, ready: true });
    } catch (caught) {
      if (job.current !== task) return;
      const raw = errorText(caught, t('updateChecker.downloadFailedFallback'));
      const stop = raw === 'APP_CHANGED' ? t('updateChecker.appChanged')
        : raw === 'APP_UNVERIFIED' ? t('updateChecker.appUnverified')
        : raw === 'STALE_UPDATE' ? t('updateChecker.stale')
        : raw === 'INSTALL_FAILED' ? t('updateChecker.installFailedDesc') : null;
      if (stop) {
        select(null);
        notify.error(t('updateChecker.installFailed'), { description: stop });
      } else {
        const message = /signature|verify|verification/i.test(raw)
          ? t('updateChecker.errorVerification') : raw;
        setError(message);
        notify.error(t('updateChecker.downloadFailed'), { description: message });
      }
    } finally {
      if (job.current === task) {
        job.current = null;
        setActivity(null);
        invalidate();
      }
    }
  }

  async function handleRestart() {
    if (job.current || !selection.current?.ready) return;
    const task = { kind: 'restarting' } as const;
    job.current = task;
    setActivity(task.kind);
    try {
      await relaunch();
    } catch {
      if (job.current !== task) return;
      job.current = null;
      setActivity(null);
      notify.error(t('updateChecker.restartFailed'));
    }
  }

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen<UpdaterProgressPayload>('updater://progress', ({ payload }) => {
      const task = job.current;
      if (disposed || !task || task.kind === 'restarting') return;
      if (task.kind === 'downloading' && payload.selectionId !== task.selectionId) return;
      if (task.kind === 'checking' && payload.selectionId != null) return;
      const { downloaded, total, fallbackSource: source } = payload;
      if (source) {
        setFallbackSource(source);
        setProgress(0);
      }
      if (total && total > 0) setProgress(Math.max(0, Math.min(100, Math.round(downloaded / total * 100))));
    }).then(fn => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let first: ReturnType<typeof setTimeout> | undefined;
    let periodic: ReturnType<typeof setInterval> | undefined;
    window.addEventListener(APP_SETTINGS_CHANGED_EVENT, invalidate);
    window.addEventListener('storage', invalidate);
    void getVersion().then(v => { currentVersionRef.current = v; }).catch(() => {});
    void loadContext().then(env => {
      if (cancelled) return;
      if (env.readyUpdate) {
        select(env.readyUpdate);
        return;
      }
      if (env.autoCheckDisabled) return;
      first = setTimeout(() => void checkForUpdates(false), FIRST_CHECK_DELAY_MS);
      periodic = setInterval(() => void checkForUpdates(false), AUTO_CHECK_INTERVAL_MS);
    }).catch(() => { /* Manual checks will retry loading the context. */ });
    return () => {
      cancelled = true;
      if (job.current?.kind === 'checking') toast.dismiss('update-check');
      job.current = null;
      selection.current = null;
      clearTimeout(first);
      clearInterval(periodic);
      window.removeEventListener(APP_SETTINGS_CHANGED_EVENT, invalidate);
      window.removeEventListener('storage', invalidate);
    };
  }, [invalidate, loadContext, select]);

  useEffect(() => {
    if (typeof checkSignal === 'number' && lastSignalRef.current !== checkSignal) {
      lastSignalRef.current = checkSignal;
      void checkForUpdates(true);
    }
  }, [checkSignal]);

  useEffect(() => {
    if (typeof openDialogSignal === 'number' && lastOpenSignalRef.current !== openDialogSignal) {
      lastOpenSignalRef.current = openDialogSignal;
      if (selection.current) setDialogOpen(true);
    }
  }, [openDialogSignal]);

  if (!update) return null;
  return (
    <AlertDialog open={dialogOpen} onOpenChange={open => { if (!busy) setDialogOpen(open); }}>
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {update.ready ? t('updateChecker.installed') : t('updateChecker.updateAvailable')}
          </AlertDialogTitle>
          <AlertDialogDescription className="break-words">
            {update.ready
              ? t('updateChecker.restartToFinish')
              : t('updateChecker.updateAvailableDesc', { version: update.version, currentVersion: update.currentVersion })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3 min-w-0">
          <p className="max-h-[45dvh] overflow-y-auto break-words rounded-md border border-border bg-muted/30 p-3 text-sm text-muted-foreground whitespace-pre-line">{update.body || t('updateChecker.newVersionBody')}</p>
          {fallbackSource && !update.ready && !busy && (
            <p role="status" className="text-sm text-muted-foreground">{t('updateChecker.usingSource', { source: fallbackSource })}</p>
          )}
          {activity === 'downloading' && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>{fallbackSource ? t('updateChecker.tryingSource', { source: fallbackSource }) : t('updateChecker.downloading')}</span>
                <span>{progress}%</span>
              </div>
              <Progress value={progress} />
            </div>
          )}
          {error && <p className="break-words text-sm text-destructive">{error}</p>}
        </div>
        <AlertDialogFooter className="flex-wrap">
          <Button variant="outline" onClick={() => setDialogOpen(false)} disabled={busy}>
            {t('updateChecker.later')}
          </Button>
          {update.ready ? (
            <Button onClick={handleRestart} disabled={busy}>
              {activity === 'restarting' ? t('updateChecker.restarting') : t('updateChecker.restartNow')}
            </Button>
          ) : (
            <Button onClick={handleDownload} disabled={busy} className="h-auto whitespace-normal">
              {activity === 'downloading' ? t('updateChecker.downloadingButton') : t('updateChecker.downloadUpdate')}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
