/** Keep in sync with config_sync::model::needs_v4. Older readers reject
 * the whole snapshot even for an explicitly disabled audio preference.
 * Serial can also use just the host as its device and zero as its port. */
export function requiresConnectionV4(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return row.protocol === 'WEB' || row.protocol === 'Serial' ||
    row.serialDevice !== undefined || row.baudRate !== undefined || row.rdpAudio !== undefined;
}
