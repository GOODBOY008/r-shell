import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Play, Square } from 'lucide-react';
import { type CommandMonitor, validCommandMonitor } from '@/lib/monitor-config';
import { MonitorParseError, monitorPath, parseMonitorOutput, suggestMonitorFields, type MonitorData } from '@/lib/monitor-data';
import { useMonitorCommand } from '@/lib/use-monitor-command';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Textarea } from './ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from './ui/dialog';
import { MonitorError, MonitorValue } from './monitor-value';
import { MonitorDisplayFields } from './monitor-display-fields';

export function MonitorEditDialog({ initial, connectionId, connectionName, active, scopeLabel, creating, onSave, onClose }: {
  initial: CommandMonitor; connectionId?: string; connectionName?: string; active: boolean; scopeLabel: string; creating?: boolean;
  onSave: (module: CommandMonitor) => void; onClose: () => void;
}) {
  const { t } = useTranslation();
  const prefix = useId();
  const [draft, setDraft] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const [fieldError, setFieldError] = useState(false);
  const [trial, setTrial] = useState<{ module: CommandMonitor; nonce: string }>();
  const [trialActive, setTrialActive] = useState(false);
  const reading = useMonitorCommand(trial?.module ?? initial, connectionId, active && trialActive, true, trial?.nonce);
  const update = (patch: Partial<CommandMonitor>) => { setDraft(value => ({ ...value, ...patch })); setInvalid(false); setFieldError(false); };
  let preview: MonitorData | undefined;
  let previewError: unknown;
  if (reading.result?.status === 'success') {
    try { preview = parseMonitorOutput(draft, reading.result.stdout); } catch (error) { previewError = error; }
  }
  const applyOutputFields = () => {
    if (!reading.result) return;
    try {
      const fields = suggestMonitorFields(draft, reading.result.stdout);
      if (fields.length) update({ fields });
      else setFieldError(true);
    } catch { setFieldError(true); }
  };
  const canMap = reading.result?.status === 'success' && draft.display !== 'text';
  const pathsValid = () => {
    const fields = draft.display === 'text' ? [] : draft.display === 'number' ? draft.fields.slice(0, 1) : draft.fields;
    const paths = [...(draft.display === 'table' && draft.tableFormat !== 'jsonl' ? [draft.arrayPath] : []), ...fields.map(field => field.path)];
    try { for (const path of paths) {
      try { monitorPath({}, path); } catch (error) { if (error instanceof MonitorParseError && error.code === 'invalidPath') throw error; }
    } return true; } catch { return false; }
  };
  const field = (key: keyof CommandMonitor, label: string, element: React.ReactNode) => <div className="space-y-1.5"><Label htmlFor={`${prefix}-${key}`}>{label}</Label>{element}</div>;
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="!inset-0 !m-auto !translate-x-0 !translate-y-0 !h-[85vh] max-h-[calc(100vh-2rem)] module-dialog sm:max-w-5xl flex flex-col min-h-0">
      <DialogHeader>
        <DialogTitle>{t(creating ? 'monitor.addModule' : 'monitor.editModule')}</DialogTitle>
        <DialogDescription>{scopeLabel}</DialogDescription>
        {connectionName && <span className="module-trial-host truncate text-xs" title={connectionName}>
          {t('monitor.tryRun')} · <bdi>{connectionName}</bdi>
        </span>}
      </DialogHeader>
      <form className="flex flex-col flex-1 min-h-0" onSubmit={event => { event.preventDefault(); if (!validCommandMonitor(draft) || !pathsValid()) { setInvalid(true); return; } onSave({ ...draft, name: draft.name.trim() }); }}>
        <div className="module-body flex-1 min-h-0 overflow-y-auto pb-4">
          <div className="min-w-0 space-y-3">
          {field('name', t('monitor.name'), <Input id={`${prefix}-name`} value={draft.name} onChange={event => update({ name: event.target.value })} required />)}
          {field('command', t('monitor.command'), <Textarea id={`${prefix}-command`} className="font-mono min-h-24" value={draft.command} onChange={event => update({ command: event.target.value })} required spellCheck={false} />)}
          <p className="text-xs text-muted-foreground">{t('monitor.commandHelp')}</p>
          <div className="grid grid-cols-2 gap-3">
            {field('intervalSeconds', t('monitor.interval'), <Input id={`${prefix}-intervalSeconds`} type="number" min={5} max={86400} step={1} value={draft.intervalSeconds} onChange={event => update({ intervalSeconds: Number(event.target.value) })} required />)}
            {field('timeoutSeconds', t('monitor.timeout'), <Input id={`${prefix}-timeoutSeconds`} type="number" min={1} max={60} step={1} value={draft.timeoutSeconds} onChange={event => update({ timeoutSeconds: Number(event.target.value) })} required />)}
          </div>
          <MonitorDisplayFields value={draft} onChange={update} />
          </div>
          <div className="module-trial min-w-0 self-start rounded border bg-canvas p-3 space-y-3">
            <div className="flex flex-wrap items-center gap-2"><Button type="button" variant="outline" size="sm" disabled={!connectionId || !active || !draft.command.trim() || draft.timeoutSeconds < 1 || draft.timeoutSeconds > 60 || reading.running} onClick={() => { setTrial({ module: { ...draft, display: 'text' }, nonce: crypto.randomUUID() }); setTrialActive(true); }}><Play className="size-3" />{t('monitor.tryRun')}</Button>
              {reading.running && <Button type="button" variant="ghost" size="sm" onClick={() => setTrialActive(false)}><Square className="size-3" />{t('common.cancel')}</Button>}
              <span className="text-xs text-muted-foreground" data-trial={reading.result?.status}>{reading.running ? t('monitor.refreshing') : reading.result ? t('monitor.duration', { ms: reading.result.durationMs, code: reading.result.exitCode ?? '—' }) : null}</span>
              {canMap && <Button type="button" variant="outline" className="ms-auto" size="sm"
                onClick={applyOutputFields}>{t('monitor.useOutputFields')}</Button>}
            </div>
            {trial && trial.module.command !== draft.command && <p className="text-xs text-muted-foreground">{t('monitor.outdatedTrial')}</p>}
            {!!reading.error && <MonitorError error={reading.error} result={reading.result} />}
            {reading.result && <>
              {canMap && <p className="text-xs text-muted-foreground">{t('monitor.outputFieldsHelp')}</p>}
              {fieldError && <p role="status" className="text-xs text-destructive">{t('monitor.noOutputFields')}</p>}
              {!!previewError && <MonitorError error={previewError} />}
              {preview?.kind === 'table' && <p className="text-xs font-medium">
                {t('monitor.displays.table')} · {preview.total} × {draft.fields.length}
              </p>}
              <MonitorValue module={draft} data={preview} samples={preview?.kind === 'numbers' ? [{ timestamp: reading.updatedAt ?? 0, values: preview.values, breakBefore: false }] : []} />
              <details open={draft.display !== 'text'}><summary className="text-xs cursor-pointer">{t('monitor.rawOutput')}</summary><pre className="text-xs font-mono max-h-36 overflow-auto whitespace-pre-wrap mt-2">{reading.result.stdout}</pre></details>
              <details><summary className="text-xs cursor-pointer">{t('monitor.stderr')}</summary><pre className="text-xs font-mono max-h-24 overflow-auto whitespace-pre-wrap mt-2">{reading.result.stderr || t('monitor.emptyOutput')}</pre></details>
            </>}
          </div>
          {invalid && <p role="alert" className="text-sm text-destructive">{t('monitor.invalidConfig')}</p>}
        </div>
        <DialogFooter className="pt-3 border-t"><span className="me-auto text-xs text-muted-foreground">{t('monitor.previewHelp')}</span><Button type="button" variant="outline" onClick={onClose}>{t('common.cancel')}</Button><Button type="submit">{t('common.save')}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
