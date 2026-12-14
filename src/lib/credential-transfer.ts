/** A shared credential ID is authority to use a local secret. Never accept
 * such IDs from unauthenticated JSON, including the standalone importers. */
export const CREDENTIAL_LINKS = {
  credentialId: 'password',
  proxyCredentialId: 'proxyPassword',
  tunnelCredentialId: 'tunnelPassword',
  vncCredentialId: 'vncPassword',
  sudoCredentialId: 'sudoPassword',
} as const;
export const LINK_FIELDS = Object.keys(CREDENTIAL_LINKS) as (keyof typeof CREDENTIAL_LINKS)[];

/** Apply a per-backup remapping only to known links. Missing credentials
 * require interactive input instead of attempting an empty login. */
export function transferLinks<T extends object>(source: T, ids?: ReadonlyMap<string, string>, hop = false): T {
  const copy = { ...source } as Record<string, unknown>;
  for (const field of LINK_FIELDS) {
    const oldId = copy[field];
    if (oldId === undefined) continue;
    if (ids && oldId !== '?') {
      const id = typeof oldId === 'string' && ids.get(oldId);
      if (!id) throw new Error('Invalid credential reference');
      copy[field] = id;
    } else {
      // '?' cannot match a vault ID. An unbound intermediary must not silently
      // downgrade to an unauthenticated proxy or an empty jump-host password.
      if (hop || field === 'proxyCredentialId' || field === 'tunnelCredentialId') copy[field] = '?';
      else {
        delete copy[field];
        if (field === 'credentialId' || field === 'vncCredentialId') copy.askForPassword = true;
      }
    }
  }
  if (Array.isArray(copy.jumpHosts)) {
    copy.jumpHosts = copy.jumpHosts.map((hop: object) => transferLinks(hop, ids, true));
  }
  return copy as T;
}
