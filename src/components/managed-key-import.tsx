import { useId, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { isPasswordSavingAllowed } from '@/lib/credential-crypto';
import { pickPrivateKeyFile } from '@/lib/key-file-picker';
import { managedKeyError, type ManagedKey, type ManagedKeyInfo } from '@/lib/managed-keys';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { CredentialSelect } from './credential-select';
import { SelectItem } from './ui/select';
import { PasswordInput } from './ui/password-input';
import { Textarea } from './ui/textarea';

export function ManagedKeyImport({ expectedId, onImported }: {
  expectedId?: string;
  onImported?: (key: ManagedKey) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open={open} onOpenChange={next => { if (!busy) setOpen(next); }}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          {t(expectedId ? 'managedKeys.importMatching' : 'managedKeys.import')}
        </Button>
      </DialogTrigger>
      {open && <ImportForm busy={busy} setBusy={setBusy} expectedId={expectedId} onImported={key => {
        window.dispatchEvent(new Event('rshell-managed-keys-changed'));
        setOpen(false);
        onImported?.(key);
      }} onCancel={() => setOpen(false)} />}
    </Dialog>
  );
}

function ImportForm({ expectedId, busy, setBusy, onImported, onCancel }: {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  expectedId?: string;
  onImported: (key: ManagedKey) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const prefix = useId();
  const [mode, setMode] = useState<'text' | 'file'>('text');
  const [text, setText] = useState('');
  const [path, setPath] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [name, setName] = useState('');
  const [portable, setPortable] = useState(false);
  const [remember, setRemember] = useState(false);
  const [info, setInfo] = useState<ManagedKeyInfo>();
  const [error, setError] = useState('');
  const canRemember = isPasswordSavingAllowed();
  const source = mode === 'file' ? { path } : { text };

  const inspectOrImport = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!info) {
        const inspected = await invoke<ManagedKeyInfo>('managed_key_inspect', { ...source, passphrase: passphrase || null });
        if (expectedId && inspected.id !== expectedId) { setError(t('managedKeys.mismatch')); return; }
        const saved = await invoke<ManagedKey[]>('managed_key_list');
        const existing = saved.find(key => key.id === inspected.id);
        if (existing) { onImported(existing); return; }
        setInfo(inspected);
        return;
      }
      const key = await invoke<ManagedKey>('managed_key_import', {
        ...source, expectedId: info.id, passphrase: passphrase || null, name: name.trim(), portable,
        remember: canRemember && remember && info.encrypted,
      });
      onImported(key);
    } catch (failure) {
      setError(managedKeyError(failure));
    } finally {
      setBusy(false);
    }
  };
  const browse = async () => {
    setBusy(true);
    try {
      const file = await pickPrivateKeyFile(path, t('connectionDialog.button.browseKeyTitle'));
      if (file) {
        setPath(file);
        setName(file.split(/[/\\]/).pop() ?? '');
        setPassphrase('');
        setError('');
      }
    } catch { setError(t('connectionDialog.toast.keyPickerFailed')); }
    finally { setBusy(false); }
  };

  return (
    <DialogContent className="!inset-0 !m-auto h-fit !translate-x-0 !translate-y-0" onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
      onPointerDownOutside={event => event.preventDefault()}>
      <DialogHeader>
        <DialogTitle className="pr-8">{t('managedKeys.import')}</DialogTitle>
        <DialogDescription>{t(expectedId ? 'managedKeys.repairHint' : 'managedKeys.importHint')}</DialogDescription>
        {expectedId && <code className="break-all text-xs">{expectedId}</code>}
      </DialogHeader>
      <form className="grid min-w-0 gap-3" onSubmit={event => { event.preventDefault(); event.stopPropagation(); void inspectOrImport(); }}>
        {!info ? <>
          <Label htmlFor={prefix + '-source'}>{t('managedKeys.source')}</Label>
          <CredentialSelect id={prefix + '-source'} disabled={busy} value={mode}
            onValueChange={value => {
              setMode(value === 'file' ? 'file' : 'text');
              setText(''); setPath(''); setPassphrase(''); setError(''); setName('');
            }}>
            <SelectItem value="text">{t('managedKeys.paste')}</SelectItem>
            <SelectItem value="file">{t('managedKeys.file')}</SelectItem>
          </CredentialSelect>
          {mode === 'text' ? <Textarea aria-label={t('managedKeys.paste')} spellCheck={false} autoCapitalize="none" autoComplete="off"
            className="max-h-40 font-mono text-xs" rows={4} disabled={busy} value={text} onChange={event => setText(event.target.value)} /> :
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button type="button" variant="outline" disabled={busy} onClick={() => void browse()}>{t('connectionDialog.button.browseKey')}</Button>
              {path && <span className="break-all text-xs">{path}</span>}
            </div>}
          <Label htmlFor={prefix + '-phrase'}>{t('connectionDialog.label.passphrase')}</Label>
          <PasswordInput id={prefix + '-phrase'} disabled={busy}
            value={passphrase} onChange={event => setPassphrase(event.target.value)} />
        </> : <>
          <p className="break-all rounded-md bg-muted p-2 font-mono text-xs">{info.algorithm} · {info.id}</p>
          <Label htmlFor={prefix + '-name'}>{t('managedKeys.name')}</Label>
          <Input id={prefix + '-name'} autoFocus required maxLength={128} value={name} disabled={busy} onChange={event => setName(event.target.value)} />
          <label className="flex items-center gap-2 text-sm">
            <Checkbox disabled={busy} checked={portable} onCheckedChange={checked => setPortable(checked === true)} />{t('managedKeys.portable')}
          </label>
          {info.encrypted && canRemember && <label className="flex items-center gap-2 text-sm">
            <Checkbox disabled={busy} checked={remember} onCheckedChange={checked => setRemember(checked === true)} />{t('openSsh.unlock.remember')}
          </label>}
        </>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
          <Button type="submit" disabled={busy || (info ? !name.trim() : !(mode === 'file' ? path : text.trim()))}>
            {t(info ? 'common.save' : 'managedKeys.inspect')}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
