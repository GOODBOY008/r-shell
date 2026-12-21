/** Mirror config_sync::model::record_version. v4 first carried Web, Serial
 * and explicit RDP audio. A Mac login must never reach an older client that
 * could use its system password for classic VNC authentication. */
export function minimumConnectionVersion(value: unknown): 1 | 4 | 5 | 6 {
  if (!value || typeof value !== 'object') return 1;
  const row = value as Record<string, unknown>;
  if (row.loginPolicy !== undefined || row.tunnelLoginPolicy !== undefined ||
      (Array.isArray(row.jumpHosts) && row.jumpHosts.some((hop: PolicyFields) => hop?.loginPolicy !== undefined))) return 6;
  if (row.vncAuth !== undefined) return 5;
  if (row.protocol === 'WEB' || row.protocol === 'Serial' ||
      row.serialDevice !== undefined || row.baudRate !== undefined || row.rdpAudio !== undefined) return 4;
  return 1;
}

type VncFields = {
  protocol?: unknown;
  vncAuth?: unknown;
  credentialId?: unknown;
  vncCredentialId?: unknown;
  jumpHosts?: unknown;
};

/** Sync keeps shared links in a separate credential record. */
export function validVncFields(row: VncFields, links: VncFields = row): boolean {
  if (row.vncAuth !== undefined && (row.protocol !== 'VNC' || row.vncAuth !== 'macos')) return false;
  if (Array.isArray(row.jumpHosts) && row.jumpHosts.some((hop: VncFields) => hop?.vncAuth !== undefined)) return false;
  if (row.protocol !== 'VNC') return true;
  return row.vncAuth === 'macos' ? links.vncCredentialId === undefined : links.credentialId === undefined;
}

// Older development builds did write Serial and audio into legacy archives.
// Mac authentication has always required a versioned v5 envelope.
export function validateArchivedVnc(row: VncFields, version: number): void {
  if ((version < 5 && row.vncAuth !== undefined) || !validVncFields(row)) {
    throw new Error('Invalid VNC authentication settings');
  }
}

type PolicyFields = { loginPolicy?: unknown; tunnelLoginPolicy?: unknown; jumpHosts?: unknown };

export function validLoginPolicies(row: PolicyFields): boolean {
  const valid = (value: unknown) => value === undefined || value === 'manual' || value === 'auto';
  return !!row && typeof row === 'object' && !Array.isArray(row) && valid(row.loginPolicy) && valid(row.tunnelLoginPolicy) &&
    (row.jumpHosts === undefined || (Array.isArray(row.jumpHosts) &&
      row.jumpHosts.every((hop: PolicyFields) => hop && typeof hop === 'object' && !Array.isArray(hop) && valid(hop.loginPolicy)
        && hop.tunnelLoginPolicy === undefined && hop.jumpHosts === undefined)));
}

export function validateArchivedPolicy(row: PolicyFields, version: number): void {
  if (!validLoginPolicies(row) || (version < 6 && minimumConnectionVersion(row) === 6)) {
    throw new Error('Invalid SSH login policy or unsupported archive version');
  }
}
