import { useTranslation } from 'react-i18next';
import { useManagedKeys } from '@/lib/managed-keys';
import { ManagedKeyImport } from './managed-key-import';

export function ManagedKeyPicker({ id, selected, onChange }: {
  id: string;
  selected?: string;
  onChange: (id?: string) => void;
}) {
  const { t } = useTranslation();
  const { keys, failed } = useManagedKeys();
  const missing = selected && keys && !keys.some(key => key.id === selected);
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <select id={id} aria-label={t('managedKeys.source')}
          className="min-w-0 flex-1 rounded-md border bg-background p-2 text-sm" value={selected ?? ''}
          onChange={event => onChange(event.target.value || undefined)}>
          <option value="">{t('managedKeys.file')}</option>
          {selected && !keys?.some(key => key.id === selected) && <option value={selected}>{selected}</option>}
          {keys?.map(key => <option key={key.id} value={key.id}>{key.name} · {key.id}</option>)}
        </select>
        <ManagedKeyImport onImported={key => onChange(key.id)} />
      </div>
      {missing && <div className="space-y-2">
        <p role="alert" className="break-all text-sm text-destructive">{t('managedKeys.missingHere', { id: selected })}</p>
        <ManagedKeyImport expectedId={selected} onImported={key => onChange(key.id)} />
      </div>}
      {failed && <p role="alert" className="text-sm text-destructive">{t('managedKeys.failed')}</p>}
    </div>
  );
}
