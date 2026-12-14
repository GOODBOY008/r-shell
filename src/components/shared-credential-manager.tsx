import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyRound, Link2, Pencil, Plus, Trash2 } from 'lucide-react';
import { isPasswordSavingAllowed } from '@/lib/credential-crypto';
import {
  bindCredential, deleteCredential, getCredentials, getCredentialUsages, saveCredential,
  type CredentialRole, type CredentialUsage, type SharedCredential,
} from '@/lib/shared-credentials';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { PasswordInput } from './ui/password-input';
import { SelectGroup, SelectItem, SelectLabel } from './ui/select';
import { CredentialSelect } from './credential-select';
import { Textarea } from './ui/textarea';

interface ManagerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Populated only by the "Save as" action on manually entered credentials. */
  initialDraft?: { username?: string; domain?: string; password?: string; passwordOnly?: boolean };
  onCreated?: (credential: SharedCredential) => void;
}

function readStore() {
  try { return { credentials: getCredentials(), usages: getCredentialUsages() }; }
  catch { return null; }
}

const usageKey = (u: CredentialUsage) => JSON.stringify([u.profile, u.id, u.role]);
const passwordOnly = (role: CredentialRole) => role === 'sudoPassword' || role === 'vncPassword';
const account = ({ username, domain }: { username?: string; domain?: string }) =>
  domain && username ? domain + '\\' + username : username;

