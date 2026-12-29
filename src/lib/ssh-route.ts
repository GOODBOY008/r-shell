import type { ConnectionData } from './connection-storage';
import { displayCredentials, withCredentialNames } from './credential-links';

/** SSH endpoint and route only. Never retain secrets in session snapshots. */
export type ForwardRoute = Pick<ConnectionData,
  'protocol' | 'host' | 'port' | 'username' | 'jumpHosts' |
  'tunnelEnabled' | 'tunnelHost' | 'tunnelPort' | 'tunnelUsername' |
  'proxyType' | 'proxyHost' | 'proxyPort' | 'proxyUsername'>;

export function forwardingRouteKey(source: ForwardRoute): string {
  const hops = source.jumpHosts?.map(hop => [hop.host, hop.port, hop.username,
    ...(hop.addressFamily ? [hop.addressFamily] : [])])
    ?? (source.tunnelEnabled ? [[source.tunnelHost, source.tunnelPort ?? 22, source.tunnelUsername]] : []);
  const proxy = source.proxyType && source.proxyType !== 'none'
    ? [source.proxyType, source.proxyHost, source.proxyPort, source.proxyUsername || ''] : null;
  return JSON.stringify([source.protocol, source.host, source.port || 22, source.username, hops, proxy]);
}

/** Resolve saved snapshots only. A live session must keep the identities
 * actually used for its handshake, even if a credential changes meanwhile. */
export function savedForwardingRoute(row: ConnectionData): ConnectionData | undefined {
  const ids = [row.credentialId, row.proxyCredentialId, row.tunnelCredentialId,
    ...(row.jumpHosts ?? []).map(hop => hop.credentialId)].filter(id => id !== undefined);
  if (!ids.length) return row;
  const credentials = displayCredentials();
  // A missing account (including a corrupt vault) must never fall back to
  // the display name on the connection when authorizing a listener.
  if (ids.some(id => !credentials.find(entry => entry.id === id)?.username)) return undefined;
  return withCredentialNames(row, credentials);
}
