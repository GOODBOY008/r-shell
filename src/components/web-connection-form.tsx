import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink, Globe } from 'lucide-react';
import { ConnectionStorageManager, type ConnectionData } from '@/lib/connection-storage';
import { parseTagInput } from '@/lib/snippet-storage';
import { parseWebUrl, webConnectionFields } from '@/lib/web-connection';
import { Button } from '@/components/ui/button';
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';

interface WebConnectionFormProps {
  entry?: ConnectionData;
  initial?: Pick<ConnectionData, 'name' | 'folder' | 'notes'>;
  protocolPicker?: ReactNode;
  onClose: () => void;
  onWebSaved?: (id: string, url: string) => void;
  onOpenWeb?: (id: string, url: string) => void;
}

function formValues(row: ConnectionData) {
  return JSON.stringify([row.protocol, row.web, row.name, row.folder, row.notes, row.favorite, row.tags]);
}

function previewUrl(value: string) {
  try { return parseWebUrl(value); } catch { return undefined; }
}

export function WebConnectionForm(props: WebConnectionFormProps) {
  const { t } = useTranslation();
  const entry = props.entry;
  // Locally damaged or newer records can still appear in the tree. Allow
  // correcting a bad address, but never turn a missing or unknown route into direct.
  if (entry && (
    entry.protocol !== 'WEB' || entry.web?.route?.kind !== 'direct'
    || Object.keys(entry.web.route).length !== 1
    || Object.keys(entry.web).some(k => k !== 'url' && k !== 'route')
    || [entry.name, entry.web.url, entry.notes, entry.folder].some(v => v !== undefined && typeof v !== 'string')
    || (entry.tags !== undefined && (!Array.isArray(entry.tags) || entry.tags.some(v => typeof v !== 'string')))
    || (entry.favorite !== undefined && typeof entry.favorite !== 'boolean')
  )) {
    return (
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('webConnection.form.edit')}</DialogTitle>
          <DialogDescription role="alert">{t('webConnection.form.unsupported')}</DialogDescription>
        </DialogHeader>
        <DialogFooter><Button onClick={props.onClose}>{t('common.close')}</Button></DialogFooter>
      </DialogContent>
    );
  }
  return <EditableWebConnection {...props} />;
}

