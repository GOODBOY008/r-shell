import { loginPolicyRelaxations, type LoginPolicyChange } from './login-policy-review';
import type { ConnectionData } from './connection-storage';
import type { OpenSshSnapshot, SshJumpHost } from './ssh-options';
import type en from '@/locales/en.json';

export class SshImportError extends Error {
  constructor(
    readonly code:
      | 'corruptStorage'
      | 'missingFolder'
      | 'sourceErrors'
      | 'invalidHost'
      | 'ambiguousSource'
  ) {
    super(code);
    this.name = 'SshImportError';
  }
}

export interface SshImportDiagnosticReason {
  code: keyof typeof en.openSsh.diagnostic;
  params?: Record<string, string | number>;
}
export function isSshImportDiagnosticReason(value: unknown): value is SshImportDiagnosticReason {
  return (
    typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string'
  );
}
export interface SshImportDiagnostic extends SshImportDiagnosticReason {
  severity: 'warning' | 'error';
  file: string;
  line: number;
  option: string;
}
export interface SshImportEntry {
  alias: string;
  config: OpenSshSnapshot;
  diagnostics: SshImportDiagnostic[];
  importable: boolean;
}
export interface SshImportPreview {
  sourcePath: string;
  entries: SshImportEntry[];
  diagnostics: SshImportDiagnostic[];
}
export const SSH_IMPORT_FIELDS = [
  'host',
  'port',
  'username',
  'authMethod',
  'identityFiles',
  'identityAgent',
  'identitiesOnly',
  'requireKnownHostKey',
  'connectTimeout',
  'compression',
  'keepAlive',
  'keepAliveInterval',
  'serverAliveCountMax',
  'jumpHosts',
] as const;
export type SshImportField = (typeof SSH_IMPORT_FIELDS)[number];
export interface ImportChange {
  field: SshImportField;
  previous: unknown;
  current: unknown;
  incoming: unknown;
  conflict: boolean;
}
export interface ImportComparison {
  status: 'new' | 'unchanged' | 'changed' | 'conflict' | 'ambiguous';
  existing?: ConnectionData;
  changes: ImportChange[];
}
export interface ImportSelection {
  alias: string;
  useSource?: SshImportField[];
  /** Set only by the review dialog for the exact selected import. */
  loginConsent?: string;
}

export class SshImportPolicyReview extends Error {
  constructor(readonly changes: LoginPolicyChange[], readonly consent: string) {
    super('SSH login policy review required');
  }
}

// Explicit projection prevents secrets and application metadata from ever
// entering source snapshots, including nested jump-host credentials.
function endpointSnapshot(value: Partial<SshJumpHost>): Partial<SshJumpHost> {
  return Object.fromEntries(
    SSH_IMPORT_FIELDS.filter((k) => k !== 'jumpHosts')
      .filter((k) => value[k] !== undefined)
      .map((k) => [k, value[k]])
  );
}
function hopSnapshot(hop: SshJumpHost): SshJumpHost {
  return {
    ...endpointSnapshot(hop),
    ...(hop.addressFamily !== undefined && { addressFamily: hop.addressFamily }),
  } as SshJumpHost;
}
export function importSnapshot(config: OpenSshSnapshot): OpenSshSnapshot {
  return {
    ...endpointSnapshot(config),
    jumpHosts: (config.jumpHosts ?? []).map(hopSnapshot),
  } as OpenSshSnapshot;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)])
    );
  return value;
}
const equal = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
function currentField(connection: ConnectionData, field: SshImportField): unknown {
  if (field === 'jumpHosts') return connection.jumpHosts?.map(hopSnapshot) ?? [];
  return connection[field];
}

export function compareSshImport(
  sourcePath: string,
  entry: SshImportEntry,
  connections: ConnectionData[]
): ImportComparison {
  const matches = connections.filter(
    (c) => c.sshConfigSource?.path === sourcePath && c.sshConfigSource.alias === entry.alias
  );
  if (matches.length > 1) return { status: 'ambiguous', changes: [] };
  const existing = matches[0];
  if (!existing) return { status: 'new', changes: [] };
  // A legacy/public archive can carry additional fields in a snapshot.
  // Re-project it before comparing or rendering nested values in the diff.
  const base = importSnapshot(existing.sshConfigSource!.snapshot);
  const incoming = importSnapshot(entry.config);
  const changes = SSH_IMPORT_FIELDS.filter(
    (field) =>
      !equal(base[field], incoming[field]) && !equal(currentField(existing, field), incoming[field])
  ).map((field) => ({
    field,
    previous: base[field],
    current: currentField(existing, field),
    incoming: incoming[field],
    conflict: !equal(currentField(existing, field), base[field]),
  }));
  return {
    existing,
    changes,
    status: changes.some((c) => c.conflict) ? 'conflict' : changes.length ? 'changed' : 'unchanged',
  };
}

type Endpoint = Pick<ConnectionData, 'host' | 'port' | 'username' | 'authMethod' | 'loginPolicy'>
  & Pick<SshJumpHost, 'addressFamily'>;
const sameAccount = (left: Endpoint | undefined, right: Endpoint) =>
  !!left && left.host === right.host && left.port === right.port &&
  left.username === right.username && left.authMethod === right.authMethod &&
  left.addressFamily === right.addressFamily;

function activeHops(row: ConnectionData): SshJumpHost[] {
  if (row.jumpHosts !== undefined) return row.jumpHosts;
  if (!row.tunnelEnabled) return [];
  return [{
    host: row.tunnelHost ?? '', port: row.tunnelPort ?? 22, username: row.tunnelUsername ?? '',
    authMethod: row.tunnelAuthMethod ?? 'password', loginPolicy: row.tunnelLoginPolicy,
    credentialId: row.tunnelCredentialId, password: row.tunnelPassword, passphrase: row.tunnelPassphrase,
    managedKeyId: row.tunnelManagedKeyId, privateKeyPath: row.tunnelKeyPath,
  }];
}

