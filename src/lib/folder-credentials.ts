/**
 * Local new-connection suggestions. Keep this outside folder records so
 * importing, exporting or syncing a tree never transports an assignment.
 */
const PREFIX = 'r-shell-folder-credential:';

export function getFolderCredential(folderId: string): string | undefined {
  if (!folderId) return undefined;
  return localStorage.getItem(PREFIX + folderId) || undefined;
}

export function setFolderCredential(folderId: string, credentialId?: string): void {
  if (!folderId) return;
  if (credentialId) localStorage.setItem(PREFIX + folderId, credentialId);
  else localStorage.removeItem(PREFIX + folderId);
  window.dispatchEvent(new Event('rshell-connections-changed'));
}

/** Preferences for removed folders have no owner. Never let a cleanup
 * failure turn a successful folder deletion into a failed operation. */
export function removeFolderCredentials(folderIds: string[]) {
  for (const id of folderIds) {
    try { localStorage.removeItem(PREFIX + id); } catch { /* orphan ids are ignored */ }
  }
}
