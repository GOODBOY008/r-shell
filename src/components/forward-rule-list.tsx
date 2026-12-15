import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Copy, ExternalLink, Pencil, Play, Plus, Square, Trash2, X } from 'lucide-react';
import { notify } from '@/lib/notifications';
import {
  formatForwardEndpoint, getForwards, isLoopbackAddress, startForward, stopForward, useForwards,
  type ForwardRule, type ForwardRun,
} from '@/lib/port-forwarding';
import { cn } from '@/lib/utils';
import { ForwardRuleCopyDialog } from './forward-rule-copy-dialog';
import { ForwardRuleEditor } from './forward-rule-editor';
import { Button } from './ui/button';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from './ui/alert-dialog';

interface ForwardRuleListProps {
  rules: ForwardRule[];
  savedConnectionId?: string | null;
  onChange: (rules: ForwardRule[]) => boolean | void;
  /** Omit this in the connection editor. Only a live panel can start or stop forwards. */
  session?: {
    connectionId: string | null;
    connectionNames: Record<string, string>;
    onActivateSession?: (id: string) => void;
  };
}

interface Row {
  rule: ForwardRule;
  saved: boolean;
  run?: ForwardRun;
}

function RuleSummary({ rule, run, saved }: Row) {
  const { t } = useTranslation();
  const remote = rule.kind === 'remote';
  const state = run?.state ?? 'stopped';
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-2">
        <strong className="min-w-0 break-all text-sm font-medium">{rule.name}</strong>
        <span className="text-xs text-primary">{t(`portForwarding.kind.${rule.kind}`)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs">
        <span className="break-all">
          {t(remote ? 'portForwarding.remote' : 'portForwarding.local')}{' '}
          <span className="font-mono select-text">{formatForwardEndpoint(rule.bindAddress, run?.actualPort || rule.bindPort)}</span>
        </span>
        <ArrowRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        {rule.kind === 'dynamic'
          ? <span>SOCKS4/5</span>
          : <span className="break-all">
              {t(remote ? 'portForwarding.local' : 'portForwarding.remote')}{' '}
              <span className="font-mono select-text">{formatForwardEndpoint(rule.targetHost!, rule.targetPort!)}</span>
            </span>}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        <span className={cn(
          state === 'listening' && 'text-[var(--success)]',
          (state === 'failed' || state === 'releaseUnconfirmed') && 'text-destructive',
        )}>
          {t(`portForwarding.state.${state}`)}
        </span>
        {run?.state === 'listening' && <span>{t('portForwarding.streams', { count: run.activeStreams })}</span>}
        <span>{t(!saved ? 'portForwarding.temporary' : rule.startOnConnect ? 'portForwarding.startOnConnect' : 'portForwarding.saved')}</span>
      </div>
      {remote && run && <p className="text-xs text-muted-foreground">{t('portForwarding.remotePolicy')}</p>}
      {run?.lastError && (
        <p className="break-all text-xs text-destructive select-text">
          {t('portForwarding.lastError', { error: run.lastError })}
        </p>
      )}
    </>
  );
}

type Confirmation =
  | { kind: 'start'; rule: ForwardRule; saved: boolean }
  | { kind: 'stop'; run: ForwardRun }
  | { kind: 'delete'; rule: ForwardRule };

