import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { RadioTower } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { notify } from '@/lib/notifications';
import { isInteractiveTerminalTab, type GridNode, type TerminalGroup } from '@/lib/terminal-group-types';
import { collectLeafIds } from '@/lib/terminal-group-reducer';
import { getTerminalTabLabel } from '@/lib/terminal-group-utils';
import { getBroadcastTargets, sendBroadcast, sharedTmuxSessions, subscribeBroadcastTargets, type BroadcastTarget } from '@/lib/terminal-broadcast';

interface Props {
  groups: Record<string, TerminalGroup>;
  gridLayout: GridNode;
  onClose: () => void;
}

// Keep a line break visible in review even if it ends the draft. Other
// control characters and bidi overrides could disguise terminal actions.
const unsafeInput = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

export function TerminalBroadcastDialog({ groups, gridLayout, onClose }: Props) {
  const { t } = useTranslation();
  const live = useSyncExternalStore(subscribeBroadcastTargets, getBroadcastTargets);
  const [selected, setSelected] = useState<BroadcastTarget[]>([]);
  const [text, setText] = useState('');
  const [execute, setExecute] = useState(false);
  const [review, setReview] = useState(false);
  const [changed, setChanged] = useState(false);

  // A left/up split inserts a newer group before the old one on screen.
  const available = collectLeafIds(gridLayout).map(id => groups[id]).filter(Boolean).flatMap((group, index) =>
    group.tabs.flatMap((tab, position) => {
      const target = live.get(tab.id);
      if (!isInteractiveTerminalTab(tab) || tab.connectionStatus !== 'connected' || !target?.ready()) return [];
      const local = tab.tabType === 'local-terminal';
      const name = getTerminalTabLabel(tab, group.tabs, t);
      const location = t('terminalBroadcast.location', { group: index + 1, tab: position + 1 });
      const endpoint = local ? t('localShell.title') : target.endpoint ??
        [tab.protocol || 'SSH', [tab.username, tab.host].filter(Boolean).join('@')].join(' ');
      return [{ target, name, location, endpoint }];
    }),
  );
  const chosen = available.filter(({ target }) => selected.includes(target));
  const stale = chosen.length !== selected.length;
  const invalid = unsafeInput.test(text.replace(/\n/g, ''));
  const shared = sharedTmuxSessions(selected);
  const canReview = !shared.size && !invalid && !!text.trim() && selected.length > 0 && !stale;

  function resetTargets() {
    setReview(false);
    setSelected([]);
    setChanged(true);
  }

  function confirm() {
    if (!review || !canReview) return;
    const failed = sendBroadcast(selected, text, execute);
    if (!failed) {
      resetTargets();
      return;
    }
    if (failed.length) {
      const names = chosen.filter(({ target }) => failed.includes(target))
        .map(({ name, location }) => `${name} (${location})`);
      notify.error(t('terminalBroadcast.failed', { names: names.join(', ') }));
    } else {
      notify.success(t('terminalBroadcast.sent', { total: selected.length }));
    }
    onClose();
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="inset-0! m-auto! flex h-fit max-w-xl translate-x-0! translate-y-0! flex-col overflow-hidden">
        <DialogHeader className="pe-8">
          <DialogTitle className="flex items-center gap-2">
            <RadioTower className="size-4 shrink-0" />
            {t(review ? 'terminalBroadcast.confirm' : 'terminalBroadcast.title')}
          </DialogTitle>
          <DialogDescription>{t(review ? 'terminalBroadcast.warning' : 'terminalBroadcast.hint')}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{t('terminalBroadcast.targets', { total: selected.length })}</span>
            {!review && !stale && available.length > 0 && (
              <Button variant="ghost" size="sm" onClick={() => {
                setChanged(false);
                setSelected(selected.length === available.length ? [] : available.map(row => row.target));
              }}>
                {t(selected.length === available.length ? 'terminalBroadcast.clear' : 'common.selectAll')}
              </Button>
            )}
          </div>
          {(stale || changed) && <p role="alert" className="text-destructive">{t('terminalBroadcast.changed')}</p>}
          {!stale && shared.size > 0 && (
            <p role="alert" className="text-destructive">{t('terminalBroadcast.sharedTmux')}</p>
          )}
          {!stale && (
            <div className="max-h-48 divide-y overflow-y-auto rounded-md border">
              {!available.length && <p className="p-3 text-muted-foreground">{t('terminalBroadcast.empty')}</p>}
              {(review ? chosen : available).map(({ target, name, endpoint, location }) => (
                <label key={target.id} className="flex items-center gap-3 p-2.5 hover:bg-muted/50">
                  {!review && (
                    <Checkbox checked={selected.includes(target)} onCheckedChange={checked => {
                      setChanged(false);
                      setSelected(prev => checked ? [...prev, target] : prev.filter(other => other !== target));
                    }} />
                  )}
                  <span className="min-w-0 wrap-anywhere">
                    <bdi className="font-medium">{name}</bdi>{' '}
                    {target.tmuxSession && shared.has(target.tmuxSession) && (
                      <span className="text-xs font-medium text-destructive">{t('terminalBroadcast.duplicateTmux')}</span>
                    )}
                    <span className="block text-xs text-muted-foreground">{location} · <bdi dir="ltr">{endpoint}</bdi></span>
                  </span>
                </label>
              ))}
            </div>
          )}
          {review ? (
            <>
              <pre dir="ltr" className="max-h-48 overflow-y-auto rounded-md bg-muted p-3 font-mono whitespace-pre-wrap wrap-anywhere">
                {text.replace(/\n/g, '↵\n')}
              </pre>
              <p className="font-medium">{t(execute ? 'terminalBroadcast.enter' : 'terminalBroadcast.noEnter')}</p>
            </>
          ) : (
            <>
              <label className="block space-y-1.5">
                <span className="font-medium">{t('terminalBroadcast.input')}</span>
                <Textarea dir="ltr" className="h-24 font-mono" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
                  value={text} onChange={event => setText(event.target.value)} />
              </label>
              {invalid && <p role="alert" className="text-destructive">{t('terminalBroadcast.invalid')}</p>}
              <label className="flex items-center gap-2">
                <Checkbox checked={execute} onCheckedChange={value => setExecute(value === true)} />
                {t('terminalBroadcast.enter')}
              </label>
            </>
          )}
        </div>
        <DialogFooter className="flex-wrap">
          {stale ? (
            <Button onClick={resetTargets}>{t('terminalBroadcast.reselect')}</Button>
          ) : review ? (
            <>
              <Button key="send" onClick={confirm}>{t('terminalBroadcast.send')}</Button>
              <Button key="back" variant="outline" onClick={() => setReview(false)}>{t('common.back')}</Button>
            </>
          ) : (
            <>
              <Button key="cancel" variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
              <Button key="review" disabled={!canReview} onClick={() => setReview(true)}>{t('terminalBroadcast.review')}</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