// A policy belongs to the account and the path that reaches it. Preserve a
// matching prefix across tuning changes, never search a reordered list for
// a grant. Repeated visits to the same account can have different policies.
function preserveHopSettings(next: SshJumpHost[], previous: SshJumpHost[]): SshJumpHost[] {
  let samePath = true;
  return next.map((hop, index) => {
    const prior = previous[index];
    samePath = samePath && sameAccount(prior, hop);
    const old = samePath ? prior : previous.find(h => sameAccount(h, hop));
    return {
      ...hop,
      ...(samePath && prior.loginPolicy && { loginPolicy: prior.loginPolicy }),
      ...(old?.preferAgentRsaSha512 && old.identityAgent === hop.identityAgent && { preferAgentRsaSha512: true }),
      ...(old?.credentialId && { credentialId: old.credentialId }),
      ...(old?.password !== undefined ? { password: old.password } : {}),
      ...(old?.passphrase !== undefined ? { passphrase: old.passphrase } : {}),
      ...(old?.managedKeyId && { managedKeyId: old.managedKeyId }),
      ...(old?.privateKeyPath !== undefined ? { privateKeyPath: old.privateKeyPath } : {}),
    };
  });
}

// Only public routing fields enter the review token. Include both sides
// so an approval cannot move to a new account, path or conflict choice.
function policyRoute(connection: ConnectionData) {
  const endpoint = (node: Endpoint) => [node.host, node.port, node.username, node.authMethod, node.loginPolicy, node.addressFamily];
  return [connection.id, endpoint(connection), connection.terminalOnly,
    connection.jumpHosts?.map(endpoint), connection.tunnelEnabled, connection.tunnelHost,
    connection.tunnelPort, connection.tunnelUsername, connection.tunnelAuthMethod, connection.tunnelLoginPolicy];
}

/** Pure preparation; the storage manager commits this array with one write. */
export function mergeSshImport(
  connections: ConnectionData[],
  preview: SshImportPreview,
  selections: ImportSelection[],
  folder: string
): ConnectionData[] {
  if (preview.diagnostics.some((d) => d.severity === 'error'))
    throw new SshImportError('sourceErrors');
  const result = [...connections];
  const changes: LoginPolicyChange[] = [];
  const reviewedRoutes: ReturnType<typeof policyRoute>[][] = [];
  for (const selection of selections) {
    const entry = preview.entries.find((e) => e.alias === selection.alias);
    if (!entry?.importable) throw new SshImportError('invalidHost');
    const comparison = compareSshImport(preview.sourcePath, entry, result);
    if (comparison.status === 'ambiguous') throw new SshImportError('ambiguousSource');
    const snapshot = importSnapshot(entry.config);
    const source = { path: preview.sourcePath, alias: entry.alias, snapshot };
    if (!comparison.existing) {
      result.push({
        // Keep editable hops independent of the source snapshot.
        ...structuredClone(snapshot),
        id: crypto.randomUUID(),
        name: entry.alias,
        protocol: 'SSH',
        folder,
        createdAt: new Date().toISOString(),
        sshConfigSource: source,
      });
      continue;
    }
    const existing = comparison.existing;
    const updated = { ...existing, sshConfigSource: source };
    const previous = activeHops(existing);
    for (const change of comparison.changes) {
      if (change.conflict && !selection.useSource?.includes(change.field)) continue;
      if (updated.forwardRules && ['host', 'port', 'username', 'jumpHosts'].includes(change.field)) {
        // Re-import can point the alias at a different SSH server.
        updated.forwardRules = updated.forwardRules.map(rule => ({ ...rule, startOnConnect: false }));
      }
      // An updated alias cannot transfer a reusable login to a new host.
      if (['host', 'port', 'username', 'authMethod'].includes(change.field)) {
        if (updated.credentialId) {
          delete updated.credentialId;
          delete updated.password;
          updated.askForPassword = true;
        }
        delete updated.sudoCredentialId;
      }
      if (change.field === 'jumpHosts') {
        updated.jumpHosts = preserveHopSettings(snapshot.jumpHosts, previous);
        if (!existing.jumpHosts && existing.tunnelEnabled) {
          updated.tunnelEnabled = false;
          delete updated.tunnelLoginPolicy;
        }
      } else if (change.incoming === undefined) delete updated[change.field];
      else Object.assign(updated, { [change.field]: change.incoming });
    }
    // Apply the chosen conflicts first. The same final host reached through
    // a different jump is a different route, even if its account is unchanged.
    const next = activeHops(updated);
    if (!sameAccount(existing, updated) || previous.length !== next.length ||
        next.some((hop, index) => !sameAccount(previous[index], hop))) {
      delete updated.loginPolicy;
    }
    if (updated.authMethod !== 'password') delete updated.askForPassword;
    const removed = loginPolicyRelaxations(existing, updated);
    if (removed.length) {
      changes.push(...removed);
      reviewedRoutes.push([policyRoute(existing), policyRoute(updated)]);
    }
    result[result.findIndex((c) => c.id === existing.id)] = updated;
  }
  if (changes.length) {
    const choices = selections.map(({ alias, useSource }) => [alias, useSource]);
    const consent = JSON.stringify([preview.sourcePath, choices, reviewedRoutes]);
    if (!selections.every(selection => selection.loginConsent === consent)) {
      throw new SshImportPolicyReview(changes, consent);
    }
  }
  return result;
}
