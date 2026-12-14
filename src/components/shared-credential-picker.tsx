import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyRound, Plus } from 'lucide-react';
import { isPasswordSavingAllowed } from '@/lib/credential-crypto';
import type { SharedCredential } from '@/lib/shared-credentials';
import { SharedCredentialManager } from './shared-credential-manager';
import { Button } from './ui/button';
import { Label } from './ui/label';

interface SharedCredentialPickerProps {
  id: string;
  role: string;
  credentials: SharedCredential[];
  selected?: string;
  kind: 'account' | 'password' | 'either';
  ask?: boolean;
  username?: string;
  domain?: string;
  /** Only a manually entered value. Never populate this from a stored secret. */
  typed?: string;
  onChange: (credential?: SharedCredential, ask?: boolean) => void;
}

/** Match the native source selector used by the managed SSH key picker. */
export function SharedCredentialPicker({
  id, role, credentials, selected, kind, ask, username, domain, typed, onChange,
}: SharedCredentialPickerProps) {
  const { t } = useTranslation();
  const [manager, setManager] = useState<'manage' | 'create'>();
  const accepts = (c: SharedCredential) => kind === 'either' || (kind === 'account' ? !!c.username : !c.username);
  const options = credentials.filter(accepts);
  const missing = selected && !options.some(c => c.id === selected);
  return (
    <div className="grid min-w-0 gap-2">
      <Label htmlFor={id}>{t('sharedCredentials.source', { role })}</Label>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <select
          id={id}
          className="min-w-0 flex-1 rounded-md border bg-background p-2 text-sm"
          value={selected ?? (ask ? '@ask' : '')}
          onChange={event => {
            const value = event.target.value;
            onChange(options.find(c => c.id === value), value === '@ask');
          }}
        >
          <option value="">{t('sharedCredentials.manual')}</option>
          {ask !== undefined && <option value="@ask">{t('sharedCredentials.ask')}</option>}
          {missing && <option value={selected}>{t('sharedManager.missing')}</option>}
          {options.map(c => (
            <option key={c.id} value={c.id}>
              {c.name}{c.username && ` · ${c.domain ? c.domain + '\\' : ''}${c.username}`}
            </option>
          ))}
        </select>
        <Button
          type="button" variant="outline" size="icon"
          aria-label={t('sharedCredentials.manage')} title={t('sharedCredentials.manage')}
          onClick={() => setManager('manage')}
        >
          <KeyRound className="size-4" />
        </Button>
        {!selected && !ask && isPasswordSavingAllowed() && (
          <Button
            type="button" variant="outline" size="icon"
            aria-label={t('sharedCredentials.saveAs')} title={t('sharedCredentials.saveAs')}
            onClick={() => setManager('create')}
          >
            <Plus className="size-4" />
          </Button>
        )}
      </div>
      {missing && <p role="alert" className="text-sm text-destructive">{t('sharedCredentials.missingSelection')}</p>}
      {manager && (
        <SharedCredentialManager
          open
          onOpenChange={open => { if (!open) setManager(undefined); }}
          initialDraft={manager === 'create' ? { username, domain, password: typed, passwordOnly: kind !== 'account' } : undefined}
          onCreated={manager === 'create' ? c => {
            if (accepts(c)) onChange(c);
            setManager(undefined);
          } : undefined}
        />
      )}
    </div>
  );
}
