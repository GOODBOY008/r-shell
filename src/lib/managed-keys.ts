import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useState } from 'react';
import i18n from './i18n';
import type { SshExtendedOptions } from './ssh-options';

export interface ManagedKeyInfo {
  id: string;
  algorithm: string;
  encrypted: boolean;
}

export interface ManagedKey extends ManagedKeyInfo {
  name: string;
  portable: boolean;
  hasPassphrase: boolean;
  pendingWithdrawal: boolean;
}

export function managedKeyError(error: unknown): string {
  switch (String(error)) {
    case 'MANAGED_KEY_LOCKED': return i18n.t('managedKeys.locked');
    case 'MANAGED_KEY_BAD_PASSPHRASE': return i18n.t('openSsh.unlock.incorrect');
    case 'MANAGED_KEY_FILE': return i18n.t('managedKeys.fileUnavailable');
    case 'MANAGED_KEY_NAME': return i18n.t('managedKeys.nameInvalid');
    case 'MANAGED_KEY_TOO_LARGE': return i18n.t('managedKeys.tooLarge');
    case 'MANAGED_KEY_INVALID': return i18n.t('managedKeys.invalid');
    case 'MANAGED_KEY_MISMATCH': return i18n.t('managedKeys.mismatch');
    default: return i18n.t('managedKeys.failed');
  }
}

export function useManagedKeys() {
  const [keys, setKeys] = useState<ManagedKey[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let revision = 0;
    const refresh = async () => {
      const requested = ++revision;
      try {
        const result = await invoke<ManagedKey[]>('managed_key_list');
        if (active && revision === requested) {
          setKeys(Array.isArray(result) ? result : undefined);
          setFailed(false);
        }
      } catch { if (active && revision === requested) setFailed(true); }
    };
    // Register first and reload after subscription so a concurrent import is visible.
    const onChange = () => { void refresh(); };
    const subscribed = listen('managed-keys-changed', onChange);
    void subscribed.then(() => { if (active) void refresh(); }).catch(() => {});
    void refresh();
    window.addEventListener('rshell-managed-keys-changed', onChange);
    return () => {
      active = false;
      window.removeEventListener('rshell-managed-keys-changed', onChange);
      void subscribed.then(unlisten => unlisten()).catch(() => {});
    };
  }, []);
  return { keys, failed };
}

interface Owner extends SshExtendedOptions { name: string }

export function managedKeyReferences(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  function add(id: string | undefined, owner: string) {
    if (!id) return;
    const references = found.get(id);
    if (references) references.push(owner);
    else found.set(id, [owner]);
  }
  // Refuse to delete if either index cannot be read: a corrupt index can otherwise
  // appear identical to an empty one through the connection/profile getters.
  for (const [storageKey, kind] of [
    ['r-shell-connections', 'connection'], ['r-shell-connection-profiles', 'profile'],
  ] as const) {
    const raw = localStorage.getItem(storageKey);
    if (raw === null) continue;
    const owners: unknown = JSON.parse(raw);
    if (!Array.isArray(owners)) throw new Error('Invalid reference list');
    for (const owner of owners as Owner[]) {
      if (!owner || typeof owner.name !== 'string') throw new Error('Invalid reference');
      const name = kind === 'profile' ? i18n.t('managedKeys.profile', { name: owner.name }) : owner.name;
      add(owner.managedKeyId, name);
      if (owner.tunnelManagedKeyId) add(owner.tunnelManagedKeyId, i18n.t('managedKeys.tunnel', { name }));
      owner.jumpHosts?.forEach((hop, index) => {
        if (hop.managedKeyId) add(hop.managedKeyId, i18n.t('managedKeys.hop', { name, hop: index + 1 }));
      });
    }
  }
  return found;
}
