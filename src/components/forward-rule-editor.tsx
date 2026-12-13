import { useId, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import { isLoopbackAddress, isValidBindAddress, type ForwardRule } from '@/lib/port-forwarding';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';

interface ForwardRuleEditorProps {
  initial?: ForwardRule;
  mode: 'saved' | 'temporary' | 'choose';
  onClose: () => void;
  onSubmit: (rule: ForwardRule, save: boolean) => void;
}

function validPort(value: string) {
  return /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 65535;
}

export function ForwardRuleEditor({ initial, mode, onClose, onSubmit }: ForwardRuleEditorProps) {
  const { t } = useTranslation();
  const id = useId();
  const [kind, setKind] = useState<ForwardRule['kind']>(initial?.kind ?? 'local');
  const [name, setName] = useState(initial?.name ?? '');
  const [address, setAddress] = useState(initial?.bindAddress ?? '127.0.0.1');
  const [port, setPort] = useState(initial?.bindPort.toString() ?? '');
  const [host, setHost] = useState(initial?.targetHost ?? '127.0.0.1');
  const [targetPort, setTargetPort] = useState(initial?.targetPort?.toString() ?? '');
  const [save, setSave] = useState(mode === 'saved');
  const [auto, setAuto] = useState(initial?.startOnConnect ?? false);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const bindAddress = address.trim();
  const external = isValidBindAddress(bindAddress) && !isLoopbackAddress(bindAddress);
  const remote = kind === 'remote';

  function submit(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (!isValidBindAddress(bindAddress)) return setError(t('portForwarding.invalidAddress'));
    if (!validPort(port) || (kind !== 'dynamic' && !validPort(targetPort))) {
      return setError(t('portForwarding.invalidPort'));
    }
    const targetHost = host.trim();
    if (kind !== 'dynamic' && (!targetHost || /[\s/]/.test(targetHost))) {
      return setError(t('portForwarding.invalidHost'));
    }
    if (external && !confirmed) return;
    onSubmit({
      ruleId: initial?.ruleId ?? crypto.randomUUID(),
      name: name.trim() || `${kind === 'dynamic' ? 'SOCKS' : remote ? '-R' : '-L'} ${port}`,
      kind,
      bindAddress,
      bindPort: Number(port),
      ...(kind !== 'dynamic' && { targetHost, targetPort: Number(targetPort) }),
      startOnConnect: save && auto,
    }, save);
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="inset-0! m-auto! translate-x-0! translate-y-0! h-fit gap-3 p-5">
        <DialogHeader className="pr-7">
          <DialogTitle>{t(initial ? 'portForwarding.editRule' : 'portForwarding.newRule')}</DialogTitle>
          <DialogDescription>{t(`portForwarding.hint.${kind}`)}</DialogDescription>
        </DialogHeader>
        <form className="grid min-w-0 gap-4" onSubmit={submit} onChange={() => setError('')}>
          <div className="flex flex-wrap gap-1 rounded-lg bg-muted p-1">
            {(['local', 'remote', 'dynamic'] as const).map(value => (
              <Button
                key={value}
                type="button"
                variant={value === kind ? 'outline' : 'ghost'}
                size="sm"
                className="flex-1 text-xs"
                aria-pressed={value === kind}
                onClick={() => {
                  setKind(value);
                  if (!port && value === 'dynamic') setPort('1080');
                  setConfirmed(false);
                  setError('');
                }}
              >
                {t(`portForwarding.kind.${value}`)}
              </Button>
            ))}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={id + '-name'}>{t('portForwarding.ruleName')}</Label>
            <Input id={id + '-name'} value={name} maxLength={128} onChange={e => setName(e.target.value)} />
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] items-end gap-3">
            <div className="grid gap-1.5">
              <Label className="leading-snug" htmlFor={id + '-bind'}>
                {t(remote ? 'portForwarding.listenRemote' : 'portForwarding.listenLocal')}
              </Label>
              <Input
                id={id + '-bind'}
                value={address}
                onChange={e => { setAddress(e.target.value); setConfirmed(false); }}
              />
            </div>
            <div className="grid gap-1.5">
              <Label className="leading-snug" htmlFor={id + '-port'}>{t('portForwarding.bindPort')}</Label>
              <Input id={id + '-port'} inputMode="numeric" value={port} onChange={e => setPort(e.target.value)} />
            </div>
          </div>
          {kind !== 'dynamic' && (
            <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] items-end gap-3">
              <div className="grid gap-1.5">
                <Label className="leading-snug" htmlFor={id + '-host'}>
                  {t(remote ? 'portForwarding.targetLocal' : 'portForwarding.targetRemote')}
                </Label>
                <Input id={id + '-host'} value={host} onChange={e => setHost(e.target.value)} />
              </div>
              <div className="grid gap-1.5">
                <Label className="leading-snug" htmlFor={id + '-target'}>{t('portForwarding.targetPort')}</Label>
                <Input id={id + '-target'} inputMode="numeric" value={targetPort} onChange={e => setTargetPort(e.target.value)} />
              </div>
            </div>
          )}
          {remote && <p className="text-xs text-muted-foreground">{t('portForwarding.remotePolicy')}</p>}
          {mode !== 'temporary' && (
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {mode === 'choose' && (
                <Label className="leading-snug">
                  <Checkbox checked={save} onCheckedChange={value => setSave(value === true)} />
                  {t('portForwarding.saveRule')}
                </Label>
              )}
              {save && (
                <Label className="leading-snug">
                  <Checkbox checked={auto} onCheckedChange={value => setAuto(value === true)} />
                  {t('portForwarding.startOnConnect')}
                </Label>
              )}
            </div>
          )}
          {external && (
            <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3">
              <p className="flex items-start gap-2 text-sm">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
                {t('portForwarding.externalWarning', { address: bindAddress })}
              </p>
              <Label className="leading-snug">
                <Checkbox checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} />
                {t('portForwarding.allowExternal')}
              </Label>
            </div>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" disabled={external && !confirmed}>
              {t(save ? 'common.save' : 'portForwarding.start')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
