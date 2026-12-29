import { useId, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { managedKeyReferences, managedKeyError, useManagedKeys, type ManagedKey } from '@/lib/managed-keys';
import { ManagedKeyImport } from './managed-key-import';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';

function readReferences() {
  try { return managedKeyReferences(); }
  catch { return undefined; }
}

function ManagedKeyActions({ item, references }: { item: ManagedKey; references?: string[] }) {
  const { t } = useTranslation();
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(item.name);
  const [portable, setPortable] = useState(item.portable);
  const [forget, setForget] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      if (deleting) {
        const used = managedKeyReferences().get(item.id);
        if (used?.length) { setError(t('managedKeys.used', { names: used.join(', ') })); return; }
        await invoke('managed_key_delete', { id: item.id });
      } else {
        await invoke('managed_key_update', {
          id: item.id, ...(name.trim() !== item.name && { name: name.trim() }),
          ...(portable !== item.portable && { portable }), ...(forget && { forgetPassphrase: true }),
        });
      }
      window.dispatchEvent(new Event('rshell-managed-keys-changed'));
      setOpen(false);
    } catch (failure) { setError(managedKeyError(failure)); }
    finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onOpenChange={next => {
      if (busy) return;
      setOpen(next);
      if (next) { setName(item.name); setPortable(item.portable); setForget(false); setDeleting(false); setError(''); }
    }}>
      <DialogTrigger asChild><Button type="button" variant="outline" size="sm" aria-label={t('managedKeys.manageNamed', { name: item.name })}>{t('managedKeys.manage')}</Button></DialogTrigger>
      {open && <DialogContent className="!inset-0 !m-auto h-fit !translate-x-0 !translate-y-0">
        <DialogHeader>
          <DialogTitle className="break-all pr-8">{deleting ? t('managedKeys.deleteTitle', { name: item.name }) : item.name}</DialogTitle>
          <DialogDescription className="break-all font-mono text-xs">{item.algorithm} · {item.id}</DialogDescription>
        </DialogHeader>
        {!deleting && <>
          <Label htmlFor={fieldId}>{t('managedKeys.name')}</Label>
          <Input id={fieldId} value={name} maxLength={128} disabled={busy} onChange={event => setName(event.target.value)} />
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={portable} disabled={busy} onCheckedChange={checked => setPortable(checked === true)} />{t('managedKeys.portable')}
          </label>
          {!portable && item.portable && <p className="text-sm text-muted-foreground">{t('managedKeys.withdrawHint')}</p>}
          {item.hasPassphrase && <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={forget} disabled={busy} onCheckedChange={checked => setForget(checked === true)} />{t('managedKeys.forget')}
          </label>}
        </>}
        {references === undefined && <p role="alert">{t('managedKeys.refsFailed')}</p>}
        {!!references?.length && <p className="break-words text-sm">{t('managedKeys.used', { names: references.join(', ') })}</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          {!deleting && <Button type="button" variant="outline" disabled={busy || references?.length !== 0}
            onClick={() => setDeleting(true)}>{t('common.delete')}</Button>}
          <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
          <Button type="button" variant={deleting ? 'destructive' : 'default'} disabled={busy || !name.trim()}
            onClick={() => void submit()}>{t(deleting ? 'common.delete' : 'common.save')}</Button>
        </DialogFooter>
      </DialogContent>}
    </Dialog>
  );
}

export function ManagedKeyManager() {
  const { t } = useTranslation();
  const { keys, failed } = useManagedKeys();
  const owners = readReferences();
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t('managedKeys.title')}</h3>
        <ManagedKeyImport />
      </div>
      {failed && <p role="alert" className="text-sm text-destructive">{t('managedKeys.failed')}</p>}
      {keys?.length === 0 && <p className="text-sm text-muted-foreground">{t('managedKeys.empty')}</p>}
      {keys?.map(item => {
        const references = owners && (owners.get(item.id) ?? []);
        return <div key={item.id} className="flex flex-wrap items-start justify-between gap-2 rounded-md border p-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="break-words text-sm font-medium">{item.name}</p>
            <p className="break-all font-mono text-xs">{item.algorithm} · {item.id}</p>
            <p className="text-xs text-muted-foreground">{t(item.portable ? 'managedKeys.portable' : 'managedKeys.local')}
              {references && <> · {t('managedKeys.references', { total: references.length })}</>}</p>
            {item.pendingWithdrawal && <p className="text-xs">{t('managedKeys.withdrawPending')}</p>}
          </div>
          <ManagedKeyActions item={item} references={references} />
        </div>;
      })}
    </div>
  );
}
