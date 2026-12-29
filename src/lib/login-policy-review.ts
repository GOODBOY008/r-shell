import { validLoginPolicies } from './connection-format';
import { allowsBackgroundLogin, type LoginPolicy } from './login-policy';

interface Endpoint {
  username?: string;
  host?: string;
  port?: number;
  authMethod?: string;
  loginPolicy?: LoginPolicy;
}

interface Route extends Endpoint {
  id?: string;
  name?: string;
  protocol?: string;
  terminalOnly?: boolean;
  tunnelEnabled?: boolean;
  tunnelHost?: string;
  tunnelPort?: number;
  tunnelUsername?: string;
  tunnelAuthMethod?: string;
  tunnelLoginPolicy?: LoginPolicy;
  jumpHosts?: Endpoint[];
}

export interface LoginPolicyChange {
  endpoint: string;
  effect: 'auto' | 'default' | 'removed';
  owner?: string;
  destination?: string;
  backgroundAllowed: boolean;
}

function account(row: Endpoint): string {
  return [row.username && `${row.username}@`, row.host, row.port && `:${row.port}`].join('');
}

function nodes(route?: Route) {
  // Conflict previews can contain a malformed unselected side. Reject it at
  // apply time without crashing review of the other side.
  if (!route || !validLoginPolicies(route) || (route.protocol && !['SSH', 'SFTP'].includes(route.protocol))) return [];
  const node = (value: Endpoint, target: boolean) => {
    const manual = !allowsBackgroundLogin({
      protocol: target ? route.protocol : 'SSH',
      terminalOnly: target && route.terminalOnly,
      authMethod: value.authMethod, loginPolicy: value.loginPolicy,
    });
    return {
      key: JSON.stringify([target, value.host, value.port, value.username]),
      endpoint: account(value), manual, policy: target && route.protocol === 'SFTP' ? undefined : value.loginPolicy,
    };
  };
  const hops = route.jumpHosts ?? (route.tunnelEnabled ? [{
    host: route.tunnelHost, port: route.tunnelPort ?? 22, username: route.tunnelUsername,
    authMethod: route.tunnelAuthMethod, loginPolicy: route.tunnelLoginPolicy,
  }] : []);
  return [node(route, true), ...hops.map(hop => node(hop, false))];
}

/** Compare by role and account, never array position. Consume a matching manual
 * hop only once and match explicit requirements before restrictive defaults.
 * Mirrors config_sync/login_policy.rs, including old single-hop tunnels. */
export function loginPolicyRelaxations(before: unknown, after: unknown): LoginPolicyChange[] {
  const previous = before as Route | undefined;
  const candidate = after as Route | undefined;
  const restrictions = nodes(previous).filter(n => n.manual)
    .sort((a, b) => Number(b.policy === 'manual') - Number(a.policy === 'manual'));
  if (!restrictions.length) return [];
  const remaining = nodes(candidate);
  const backgroundAllowed = !!candidate && candidate.protocol !== 'WEB' && !remaining.some(n => n.manual);
  const changes: LoginPolicyChange[] = [];
  for (const prior of restrictions) {
    const index = remaining.findIndex(n => n.key === prior.key && n.manual &&
      (prior.policy !== 'manual' || n.policy === 'manual'));
    if (index >= 0) {
      remaining.splice(index, 1);
      continue;
    }
    const next = remaining.find(n => n.key === prior.key);
    changes.push({
      owner: previous?.name, endpoint: prior.endpoint,
      effect: next ? next.policy === 'auto' ? 'auto' : 'default' : 'removed',
      destination: candidate && account(candidate),
      backgroundAllowed,
    });
  }
  return changes;
}

/** Archive imports allocate fresh IDs. Compare the original IDs and also
 * recognize a copy of the same target under a different ID. A replacement
 * that omits a restricted row needs consent even without a matching target. */
export function importLoginPolicyChanges(current: Route[], incoming: Route[], merge: boolean): LoginPolicyChange[] {
  const byId = new Map<string, Route[]>();
  const byAccount = new Map<string, Route[]>();
  const key = (row: Route) => JSON.stringify([row.host, row.port, row.username]);
  for (const row of incoming) {
    if (row.id) {
      if (!byId.has(row.id)) byId.set(row.id, []);
      byId.get(row.id)!.push(row);
    }
    const target = key(row);
    if (!byAccount.has(target)) byAccount.set(target, []);
    byAccount.get(target)!.push(row);
  }
  return current.flatMap(old => {
    if (!nodes(old).some(node => node.manual)) return [];
    const matches = byId.get(old.id ?? '') ?? byAccount.get(key(old)) ?? [];
    if (!matches.length && !merge) return loginPolicyRelaxations(old, undefined);
    return matches.flatMap(row => loginPolicyRelaxations(old, row));
  });
}

export class LoginPolicyReviewError extends Error {
  constructor(readonly reason: 'cancelled' | 'stale' | 'required') {
    super('Login policy review ' + reason);
  }
}

export type ConfirmLoginPolicy = (changes: LoginPolicyChange[]) => boolean;

export function requireImportConsent(
  current: Route[], incoming: Route[], merge: boolean, confirm?: ConfirmLoginPolicy,
): void {
  const changes = importLoginPolicyChanges(current, incoming, merge);
  if (!changes.length) return;
  if (!confirm) throw new LoginPolicyReviewError('required');
  const keys = ['r-shell-connections', 'r-shell-connection-profiles', 'r-shell-shared-credentials'];
  const before = keys.map(key => localStorage.getItem(key));
  if (confirm(changes) !== true) throw new LoginPolicyReviewError('cancelled');
  if (keys.some((key, index) => before[index] !== localStorage.getItem(key))) {
    throw new LoginPolicyReviewError('stale');
  }
}
