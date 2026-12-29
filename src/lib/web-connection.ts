import type { ConnectionData } from './connection-storage';

/** A browser destination has no shell session, profile or credential. */
export interface WebConfig {
  url: string;
  route: { kind: 'direct' };
}

const sensitiveParameter = /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|code|authorization|password|passwd|api[_-]?key|client[_-]?secret|signature|sig|x-amz-signature|x-goog-signature)$/i;

function containsSecret(parameters: URLSearchParams): boolean {
  return Array.from(parameters.keys()).some(key => sensitiveParameter.test(key));
}

/** Use one URL parser for entry, import, sync, display and dispatch. Never
 * include raw input in an error: malformed URLs can contain credentials. */
export function parseWebUrl(input: string): URL {
  const invalid = () => new Error('Invalid web address');
  if (typeof input !== 'string' || /[\p{Cc}\\]/u.test(input)) throw invalid();
  const value = input.trim();
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@') || /\s/u.test(value)) throw invalid();

  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  if (!url.hostname || url.port === '0' || url.username || url.password) throw invalid();

  // Addresses are public metadata. Reject common OAuth, signed URL and
  // credential parameters, including SPA callbacks like #/login?code=…
  const fragment = url.hash.slice(1);
  if (containsSecret(url.searchParams) || containsSecret(new URLSearchParams(fragment))
    || (fragment.includes('?') && containsSecret(new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1))))) {
    throw invalid();
  }
  return url;
}

export function webConnectionFields(input: string) {
  const url = parseWebUrl(input);
  return {
    protocol: 'WEB',
    web: { url: url.href, route: { kind: 'direct' } },
    host: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    username: '',
  } as const;
}

const fields = new Set([
  'id', 'name', 'folder', 'sortOrder', 'favorite', 'color', 'tags', 'description', 'notes',
  'createdAt', 'lastConnected', 'protocol', 'web', 'host', 'port', 'username',
]);

/** Validate shared metadata and project the legacy display fields from the
 * canonical address. Storage and sync supply different identity fields. */
export function normalizeWebConnection<T extends object>(row: T): T {
  const value = row as Record<string, unknown>;
  const web = value.web as Partial<WebConfig> | undefined;
  if (value.protocol !== 'WEB' || !web || typeof web.url !== 'string'
    || web.route?.kind !== 'direct' || Object.keys(web.route).length !== 1 || Object.keys(web).length !== 2
    || Object.keys(value).some(key => !fields.has(key) && value[key] !== undefined)
    || typeof value.name !== 'string' || !value.name.trim()
    || (value.username !== undefined && value.username !== '')
    || ['id', 'createdAt', 'lastConnected', 'folder', 'color', 'description', 'notes'].some(
      key => value[key] !== undefined && typeof value[key] !== 'string')
    || (value.tags !== undefined && (!Array.isArray(value.tags) || value.tags.some(tag => typeof tag !== 'string')))
    || (value.favorite !== undefined && typeof value.favorite !== 'boolean')
    || (value.sortOrder !== undefined && (!Number.isSafeInteger(value.sortOrder) || (value.sortOrder as number) < 0))) {
    throw new Error('Invalid web connection');
  }
  return { ...row, ...webConnectionFields(web.url) };
}

/** Only a top-level Web entry can contain a browser destination. */
export function rejectWebData(row: unknown): void {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid connection entry');
  if (('protocol' in row && row.protocol === 'WEB') || ('web' in row && row.web !== undefined)) {
    throw new Error('Unexpected web configuration');
  }
  if ('jumpHosts' in row && Array.isArray(row.jumpHosts)) row.jumpHosts.forEach(rejectWebData);
}

/** Never render URL paths, queries or fragments in lists or recent entries. */
export function webOrigin(row: Pick<ConnectionData, 'protocol' | 'web'>): string | undefined {
  if (row.protocol !== 'WEB' || !row.web) return undefined;
  try { return parseWebUrl(row.web.url).origin; } catch { return undefined; }
}
