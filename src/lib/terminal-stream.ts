import { invoke } from '@tauri-apps/api/core';
import type { ConnectionData } from './connection-storage';
import { DEFAULT_BAUD_RATE, isStreamProtocol, MAX_BAUD_RATE } from './protocol-config';
import { getConnectionTimeoutSetting } from './ssh-connect-request';
import i18n from './i18n';

export type StreamSource = Pick<ConnectionData, 'name' | 'protocol' | 'host' | 'port' | 'serialDevice' | 'baudRate'>;

type TcpEndpoint = { protocol: 'Telnet' | 'Raw'; host: string; port: number };
type SerialEndpoint = { protocol: 'Serial'; serialDevice: string; baudRate: number };
type StreamRequest = (TcpEndpoint & { timeoutSeconds: number }) | SerialEndpoint;

// Validate form input and saved profiles alike. Only return fields used by the
// selected transport, never credentials left over from an older SSH profile.
export function validateStreamEndpoint(source: StreamSource): TcpEndpoint | SerialEndpoint | { error: string } {
  const { protocol, port } = source;
  if (protocol === 'Serial') {
    const device = source.serialDevice ?? source.host;
    const baudRate = source.baudRate ?? DEFAULT_BAUD_RATE;
    if (typeof device !== 'string' || !device.trim() || !Number.isInteger(baudRate) || baudRate <= 0 || baudRate > MAX_BAUD_RATE) {
      return { error: i18n.t('terminalStream.invalidSerial') };
    }
    return { protocol, serialDevice: device.trim(), baudRate };
  }
  if (protocol !== 'Telnet' && protocol !== 'Raw') {
    return { error: i18n.t('connectionDialog.unsupportedProtocol', { protocol }) };
  }
  if (typeof source.host !== 'string' || !source.host.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: i18n.t('terminalStream.invalidEndpoint') };
  }
  return { protocol, host: source.host.trim(), port };
}

export function buildStreamRequest(source: StreamSource): StreamRequest {
  const endpoint = validateStreamEndpoint(source);
  if ('error' in endpoint) throw new Error(endpoint.error);
  return endpoint.protocol === 'Serial'
    ? endpoint
    : { ...endpoint, timeoutSeconds: getConnectionTimeoutSetting() ?? 10 };
}

// Separate the stable tab id from the lifetime of each TCP socket or device.
// Keep only endpoint fields for reconnecting a session opened without saving.
interface Run { id: string; source: StreamSource }
const runs = new Map<string, Run>();

export function getStreamRunId(tabId: string): string | undefined {
  return runs.get(tabId)?.id;
}

// Use updated endpoints on retry. A profile converted to SSH must never
// trigger an SSH login from a still-open plaintext terminal.
export function getStreamSource(tabId: string, saved?: StreamSource): StreamSource | undefined {
  if (saved && isStreamProtocol(saved.protocol)) return saved;
  return runs.get(tabId)?.source;
}

function closeRun(runId: string) {
  return invoke<void>('terminal_stream_close', { runId });
}

export async function closeTerminalStream(tabId: string): Promise<void> {
  const run = runs.get(tabId);
  if (!run) return;
  runs.delete(tabId);
  await closeRun(run.id);
}

/** False means the caller closed or superseded this attempt while it was pending. */
export async function openTerminalStream(tabId: string, source: StreamSource): Promise<boolean> {
  const previous = runs.get(tabId);
  const { name, host, port, protocol, serialDevice, baudRate } = source;
  const run = { id: `stream-${crypto.randomUUID()}`, source: { name, host, port, protocol, serialDevice, baudRate } };
  runs.set(tabId, run);
  try {
    // A serial device may be exclusive. Release it before attempting to reopen it.
    if (previous) await closeRun(previous.id);
    if (runs.get(tabId) !== run) return false;
    await invoke('terminal_stream_open', { runId: run.id, request: buildStreamRequest(source) });
    return runs.get(tabId) === run;
  } catch (error) {
    if (runs.get(tabId) !== run) return false;
    throw error;
  }
}