export function ForwardRuleList({ rules, onChange, savedConnectionId, session }: ForwardRuleListProps) {
  const { t } = useTranslation();
  const runs = useForwards();
  const [showAll, setShowAll] = useState(false);
  const [copying, setCopying] = useState(false);
  const [editor, setEditor] = useState<{ initial?: ForwardRule }>();
  const [confirm, setConfirm] = useState<Confirmation>();
  const sessionId = session?.connectionId;
  const all = !!session && (!sessionId || showAll);
  const canCopy = !session || (!!sessionId && !!savedConnectionId && !all);
  const matches = (run: ForwardRun, rule: ForwardRule) =>
    !!savedConnectionId && run.savedConnectionId === savedConnectionId && run.rule.ruleId === rule.ruleId;
  const rows: Row[] = all ? [] : rules.map(rule => {
    // Another window may have changed a definition while this instance was running.
    // Show the endpoints of the actual listener until it stops.
    const run = runs.find(item => matches(item, rule));
    return { rule: run?.rule ?? rule, saved: true, run };
  });
  for (const run of runs) {
    if (all ? run.state !== 'failed' : sessionId === run.ownerSessionId && !rules.some(rule => matches(run, rule))) {
      rows.push({ rule: run.rule, saved: !!run.savedConnectionId, run });
    }
  }

  function update(rule: ForwardRule, remove = false) {
    // A different tab may have started the rule while this dialog was open.
    if (getForwards().some(run => matches(run, rule))) {
      notify.error(t('portForwarding.stopFirst'));
      return;
    }
    const next = [...rules];
    const index = next.findIndex(item => item.ruleId === rule.ruleId);
    if (remove) {
      if (index < 0) return;
      next.splice(index, 1);
    } else if (index < 0) {
      next.push(rule);
    } else {
      next[index] = rule;
    }
    if (onChange(next) === false) {
      notify.error(t('portForwarding.saveFailed'));
      return;
    }
    setEditor(undefined);
    setShowAll(false);
  }

  async function start(rule: ForwardRule, saved: boolean) {
    if (!sessionId) return;
    const result = await startForward(sessionId, rule, saved ? savedConnectionId ?? undefined : undefined);
    if (!result.ok) notify.error(t('portForwarding.startFailed'), { description: result.error });
  }

  async function stop(run: ForwardRun) {
    const result = await stopForward(run.runId);
    if (!result.ok) notify.error(t('portForwarding.stopFailed'), { description: result.error });
  }

  function confirmation(request: Confirmation) {
    switch (request.kind) {
      case 'delete':
        return {
          title: t('portForwarding.deleteRule', { name: request.rule.name }),
          detail: t('portForwarding.deleteHint'),
          action: () => update(request.rule, true),
        };
      case 'stop':
        return {
          title: t('portForwarding.confirmStop', { name: request.run.rule.name }),
          detail: t('portForwarding.stopStreams', { count: request.run.activeStreams }),
          action: () => { void stop(request.run); },
        };
      case 'start':
        return {
          title: t('portForwarding.allowExternal'),
          detail: t('portForwarding.externalWarning', { address: request.rule.bindAddress }),
          action: () => { void start(request.rule, request.saved); },
        };
    }
  }

  const prompt = confirm && confirmation(confirm);
  return (
    <div className={cn('flex min-w-0 flex-col gap-2', session && 'h-full')}>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {session && (
          <div className="flex min-w-0 flex-wrap items-center rounded-md bg-muted p-0.5">
            {[false, true].map(value => (
              <Button
                key={String(value)} type="button" size="sm"
                variant={all === value ? 'outline' : 'ghost'}
                className="h-7 px-2 text-xs"
                aria-pressed={all === value}
                disabled={!value && !sessionId}
                onClick={() => setShowAll(value)}
              >
                {t(value ? 'portForwarding.all' : 'portForwarding.current')}
              </Button>
            ))}
          </div>
        )}
        {canCopy && (
          <Button type="button" variant="outline" size="sm" className="ms-auto h-7 text-xs"
            onClick={() => setCopying(true)}>
            <Copy className="size-3.5" aria-hidden />{t('portForwarding.copy.action')}
          </Button>
        )}
        <Button
          type="button" size="sm" className={cn('h-7 text-xs', !canCopy && 'ms-auto')}
          disabled={!!session && !sessionId}
          title={session && !sessionId ? t('portForwarding.noConnection') : undefined}
          onClick={() => setEditor({})}
        >
          <Plus className="size-3.5" aria-hidden />{t('portForwarding.newRule')}
        </Button>
      </div>
      <div className={cn('space-y-2', session && 'min-h-0 flex-1 overflow-auto')}>
        {rows.length === 0 && (
          <p className="py-5 text-center text-sm text-muted-foreground">
            {t(session && !sessionId ? 'portForwarding.noConnection' : all ? 'portForwarding.noneRunning' : 'portForwarding.noRules')}
          </p>
        )}
        {rows.map(({ rule, run, saved }) => {
          const other = run && run.ownerSessionId !== sessionId;
          const owner = run && (session?.connectionNames[run.ownerSessionId] ?? run.ownerSessionId);
          const failed = run?.state === 'failed';
          const uncertain = run?.state === 'releaseUnconfirmed';
          return (
            <div key={run?.runId ?? rule.ruleId} className="space-y-1.5 rounded-md border bg-card p-2.5">
              <RuleSummary rule={rule} run={run} saved={saved} />
              <div className="flex flex-wrap items-center justify-end gap-1">
                {session && run && (all || other) && (
                  <Button
                    type="button" variant="link" size="sm"
                    className="mr-auto h-7 min-w-0 max-w-full px-0 text-xs" title={owner}
                    disabled={!other || !session.onActivateSession}
                    onClick={() => session.onActivateSession?.(run.ownerSessionId)}
                  >
                    <span className="truncate">{owner}</span>
                    {other && <ExternalLink aria-hidden className="size-3" />}
                  </Button>
                )}
                {!run && (
                  <>
                    <Button type="button" size="icon" variant="ghost" className="size-7"
                      aria-label={t('common.edit')} title={t('common.edit')} onClick={() => setEditor({ initial: rule })}>
                      <Pencil className="size-3.5" aria-hidden />
                    </Button>
                    <Button type="button" size="icon" variant="ghost" className="size-7"
                      aria-label={t('common.delete')} title={t('common.delete')}
                      onClick={() => setConfirm({ kind: 'delete', rule })}>
                      <Trash2 className="size-3.5" aria-hidden />
                    </Button>
                  </>
                )}
                {!session && run && <span className="text-xs text-muted-foreground">{t('portForwarding.stopFirst')}</span>}
                {sessionId && !other && (!run || failed) && (
                  <Button type="button" size="sm" variant="outline" className="h-7 text-xs"
                    onClick={() => isLoopbackAddress(rule.bindAddress)
                      ? void start(rule, saved) : setConfirm({ kind: 'start', rule, saved })}>
                    <Play className="size-3" aria-hidden />{t(failed ? 'portForwarding.retry' : 'portForwarding.start')}
                  </Button>
                )}
                {session && run && (!other || all) && (
                  <Button type="button" size="sm" variant="outline" className="h-7 text-xs"
                    disabled={run.state === 'stopping' || run.state === 'starting'}
                    onClick={() => run.activeStreams > 0
                      ? setConfirm({ kind: 'stop', run }) : void stop(run)}>
                    {failed ? <X className="size-3" aria-hidden /> : <Square className="size-3" aria-hidden />}
                    {t(failed ? 'portForwarding.dismiss' : uncertain ? 'portForwarding.retryStop' : 'portForwarding.stop')}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {copying && (
        <ForwardRuleCopyDialog
          destinationId={savedConnectionId}
          rules={rules}
          onClose={() => setCopying(false)}
          onCopy={copies => {
            if (onChange([...rules, ...copies]) === false) {
              notify.error(t('portForwarding.saveFailed'));
              return;
            }
            setCopying(false);
          }}
        />
      )}
      {editor && (
        <ForwardRuleEditor
          initial={editor.initial}
          mode={!session || editor.initial ? 'saved' : savedConnectionId ? 'choose' : 'temporary'}
          onClose={() => setEditor(undefined)}
          onSubmit={(rule, save) => {
            if (save) return update(rule);
            setEditor(undefined);
            setShowAll(false);
            void start(rule, false);
          }}
        />
      )}
      {prompt && (
        <AlertDialog open onOpenChange={open => { if (!open) setConfirm(undefined); }}>
          <AlertDialogContent className="inset-0! m-auto! translate-x-0! translate-y-0! h-fit">
            <AlertDialogHeader>
              <AlertDialogTitle className="break-all">{prompt.title}</AlertDialogTitle>
              <AlertDialogDescription>{prompt.detail}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction onClick={prompt.action}>{t('common.confirm')}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
