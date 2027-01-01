import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from './ui/dialog';
import { LoginPolicyWarning } from './login-policy-warning';
import type { LoginConsent } from '@/lib/config-sync/login-policy';
import { Button } from './ui/button';
import { closeSyncReview, commitSync, discardSyncPreview, getSyncView, openSyncReview, prepareSync, startConfigSync, subscribeSync } from '@/lib/config-sync/controller';
import { notify } from '@/lib/notifications';
import { parseWebUrl } from '@/lib/web-connection';
import type { SyncChoices, SyncConflict, SyncPreview } from '@/lib/config-sync/types';

// A relationship conflict can contain several nested connections. Keep paths
// distinguishable without rendering potentially private queries or fragments.
function reviewField(key: string, value: unknown) {
  if (key !== 'web' || !value || typeof value !== 'object' || !('url' in value)) return value;
  try {
    const url = parseWebUrl(typeof value.url === 'string' ? value.url : '');
    return { ...value, url: url.origin + url.pathname + (url.search ? '?…' : '') + (url.hash ? '#…' : '') };
  } catch {
    return { url: '…' };
  }
}

function ConflictRow({ conflict, choice, onChange, disabled }: { conflict: SyncConflict; choice?: 'local' | 'remote'; onChange: (choice: 'local' | 'remote') => void; disabled: boolean }) {
  const { t } = useTranslation();
  const inputId = useId();
  const translate = t as unknown as (key: string) => string;
  const fingerprint = /^(managedKeys|keyPassphrases)\//.test(conflict.key) ? conflict.key.slice(conflict.key.indexOf('/') + 1) : '';
  const title = conflict.key === '@relationships' ? t('cloudSync.relationships') : translate(`cloudSync.groups.${conflict.key.split('/')[0]}`);
  const value = (data: unknown) => {
    if (data == null) return t('cloudSync.removed');
    if (fingerprint && typeof data === 'object' && 'name' in data && typeof data.name === 'string') return data.name;
    if (conflict.key.startsWith('sharedCredentials/')) {
      if (typeof data !== 'object' || !('name' in data) || typeof data.name !== 'string') return t('cloudSync.credentialChanged');
      const updatedAt = 'updatedAt' in data && typeof data.updatedAt === 'string' ? data.updatedAt : '';
      return [data.name, updatedAt, t('cloudSync.credentialChanged')].filter(Boolean).join(' · ');
    }
    if (fingerprint || conflict.key.startsWith('credentials/')) return t('cloudSync.credentialChanged');
    return JSON.stringify(data, reviewField, 2);
  };
  return <fieldset disabled={disabled} className="rounded-lg border p-3 space-y-3 min-w-0">
    <legend className="px-1 text-sm font-medium">{title} {fingerprint}</legend>
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      {(['local', 'remote'] as const).map(side => <div key={side} className="block rounded border p-3 min-w-0">
        <label htmlFor={`${inputId}-${side}`} className="flex items-center gap-2 text-sm cursor-pointer"><input id={`${inputId}-${side}`} type="radio" name={`sync-${conflict.key}`} checked={choice === side}
          onChange={() => onChange(side)} />{side === 'local' ? t('cloudSync.local') : t('cloudSync.remote')}</label>
        <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-all text-xs font-mono">{value(conflict[side])}</pre>
      </div>)}
    </div>
  </fieldset>;
}