function EditableWebConnection({
  entry, initial, protocolPicker, onClose, onWebSaved, onOpenWeb,
}: WebConnectionFormProps) {
  const { t } = useTranslation();
  const [original] = useState(entry);
  const [name, setName] = useState(original?.name ?? initial?.name ?? '');
  const [address, setAddress] = useState(original?.web?.url ?? '');
  const [folder, setFolder] = useState(original?.folder ?? initial?.folder ?? 'All Connections');
  const [notes, setNotes] = useState(original?.notes ?? initial?.notes ?? '');
  const [favorite, setFavorite] = useState(original?.favorite ?? false);
  const [tags, setTags] = useState(original?.tags?.join(', ') ?? '');
  const [error, setError] = useState('');
  const [folders] = useState(() => [
    'All Connections',
    ...ConnectionStorageManager.getValidFolders().map(f => f.path).filter(p => p !== 'All Connections').sort(),
  ]);
  const url = previewUrl(address);
  const valid = !!name.trim() && !!url;

  function save(open: boolean) {
    if (!valid) return;
    let saved: ConnectionData | null;
    try {
      if (original) {
        const latest = ConnectionStorageManager.getConnection(original.id);
        if (latest?.protocol !== 'WEB' || formValues(latest) !== formValues(original)) {
          setError(t('webConnection.form.changed'));
          return;
        }
      }
      if (folder !== 'All Connections' && !ConnectionStorageManager.getValidFolders().some(f => f.path === folder)) {
        setError(t('webConnection.form.missingFolder'));
        return;
      }
      // Project only Web fields. Never carry over a session draft or folder credentials.
      const row = {
        ...webConnectionFields(url.href), name: name.trim(), folder, notes, favorite,
        tags: tags === original?.tags?.join(', ') ? original.tags : parseTagInput(tags.replace(/[，،]/g, ',')),
      };
      saved = original
        ? ConnectionStorageManager.updateConnection(original.id, row)
        : ConnectionStorageManager.saveConnection(row);
      // Guarded storage can refuse writes, e.g. while the store is corrupt.
      const stored = saved && ConnectionStorageManager.getConnection(saved.id);
      if (!saved || !stored || stored.web?.url !== url.href || formValues(stored) !== formValues(saved)) {
        setError(t('webConnection.form.saveFailed'));
        return;
      }
    } catch {
      setError(t('webConnection.form.saveFailed'));
      return;
    }
    // Editing a title or tags alone must not approve an imported address.
    if (!original || previewUrl(original.web?.url ?? '')?.href !== url.href) onWebSaved?.(saved.id, url.href);
    onClose();
    if (open) onOpenWeb?.(saved.id, url.href);
  }

  return (
    <DialogContent className="inset-0! m-auto! translate-x-0! translate-y-0! max-w-2xl h-[min(620px,calc(100dvh-2rem))] flex flex-col overflow-hidden p-0 gap-0">
      <DialogHeader className="px-5 py-4 pr-14 border-b bg-sidebar/50 text-start">
        <div className="flex items-start gap-3">
          <div className="p-2 bg-primary/10 rounded-lg"><Globe className="size-5 text-primary" /></div>
          <div className="min-w-0">
            <DialogTitle>{t(original ? 'webConnection.form.edit' : 'webConnection.form.new')}</DialogTitle>
            <DialogDescription className="mt-1">{t('webConnection.form.hint')}</DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <div className="min-h-0 flex-1 overflow-y-auto space-y-4 p-5">
        <div className={protocolPicker ? "grid gap-4 sm:grid-cols-2" : undefined}>
          <div className="space-y-2">
            <Label htmlFor="connection-name">{t('connectionDialog.label.connectionName')}</Label>
            <Input id="connection-name" value={name} onChange={e => setName(e.target.value)}
              placeholder={t('connectionDialog.placeholder.connectionName')} required />
          </div>
          {protocolPicker}
        </div>
        <div className="space-y-2">
          <Label htmlFor="web-url">{t('webConnection.form.address')}</Label>
          <Input id="web-url" dir="ltr" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://pve1.lan:8006/"
            value={address} onChange={e => setAddress(e.target.value)} required
            aria-invalid={!!address && !url} aria-describedby="web-address-help" />
          <div id="web-address-help" className="text-xs text-muted-foreground space-y-1">
            {address && !url && <p role="alert" className="text-destructive">{t('webConnection.form.invalid')}</p>}
            {url && <p className="break-all">{t('webConnection.form.destination')} <bdi dir="ltr" className="font-mono text-foreground">{url.origin}</bdi></p>}
            <p>{t('webConnection.form.publicAddress')}</p>
          </div>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2 min-w-0">
            <Label htmlFor="web-folder">{t('connectionDialog.selectFolder')}</Label>
            <Select value={folder} onValueChange={setFolder}>
              <SelectTrigger id="web-folder"><SelectValue /></SelectTrigger>
              <SelectContent>
                {folders.map(path => <SelectItem key={path} value={path}>
                  {path === 'All Connections' ? t('connectionDialog.allConnections') : path}
                </SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="web-tags">{t('webConnection.form.tags')}</Label>
            <Input id="web-tags" placeholder={t('webConnection.form.tagsHint')} value={tags} onChange={e => setTags(e.target.value)} />
          </div>
        </div>
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="notes">{t('connectionDialog.label.notes')}</Label>
            <div className="flex items-center gap-2">
              <Switch id="web-favorite" checked={favorite} onCheckedChange={setFavorite} />
              <Label htmlFor="web-favorite">{t('webConnection.form.favorite')}</Label>
            </div>
          </div>
          <Textarea id="notes" className="sm:min-h-32" value={notes} onChange={e => setNotes(e.target.value)} />
        </div>
      </div>
      {error && <p role="alert" className="px-5 pb-3 text-sm text-destructive">{error}</p>}
      <DialogFooter className="p-4 border-t bg-sidebar/50">
        <Button variant="ghost" onClick={onClose}>{t('connectionDialog.button.cancel')}</Button>
        <Button variant="outline" disabled={!valid} onClick={() => save(false)}>{t('connectionDialog.button.save')}</Button>
        <Button disabled={!valid} onClick={() => save(true)}>
          <ExternalLink />{t('webConnection.form.saveOpen')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
