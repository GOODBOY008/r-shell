import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { ConnectionStorageManager } from './connection-storage';
import { beginConnect, endConnect } from './connect-guard';
import { normalizeWebConnection } from './web-connection';
import { notify } from './notifications';

interface Destination { id: string; url: string }

export function savedWebAddress(id: string): string | undefined {
  const row = ConnectionStorageManager.getConnection(id);
  if (!row || row.protocol !== 'WEB') return;
  try { return normalizeWebConnection(row).web?.url; } catch { return; }
}

// Consent is device-local and bound to the entire destination, including its
// path. A backup, another device or a renamed entry cannot grant it.
async function fingerprint(url: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

const approvalKey = (id: string) => 'r-shell-web-approved:' + id;
const pendingSaves = new Map<string, Promise<void>>();

export function rememberWebAddress(id: string, url: string): void {
  const write = fingerprint(url).then(hash => {
    if (savedWebAddress(id) === url) localStorage.setItem(approvalKey(id), hash);
  }).catch(() => { /* An unavailable device store means asking again. */ });
  pendingSaves.set(id, write);
  void write.then(() => { if (pendingSaves.get(id) === write) pendingSaves.delete(id); });
}

async function approved(id: string, url: string): Promise<boolean> {
  try {
    await pendingSaves.get(id);
    const hash = localStorage.getItem(approvalKey(id));
    return !!hash && hash === await fingerprint(url);
  } catch { return false; }
}

export function useWebLauncher() {
  const { t } = useTranslation();
  const [prompt, setPrompt] = useState<Destination | null>(null);
  const [remember, setRemember] = useState(false);

  const launch = useCallback(async (id: string, expected?: string, consent?: 'once' | 'remember') => {
    // Quick Connect has its own session lock. Share this one across all
    // browser entry points, including sidebar, menu and Save & Open.
    const key = 'web:' + id;
    if (!beginConnect(key)) return;
    try {
      const url = savedWebAddress(id);
      if (!url) return notify.error(t('webConnection.launch.invalid'));
      if (expected !== undefined && url !== expected) return notify.error(t('webConnection.launch.changed'));
      if (!consent && !await approved(id, url)) {
        setRemember(false);
        setPrompt(current => current ?? { id, url });
        return;
      }
      if (savedWebAddress(id) !== url) return notify.error(t('webConnection.launch.changed'));
      try {
        await openUrl(url);
      } catch {
        // Native errors may include the full URL.
        return notify.error(t('webConnection.launch.failed'));
      }
      if (savedWebAddress(id) !== url) return;
      if (consent === 'remember') rememberWebAddress(id, url);
      // A quota error in local history cannot undo a successful launch.
      try { ConnectionStorageManager.updateLastConnected(id); } catch { /* Best effort. */ }
    } finally { endConnect(key); }
  }, [t]);

  const openWeb = useCallback((id: string, expected?: string) => {
    void launch(id, expected);
  }, [launch]);

  const origin = prompt ? new URL(prompt.url).origin : '';
  const confirmation = prompt && (
    <AlertDialog open onOpenChange={open => { if (!open) setPrompt(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('webConnection.launch.title')}</AlertDialogTitle>
          <AlertDialogDescription>{t('webConnection.launch.hint')}</AlertDialogDescription>
        </AlertDialogHeader>
        <bdi dir="ltr" className="block max-h-[40vh] min-w-0 overflow-y-auto break-all rounded-md bg-muted p-3 font-mono text-sm select-text">
          <strong>{origin}</strong>{prompt.url.slice(origin.length)}
        </bdi>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={remember} onCheckedChange={value => setRemember(value === true)} />
          {t('webConnection.launch.remember')}
        </label>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('webConnection.launch.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={() => { void launch(prompt.id, prompt.url, remember ? 'remember' : 'once'); }}>
            {t('webConnection.launch.open')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  return { openWeb, confirmation };
}