// Both the settings sidebar and the confirmation dialog use the same public
// labels. Keep record payloads, URLs and authentication values out of the list.
export function SyncChangeList({ preview }: { preview: SyncPreview }) {
  const { t, i18n } = useTranslation();
  const translate = t as unknown as (key: string) => string;
  const groups = new Map<string, SyncPreview['changes']>();
  for (const change of preview.changes) {
    const prefix = change.key.split('/')[0];
    const entries = groups.get(prefix) ?? [];
    entries.push(change);
    groups.set(prefix, entries);
  }
  return (
    <div className="sync-changes">
      <p>{t('cloudSync.changes', { count: preview.changes.length })}</p>
      {Array.from(groups, ([prefix, changes]) => {
        const group = translate(`cloudSync.groups.${prefix}`);
        return (
          <section key={prefix}>
            <h3>{group} ({changes.length})</h3>
            <ul>
              {changes.map(({ key, name, action, target }) => {
                const data = preview.snapshot.records[key];
                const displayName = data && typeof data === 'object' && 'name' in data && typeof data.name === 'string' ? data.name : '';
                const fieldKey = `cloudSync.fields.${key.split('/')[1]}`;
                const fingerprint = ['managedKeys', 'keyPassphrases'].includes(prefix) ? key.slice(prefix.length + 1) : '';
                const label = fingerprint ? [name, fingerprint].filter(Boolean).join(' · ')
                  : displayName || name || (i18n.exists(fieldKey) ? translate(fieldKey) : group);
                return (
                  <li key={target + ':' + key}>
                    <span>{label}</span>
                    <span data-action={action}>{translate(`cloudSync.actions.${action}`)} · {translate(`cloudSync.${target}`)}</span>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

export function ConfigSyncRuntime() {
  const { t, i18n } = useTranslation();
  const state = useSyncExternalStore(subscribeSync, getSyncView, getSyncView);
  const [selected, setSelected] = useState<{ planId: string; choices: SyncChoices }>({ planId: '', choices: {} });
  const [consent, setConsent] = useState<LoginConsent>();
  useEffect(startConfigSync, []);
  const announced = useRef('');
  useEffect(() => {
    const attention = state.preview && (state.preview.firstSync || state.preview.upgradeRequired || state.preview.conflicts.length > 0 || state.preview.reviewLogin?.({}).changes.length);
    const marker = attention ? state.preview!.planId : state.error ?? '';
    if (!marker || marker === announced.current || state.reviewOpen) return;
    announced.current = marker;
    if (attention) notify.warning(t('cloudSync.status.conflict'), {
      description: state.preview?.upgradeRequired ? t('cloudSync.formatUpgrade') : t('cloudSync.reviewHint'),
      action: { label: t('cloudSync.openReview'), onClick: openSyncReview },
    });
    else if (state.error) notify.warning(t('cloudSync.status.error'));
  }, [state.preview, state.error, state.reviewOpen, t]);
  const preview = state.preview;
  const choices = selected.planId === preview?.planId ? selected.choices : {};
  const unresolved = !!preview?.conflicts.some(c => !choices[c.key]);
  const review = !unresolved ? preview?.reviewLogin?.(choices) : undefined;
  const confirmed = consent && consent.planId === preview?.planId ? consent : undefined;
  const translate = t as unknown as (key: string) => string;
  const errorKey = `cloudSync.errors.${state.error?.split(':')[0]}`;
  return <Dialog open={state.reviewOpen && !!preview} onOpenChange={open => { if (!open && !state.busy) { setConsent(undefined); closeSyncReview(); } }}>
    <DialogContent data-config-sync-review className="inset-0! m-auto! translate-x-0! translate-y-0! w-[min(880px,calc(100vw-2rem))] max-w-none h-[min(780px,calc(100dvh-2rem))] flex flex-col overflow-hidden">
      <DialogHeader><DialogTitle>{preview?.firstSync ? t('cloudSync.firstSync') : t('cloudSync.reviewTitle')}</DialogTitle>
        <DialogDescription>{t('cloudSync.reviewHint')}</DialogDescription></DialogHeader>
      <div className="min-h-0 flex-1 overflow-y-auto space-y-4">
        {preview && <>
          {preview.upgradeRequired && <p className="text-sm font-medium">{t('cloudSync.formatUpgrade')}</p>}
          <SyncChangeList preview={preview} />
          {preview.conflicts.map(conflict => <ConflictRow key={`${preview.planId}:${conflict.key}`} conflict={conflict} choice={choices[conflict.key]} disabled={state.busy}
            onChange={choice => {
              setConsent(undefined);
              setSelected({ planId: preview.planId, choices: { ...choices, [conflict.key]: choice } });
            }} />)}
          {review && review.changes.length > 0 && <>
            <LoginPolicyWarning changes={review.changes} />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" disabled={state.busy} checked={!!confirmed}
                onChange={event => setConsent(event.target.checked ? review.consent : undefined)} />
              {t('loginPolicySync.confirm')}
            </label>
          </>}
        </>}
        {state.error && <p role="alert" className="text-sm text-destructive">{translate(i18n.exists(errorKey) ? errorKey : 'cloudSync.errors.SYNC_UNKNOWN')}</p>}
        {state.busy && <p role="status" className="text-sm">{t('cloudSync.busy')}</p>}
      </div>
      <DialogFooter className="flex-wrap gap-2">
        <Button variant="ghost" disabled={state.busy} onClick={discardSyncPreview}>{t('cloudSync.later')}</Button>
        <Button variant="outline" disabled={state.busy} onClick={() => { void prepareSync(true); }}>{t('cloudSync.refresh')}</Button>
        <Button disabled={state.busy || unresolved || (!!review?.changes.length && !confirmed)} onClick={() => { void commitSync(choices, false, confirmed); }}>{t('cloudSync.confirm')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
