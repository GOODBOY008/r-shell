import { invoke } from '@tauri-apps/api/core';
import type { ConnectionData } from './connection-storage';
import { displayCredentials } from './credential-links';

interface Profile {
  fingerprint: string | undefined;
  revision: string;
  pending?: Promise<boolean>;
}
const profiles = new Map<string, Profile>();
const sources = new WeakMap<object, string>();
export const SSH_READY_EVENT = 'rshell-ssh-session-ready';

export function loginRevision(id: string) {
  return profiles.get(id)?.revision;
}

// Capture before any asynchronous credential resolution. A mid-read edit
// must not give the old credentials the new profile's authorization.
export function captureLoginRevision(source: object & { id?: unknown }) {
  const revision = typeof source.id === 'string' && loginRevision(source.id);
  if (revision) sources.set(source, revision);
}

export function loginProfile(source: object) {
  if (!('id' in source) || typeof source.id !== 'string') return {};
  const revision = sources.get(source) ?? loginRevision(source.id);
  return revision ? { saved_connection_id: source.id, login_revision: revision } : {};
}

export async function revisionIsCurrent(id: string, revision?: string) {
  const profile = profiles.get(id);
  if (!profile || profile.revision !== revision || !profile.fingerprint) return false;
  if (profile.pending && !(await profile.pending)) return false;
  return profiles.get(id) === profile;
}

const events = ['storage', 'rshell-connections-changed', 'rshell-shared-credentials-changed'];

// Main webview only. Revisions live for this page's lifetime. The native
// registry discards outstanding permissions when this webview is replaced.
export function watchLoginRevisions(read: () => ConnectionData[]) {
  const refresh = () => {
    const credentials = new Map(displayCredentials().map(item => [item.id, [item.username, item.password]]));
    const current = new Map<string, string>();
    for (const row of read()) {
      if (row?.protocol !== 'SSH' && row?.protocol !== 'SFTP') continue;
      const { lastConnected: _time, name: _name, ...config } = row;
      const refs = [row.credentialId, row.proxyCredentialId, row.tunnelCredentialId,
        ...(row.jumpHosts ?? []).map(h => h.credentialId)];
      current.set(row.id, JSON.stringify([config, refs.map(id => id && credentials.get(id))]));
    }
    for (const id of new Set([...profiles.keys(), ...current.keys()])) {
      const fingerprint = current.get(id);
      const previous = profiles.get(id);
      if (previous?.fingerprint === fingerprint) continue;
      const revision = crypto.randomUUID();
      const profile: Profile = { fingerprint, revision };
      profiles.set(id, profile);
      if (!previous) continue;
      // Serialize invalidations per profile. A failed notification must
      // prevent a new request from being launched with stale privileges.
      const invalidate = () => invoke('ssh_invalidate_login_policy', { savedConnectionId: id, revision })
        .then(() => true, () => false);
      profile.pending = previous.pending ? previous.pending.then(invalidate) : invalidate();
    }
  };
  refresh();
  for (const event of events) window.addEventListener(event, refresh);
  return () => {
    for (const event of events) window.removeEventListener(event, refresh);
    profiles.clear();
  };
}
