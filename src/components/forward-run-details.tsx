import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { getForwardDetails, refreshForwards, type ForwardDetails, type ForwardRun } from '@/lib/port-forwarding';
import { Button } from './ui/button';

function uptime(seconds: number) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

function traffic(bytes: number, language: string) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
  const power = Math.min(Math.floor(Math.log2(Math.max(1, bytes)) / 10), units.length - 1);
  const value = (bytes / 1024 ** power).toLocaleString(language, { maximumFractionDigits: 1 });
  return <bdi title={`${bytes.toLocaleString(language)} B`}>{value} {units[power]}</bdi>;
}

function RunStats({ runId, state, lastError }: ForwardRun) {
  const { t, i18n } = useTranslation();
  const container = useRef<HTMLDivElement>(null);
  const [details, setDetails] = useState<ForwardDetails | null>();

  useEffect(() => {
    // The sidebar keeps inactive panes mounted. Only poll expanded, visible
    // rows, and wait for each response before scheduling another request.
    let visible = typeof IntersectionObserver === 'undefined';
    let disposed = false;
    let pending = false;
    let timer: number | undefined;

    async function read() {
      if (disposed || pending || !visible || document.hidden) return;
      pending = true;
      try {
        const next = await getForwardDetails(runId);
        if (disposed) return;
        setDetails(next);
        if (!next) {
          // The listener may have been removed between list and detail reads.
          void refreshForwards();
          return;
        }
      } catch {
        if (disposed) return;
        setDetails(null);
      } finally {
        pending = false;
      }
      // Retrying cancellation can fail again before the list observes the
      // brief stopping state. Only a failed startup has immutable details.
      if (visible && !document.hidden && state !== 'failed') {
        timer = window.setTimeout(() => void read(), 1000);
      }
    }

    function sync() {
      window.clearTimeout(timer);
      void read();
    }

    const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      sync();
    });
    if (container.current) observer?.observe(container.current);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      disposed = true;
      observer?.disconnect();
      document.removeEventListener('visibilitychange', sync);
      window.clearTimeout(timer);
    };
  }, [runId, state]);

  return (
    <div ref={container} className="mt-1 rounded-md bg-muted/50 p-2 text-xs">
      {lastError && !details?.recentErrors.length && <LastError message={lastError} />}
      {details ? (
        <>
          <dl className="space-y-1 tabular-nums">
            <div className="flex flex-wrap justify-between gap-x-2">
              <dt className="text-muted-foreground">{t('portForwarding.toDestination')}</dt>
              <dd className="select-text">{traffic(details.bytesSent, i18n.language)}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2">
              <dt className="text-muted-foreground">{t('portForwarding.toClient')}</dt>
              <dd className="select-text">{traffic(details.bytesReceived, i18n.language)}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2">
              <dt className="text-muted-foreground">{t('portForwarding.uptime')}</dt>
              <dd className="select-text" dir="ltr">{uptime(details.uptimeSeconds)}</dd>
            </div>
          </dl>
          {details.recentErrors.length > 0 && (
            <div className="mt-2 border-t pt-1.5">
              <p className="font-medium">{t('portForwarding.recentErrors')}</p>
              <ol className="mt-1 space-y-1.5 select-text">
                {details.recentErrors.map(({ timestampMs, message }, index) => (
                  <li key={index}>
                    <time className="text-muted-foreground" dateTime={new Date(timestampMs).toISOString()}>
                      {new Date(timestampMs).toLocaleString(i18n.language)}
                    </time>
                    <p className="break-all text-destructive" dir="auto">{message}</p>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      ) : <span className="text-muted-foreground">{t(details === null ? 'portForwarding.detailsUnavailable' : 'common.loading')}</span>}
    </div>
  );
}

function LastError({ message }: { message: string }) {
  const { t } = useTranslation();
  return (
    <p className="break-all text-xs text-destructive select-text">
      {t('portForwarding.lastError', { error: message })}
    </p>
  );
}

export function ForwardRunDetails({ run }: { run: ForwardRun }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const Icon = expanded ? ChevronDown : ChevronRight;
  return (
    <div>
      {!expanded && run.lastError && <LastError message={run.lastError} />}
      <Button type="button" size="sm" variant="ghost" className="-ml-1.5 h-6 max-w-full gap-1 px-1.5 text-xs"
        aria-controls={id} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon className="size-3.5" aria-hidden />{t('portForwarding.runDetails')}
      </Button>
      <div id={id} hidden={!expanded}>
        {expanded && <RunStats {...run} />}
      </div>
    </div>
  );
}