function endpoint({ host, port }: CredentialUsage) {
  if (!host || port === undefined) return host;
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`;
}

function useRoleName() {
  const { t } = useTranslation();
  return (role: CredentialRole) => {
    switch (role) {
      case 'password': return t('sharedManager.login');
      case 'vncPassword': return 'VNC';
      case 'sudoPassword': return 'sudo';
      case 'proxyPassword': return t('sharedManager.proxy');
      case 'tunnelPassword': return t('sharedManager.tunnel');
      case 'folder': return t('sharedManager.folder');
      default: return t('sharedManager.hop', { number: Number(role.slice(5)) + 1 });
    }
  };
}

function UsageLabel({ usage }: { usage: CredentialUsage }) {
  const { t } = useTranslation();
  const roleName = useRoleName();
  return (
    <span className="grid min-w-0 flex-1 gap-0.5 text-sm [overflow-wrap:anywhere]">
      <span>{usage.profile ? t('sharedManager.profile', { name: usage.name }) : usage.name}</span>
      <span className="text-xs text-muted-foreground">
        {[usage.folder, usage.protocol, endpoint(usage), roleName(usage.role)].filter(Boolean).join(' · ')}
      </span>
    </span>
  );
}

function References({ usages }: { usages: CredentialUsage[] }) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0 space-y-2">
      <h3 className="text-sm font-medium">{t('sharedManager.references', { total: usages.length })}</h3>
      {usages.length === 0 ? <p className="text-sm text-muted-foreground">{t('sharedManager.unused')}</p> :
        <ul className="max-h-56 divide-y overflow-y-auto rounded-md border">
          {usages.map(usage => <li key={usageKey(usage)} className="px-3 py-2"><UsageLabel usage={usage} /></li>)}
        </ul>}
    </div>
  );
}

type View =
  | { page: 'list'; id?: string }
  | { page: 'new' }
  | { page: 'edit' | 'delete'; item: SharedCredential }
  | { page: 'link'; item: SharedCredential; source?: CredentialUsage };

function CredentialForm({ item, initialDraft, usages, busy, onCancel, onSubmit }: {
  item?: SharedCredential;
  initialDraft?: ManagerProps['initialDraft'];
  usages: CredentialUsage[];
  busy: boolean;
  onCancel: () => void;
  onSubmit: (input: Parameters<typeof saveCredential>[0]) => void;
}) {
  const { t } = useTranslation();
  const roleName = useRoleName();
  const id = useId();
  const [name, setName] = useState(item?.name ?? '');
  const [username, setUsername] = useState(item?.username ?? initialDraft?.username ?? '');
  const [domain, setDomain] = useState(item?.domain ?? initialDraft?.domain ?? '');
  const [password, setPassword] = useState(initialDraft?.password ?? '');
  const [notes, setNotes] = useState(item?.notes ?? '');
  const [secretOnly, setSecretOnly] = useState(item ? !item.username : !!initialDraft?.passwordOnly);
  const [source, setSource] = useState<CredentialUsage>();
  const sources = usages.filter(u => !u.profile && u.role !== 'folder' && !u.credentialId && u.hasSecret && (u.username || passwordOnly(u.role)));
  const refs = item ? usages.filter(u => u.credentialId === item.id) : [];
  const valid = !!name.trim() && (secretOnly || !!username.trim()) && !!(item || source || password);
  const changeSource = (value: string) => {
    const next = sources.find(u => usageKey(u) === value);
    setSource(next);
    setPassword('');
    setSecretOnly(!!next && passwordOnly(next.role));
    setUsername(next?.username ?? '');
    setDomain(next?.domain ?? '');
    setName(next?.name ?? '');
  };

  return (
    <form className="grid min-w-0 gap-4" onSubmit={event => {
      event.preventDefault();
      event.stopPropagation();
      if (!busy && valid) onSubmit({
        id: item?.id, name: name.trim(), notes: notes.trim() || undefined, source,
        username: secretOnly ? undefined : username.trim(),
        domain: secretOnly ? undefined : domain.trim() || undefined,
        password: source ? undefined : password || undefined,
      });
    }}>
      {!initialDraft && !item && sources.length > 0 && <div className="grid min-w-0 gap-2">
        <Label htmlFor={id + '-source'}>{t('sharedManager.source')}</Label>
        <CredentialSelect id={id + '-source'} value={source ? usageKey(source) : '@manual'}
          disabled={busy} onValueChange={changeSource}>
          <SelectItem value="@manual">{t('sharedManager.manual')}</SelectItem>
          <SelectGroup>
            <SelectLabel>{t('sharedManager.fromExisting')}</SelectLabel>
            {sources.map(u => <SelectItem key={usageKey(u)} value={usageKey(u)}>
              {[u.name, endpoint(u), u.protocol, roleName(u.role), account(u)].filter(Boolean).join(' · ')}
            </SelectItem>)}
          </SelectGroup>
        </CredentialSelect>
        {source && <p className="text-sm text-muted-foreground">{t('sharedManager.sourceHint')}</p>}
      </div>}
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <div className="grid min-w-0 gap-2">
          <Label htmlFor={id + '-name'}>{t('sharedManager.name')}</Label>
          <Input id={id + '-name'} required value={name} disabled={busy} onChange={e => setName(e.target.value)} />
        </div>
        <div className="grid min-w-0 gap-2">
          <Label htmlFor={id + '-type'}>{t('sharedManager.type')}</Label>
          <CredentialSelect id={id + '-type'} value={secretOnly ? 'secret' : 'account'}
            disabled={busy || !!source || !!item || !!initialDraft} onValueChange={value => setSecretOnly(value === 'secret')}>
            <SelectItem value="account">{t('sharedManager.account')}</SelectItem>
            <SelectItem value="secret">{t('sharedManager.secret')}</SelectItem>
          </CredentialSelect>
        </div>
        {!secretOnly && <>
          <div className="grid min-w-0 gap-2">
            <Label htmlFor={id + '-username'}>{t('connectionDialog.label.username')}</Label>
            <Input id={id + '-username'} required value={username} disabled={busy || !!source} onChange={e => setUsername(e.target.value)} />
          </div>
          <div className="grid min-w-0 gap-2">
            <Label htmlFor={id + '-domain'}>{t('sharedManager.domain')}</Label>
            <Input id={id + '-domain'} value={domain} disabled={busy || !!source} onChange={e => setDomain(e.target.value)} />
          </div>
        </>}
      </div>
      {!source && <div className="grid min-w-0 gap-2">
        <Label htmlFor={id + '-password'}>{t(item ? 'sharedManager.newPassword' : 'connectionDialog.label.password')}</Label>
        <PasswordInput id={id + '-password'} disabled={busy} value={password} required={!item}
          aria-describedby={item ? id + '-hint' : undefined} onChange={e => setPassword(e.target.value)} />
        {item && <p id={id + '-hint'} className="text-xs text-muted-foreground">{t('sharedManager.unchanged')}</p>}
      </div>}
      <div className="grid min-w-0 gap-2">
        <Label htmlFor={id + '-notes'}>{t('connectionDialog.label.notes')}</Label>
        <Textarea id={id + '-notes'} className="max-h-28" rows={2} value={notes} disabled={busy} onChange={e => setNotes(e.target.value)} />
      </div>
      {!!refs.length && <>
        <p className="rounded-md bg-muted p-3 text-sm">{t('sharedManager.impact')}</p>
        <References usages={refs} />
      </>}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
        <Button type="submit" disabled={busy || !valid}>{t('common.save')}</Button>
      </DialogFooter>
    </form>
  );
}

function LinkConnections({ item, source, usages, credentials, onCancel, onApply }: {
  item: SharedCredential;
  source?: CredentialUsage;
  usages: CredentialUsage[];
  credentials: SharedCredential[];
  onCancel: () => void;
  onApply: (selected: CredentialUsage[]) => void;
}) {
  const { t } = useTranslation();
  const roleName = useRoleName();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<CredentialUsage[]>(source ? [source] : []);
  const [reviewing, setReviewing] = useState(false);
  const selectedKeys = new Set(selected.map(usageKey));
  const has = (u: CredentialUsage) => selectedKeys.has(usageKey(u));
  const byId = new Map(credentials.map(c => [c.id, c]));
  const login = (u: CredentialUsage, target?: SharedCredential) => {
    if (passwordOnly(u.role)) return undefined;
    const current = target ?? (u.credentialId ? byId.get(u.credentialId) : u);
    return u.role === 'password' && u.protocol === 'RDP' && current ? account(current) : current?.username;
  };
  const differs = (u: CredentialUsage) => login(u) !== login(u, item);
  const candidates = usages.filter(u => !u.profile && u.role !== 'folder' && u.credentialId !== item.id &&
    (u.role === 'sudoPassword' || (item.username ? u.role !== 'vncPassword' : u.role === 'vncPassword')) &&
    [u.name, u.protocol, u.folder, endpoint(u), login(u), roleName(u.role), byId.get(u.credentialId ?? '')?.name]
      .join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  // Only an exact account match is a shortcut. A local SSH login with the
  // same username as a domain account still requires individual selection.
  const matches = candidates.filter(u => u.role === 'password' && !u.credentialId && !has(u) &&
    u.username === item.username && (u.domain ?? '') === (item.domain ?? ''));
  const rows = reviewing ? selected : candidates;
  return (
    <div className="grid min-w-0 gap-3">
      <p className="break-all rounded-md bg-muted p-3 text-sm">
        {t('sharedManager.linkTo', { name: item.name })} · {account(item) ?? t('sharedManager.secret')}
      </p>
      {!reviewing && <div className="flex flex-wrap items-center gap-2">
        <Input type="search" className="min-w-32 flex-1" value={query} onChange={e => setQuery(e.target.value)}
          aria-label={t('common.search')} placeholder={t('common.search')} />
        {item.username && <Button type="button" size="sm" variant="outline" disabled={!matches.length}
          onClick={() => setSelected([...selected, ...matches])}>{t('sharedManager.matches')}</Button>}
      </div>}
      {reviewing && <p className="text-sm">{t('sharedManager.replace')}</p>}
      {!rows.length ? <p className="text-sm text-muted-foreground">{t('common.noResults')}</p> :
        <ul className="max-h-[42vh] divide-y overflow-y-auto rounded-md border">
          {rows.map(u => (
            <li key={usageKey(u)}>
              <label className="flex items-center gap-3 px-3 py-2 text-sm hover:bg-muted/40">
                {!reviewing && <Checkbox checked={has(u)} onCheckedChange={checked =>
                  setSelected(checked === true ? [...selected, u] : selected.filter(row => usageKey(row) !== usageKey(u)))} />}
                <UsageLabel usage={u} />
                <span className="max-w-[42%] break-all text-right text-xs text-muted-foreground">
                  {u.credentialId && <span className="block">{byId.get(u.credentialId)?.name ?? t('sharedManager.missing')}</span>}
                  {login(u)}
                  {differs(u) && <span className="block text-destructive">{t('sharedManager.mismatch')}</span>}
                  {reviewing && differs(u) && <span className="block font-medium text-foreground">→ {login(u, item)}</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={reviewing ? () => setReviewing(false) : onCancel}>
          {t(reviewing ? 'common.back' : 'common.cancel')}
        </Button>
        <Button type="button" disabled={!selected.length} onClick={() => reviewing ? onApply(selected) : setReviewing(true)}>
          {t(reviewing ? 'sharedManager.confirm' : 'sharedManager.review', { total: selected.length })}
        </Button>
      </DialogFooter>
    </div>
  );
}

function ManagerContent({ initialDraft, onOpenChange, onCreated, busy, setBusy }: ManagerProps & {
  busy: boolean; setBusy: (value: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const [store, setStore] = useState(readStore);
  const [view, setView] = useState<View>(initialDraft ? { page: 'new' } : { page: 'list' });
  const [error, setError] = useState('');
  const allowed = isPasswordSavingAllowed();

  useEffect(() => {
    const refresh = () => setStore(readStore());
    const events = ['storage', 'rshell-connections-changed', 'rshell-shared-credentials-changed'];
    events.forEach(event => window.addEventListener(event, refresh));
    return () => events.forEach(event => window.removeEventListener(event, refresh));
  }, []);

  const show = (next: View) => {
    setError('');
    setView(next);
  };
  const back = () => {
    if (initialDraft) onOpenChange(false);
    else show({ page: 'list', id: 'item' in view ? view.item.id : undefined });
  };
  const { credentials, usages } = store ?? { credentials: [], usages: [] };
  const active = view.page === 'list' ? credentials.find(c => c.id === view.id) ?? credentials[0] : undefined;
  const owners = new Map<string, CredentialUsage[]>();
  for (const usage of usages) {
    if (!usage.credentialId) continue;
    const rows = owners.get(usage.credentialId) ?? [];
    rows.push(usage);
    owners.set(usage.credentialId, rows);
  }
  const references = (item: SharedCredential) => owners.get(item.id) ?? [];
  const stale = 'item' in view && !credentials.some(c => c.id === view.item.id && c.updatedAt === view.item.updatedAt);
  const report = (failure: unknown) => setError(failure instanceof Error && failure.message ? failure.message : t('sharedManager.failed'));

  const submit = async (input: Parameters<typeof saveCredential>[0]) => {
    setError('');
    setBusy(true);
    try {
      const saved = await saveCredential(input);
      if (!input.id) onCreated?.(saved);
      if (initialDraft) { onOpenChange(false); return; }
      setStore(readStore());
      if (input.source) show({ page: 'link', item: saved, source: input.source });
      else show({ page: 'list', id: saved.id });
    } catch (failure) { report(failure); }
    finally { setBusy(false); }
  };

  return (
    <DialogContent className="!inset-0 !m-auto !translate-x-0 !translate-y-0 flex h-[min(640px,calc(100dvh-2rem))] max-w-3xl flex-col gap-0 overflow-hidden p-0"
      onPointerDownOutside={e => e.preventDefault()}>
      <DialogHeader className="border-b px-5 py-4 pr-12">
        <DialogTitle className="flex items-center gap-2">
          <KeyRound className="size-4 shrink-0 text-primary" />
          {t(view.page === 'new' ? 'sharedManager.create' : view.page === 'edit' ? 'sharedManager.edit'
            : view.page === 'link' ? 'sharedManager.link' : 'sharedManager.title')}
        </DialogTitle>
        <DialogDescription>{t('sharedManager.description')}</DialogDescription>
      </DialogHeader>
      {(!store || stale || error) && <p role="alert" className="break-words px-5 pt-3 text-sm text-destructive">
        {!store ? t('sharedManager.unavailable') : stale ? t('sharedManager.changed') : error}
      </p>}
      {!allowed && <p className="px-5 pt-3 text-sm text-muted-foreground">{t('sharedManager.disabled')}</p>}
      {store && !stale && <div key={view.page} className="min-h-0 flex-1 overflow-y-auto">
        {view.page === 'list' ? <div className="grid sm:h-full sm:grid-cols-[35%_minmax(0,1fr)] sm:grid-rows-1">
          <nav className="max-h-52 min-w-0 space-y-2 overflow-y-auto border-b bg-sidebar/40 p-3 sm:max-h-none sm:border-r sm:border-b-0"
            aria-label={t('sharedManager.title')}>
            <Button type="button" size="sm" className="w-full" disabled={!allowed} onClick={() => show({ page: 'new' })}>
              <Plus />{t('sharedManager.create')}
            </Button>
            {credentials.map(item => (
              <Button key={item.id} type="button" variant="ghost" onClick={() => show({ page: 'list', id: item.id })}
                aria-pressed={active?.id === item.id}
                className="h-auto w-full justify-start whitespace-normal px-3 py-2 text-left aria-pressed:bg-primary/10 aria-pressed:text-primary">
                <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">
                  {item.name}
                  <span className="block text-xs font-normal text-muted-foreground">{account(item) ?? t('sharedManager.secret')}</span>
                </span>
                <span className="text-xs tabular-nums">{references(item).length}</span>
              </Button>
            ))}
          </nav>
          <div className="min-w-0 space-y-4 p-5 sm:overflow-y-auto">
            {!active ? <p className="text-sm text-muted-foreground">{t('sharedManager.empty')}</p> : <>
              <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                <h3 className="font-semibold">{active.name}</h3>
                <p className="text-sm">{account(active) ?? t('sharedManager.secret')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('sharedManager.updated', { date: new Date(active.updatedAt).toLocaleString(i18n.language) })}
                </p>
                {active.notes && <p className="whitespace-pre-wrap pt-1 text-sm">{active.notes}</p>}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" disabled={!allowed} onClick={() => show({ page: 'edit', item: active })}>
                  <Pencil />{t('common.edit')}
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => show({ page: 'link', item: active })}>
                  <Link2 />{t('sharedManager.link')}
                </Button>
                <Button type="button" size="sm" variant="ghost" className="text-destructive"
                  disabled={!!references(active).length} onClick={() => show({ page: 'delete', item: active })}>
                  <Trash2 />{t('common.delete')}
                </Button>
              </div>
              <References usages={references(active)} />
              {!!references(active).length && <p className="text-xs text-muted-foreground">{t('sharedManager.used')}</p>}
            </>}
          </div>
        </div> : <div className="p-5">
          {allowed && (view.page === 'new' || view.page === 'edit') &&
            <CredentialForm item={view.page === 'edit' ? view.item : undefined} initialDraft={initialDraft}
              usages={usages} busy={busy} onCancel={back} onSubmit={input => void submit(input)} />}
          {view.page === 'delete' && <>
            <p className="mb-4 break-all text-sm">{t('sharedManager.delete', { name: view.item.name })}</p>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={back}>{t('common.cancel')}</Button>
              <Button type="button" variant="destructive" disabled={!!references(view.item).length} onClick={() => {
                try {
                  deleteCredential(view.item.id);
                  setStore(readStore());
                  show({ page: 'list' });
                } catch (failure) { report(failure); }
              }}>{t('common.delete')}</Button>
            </DialogFooter>
          </>}
          {view.page === 'link' && <LinkConnections item={view.item} source={view.source} credentials={credentials} usages={usages}
            onCancel={back} onApply={selected => {
              try {
                bindCredential(view.item.id, selected);
                setStore(readStore());
                back();
              } catch (failure) { report(failure); }
            }} />}
        </div>}
      </div>}
    </DialogContent>
  );
}

export function SharedCredentialManager(props: ManagerProps) {
  const [busy, setBusy] = useState(false);
  if (!props.open) return null;
  return (
    <Dialog open onOpenChange={open => { if (!busy) props.onOpenChange(open); }}>
      <ManagerContent {...props} busy={busy} setBusy={setBusy} />
    </Dialog>
  );
}
