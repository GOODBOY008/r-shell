import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useForwardCopySources } from '@/lib/forwarding-storage';
import {
  formatForwardEndpoint, forwardListenersOverlap, isLoopbackAddress, isValidBindAddress, type ForwardRule,
} from '@/lib/port-forwarding';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Label } from './ui/label';

interface CopyProps {
  rules: ForwardRule[];
  onClose: () => void;
  onCopy: (copies: ForwardRule[]) => void;
}

function RuleSelection({ available, rules, onCopy, onClose }: CopyProps & { available: ForwardRule[] }) {
  const { t } = useTranslation();
  const detailsId = useId();
  const [chosenIds, setChosenIds] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const selected = available.filter(rule => chosenIds.includes(rule.ruleId));
  const external = [...new Set(selected.map(rule => rule.bindAddress).filter(address => !isLoopbackAddress(address)))];

  const issueFor = (rule: ForwardRule) => {
    if (!isValidBindAddress(rule.bindAddress)) return t('portForwarding.invalidAddress');
    if (rule.kind !== 'dynamic' && (!rule.targetHost || /[\s/\0]/.test(rule.targetHost))) return t('portForwarding.invalidHost');
    if (rules.some(other => forwardListenersOverlap(other, rule)) ||
        selected.some(other => other.ruleId !== rule.ruleId && forwardListenersOverlap(other, rule))) {
      return t('portForwarding.copy.conflict');
    }
  };
  const canCopy = selected.length > 0 && !selected.some(issueFor) && (!external.length || confirmed);
  return (
    <>
      <div className={cn('space-y-2 overflow-y-auto', available.length > 0 && 'min-h-10')}>
        {available.map((rule, index) => {
          const checked = chosenIds.includes(rule.ruleId);
          const issue = issueFor(rule);
          const description = `${detailsId}-${index}`;
          return (
            <label key={rule.ruleId} className="flex items-start gap-2.5 rounded-md border p-2.5">
              <Checkbox className="mt-0.5" aria-label={rule.name} aria-describedby={description} checked={checked} disabled={!checked && !!issue}
                onCheckedChange={value => {
                  setChosenIds(current => value === true ? [...current, rule.ruleId] : current.filter(id => id !== rule.ruleId));
                  setConfirmed(false);
                }} />
              <span className="min-w-0 space-y-1 text-sm">
                <span className="block font-medium [overflow-wrap:anywhere]">{rule.name}</span>
                <span id={description} className="block text-xs text-muted-foreground">
                  {t(`portForwarding.kind.${rule.kind}`)} ·{' '}
                  <bdi dir="ltr" className="inline-block max-w-full [overflow-wrap:anywhere]">{formatForwardEndpoint(rule.bindAddress, rule.bindPort)}</bdi>
                  {' → '}{rule.kind === 'dynamic'
                    ? <bdi className="inline-block whitespace-nowrap">SOCKS4/5</bdi>
                    : <bdi dir="ltr" className="inline-block max-w-full [overflow-wrap:anywhere]">{formatForwardEndpoint(rule.targetHost!, rule.targetPort!)}</bdi>}
                  {issue && <span className="block">{issue}</span>}
                </span>
              </span>
            </label>
          );
        })}
        {external.length > 0 && (
          <div className="space-y-2 rounded-md border border-destructive/40 p-3">
            <p className="text-sm [overflow-wrap:anywhere]">{t('portForwarding.externalWarning', { address: external.join(', ') })}</p>
            <Label><Checkbox checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} />
              {t('portForwarding.allowExternal')}
            </Label>
          </div>
        )}
      </div>
      <DialogFooter className="flex-row flex-wrap justify-end">
        <Button type="button" variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="button" disabled={!canCopy}
          onClick={() => onCopy(selected.map(rule => ({ ...rule, ruleId: crypto.randomUUID(), startOnConnect: false })))}>
          {t('portForwarding.copy.submit')}
        </Button>
      </DialogFooter>
    </>
  );
}

export function ForwardRuleCopyDialog({ destinationId, ...props }: CopyProps & { destinationId?: string | null }) {
  const { t } = useTranslation();
  const sourceInput = useId();
  const sources = useForwardCopySources(destinationId);
  const [sourceId, setSourceId] = useState('');
  const source = sources.find(candidate => candidate.id === sourceId);
  return (
    <Dialog open onOpenChange={open => { if (!open) props.onClose(); }}>
      <DialogContent className="inset-0! m-auto! flex h-fit max-h-[calc(100dvh-2rem)] translate-x-0! translate-y-0! flex-col gap-3 p-5">
        <DialogHeader className="pe-7">
          <DialogTitle>{t('portForwarding.copy.title')}</DialogTitle>
          <DialogDescription>{t('portForwarding.copy.hint')}</DialogDescription>
        </DialogHeader>
        {sources.length > 0 ? (
          <div className="grid gap-1.5">
            <Label htmlFor={sourceInput}>{t('portForwarding.copy.source')}</Label>
            <select id={sourceInput} className="w-full min-w-0 rounded-md border border-input bg-background px-2 py-1.5 text-sm"
              value={source?.id ?? ''} onChange={event => setSourceId(event.target.value)}>
              <option value="">{t('portForwarding.copy.chooseSource')}</option>
              {sources.map(row => (
                <option key={row.id} value={row.id}>{row.name} · {formatForwardEndpoint(row.host, row.port)}</option>
              ))}
            </select>
          </div>
        ) : <p className="text-sm text-muted-foreground">{t('portForwarding.copy.emptySources')}</p>}
        {/* A changed source definition invalidates the selection and its external-bind approval. */}
        <RuleSelection key={JSON.stringify([source?.id, source?.rules])} available={source?.rules ?? []} {...props} />
      </DialogContent>
    </Dialog>
  );
}
