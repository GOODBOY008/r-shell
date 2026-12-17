import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  buildStreamRequest, closeTerminalStream, getStreamRunId, getStreamSource, openTerminalStream,
} from '../lib/terminal-stream';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const tcp = { name: 'console', protocol: 'Telnet', host: ' example.test ', port: 23 } as const;
const serial = { name: 'device', protocol: 'Serial', host: 'COM3', port: 0 } as const;

afterEach(async () => {
  await closeTerminalStream('tab');
  localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
  vi.resetAllMocks();
});

describe('terminal stream requests', () => {
  it.each(['Telnet', 'Raw'] as const)('only sends %s connection fields and the configured timeout', async protocol => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ connectionTimeout: 15 }));
    const oldProfile = { ...tcp, protocol, username: 'alice', password: 'secret', jumpHosts: [{}] };
    await openTerminalStream('tab', oldProfile);
    expect(invoke).toHaveBeenCalledWith('terminal_stream_open', {
      runId: getStreamRunId('tab'),
      request: { protocol, host: 'example.test', port: 23, timeoutSeconds: 15 },
    });
    expect(getStreamSource('tab')).not.toHaveProperty('password');
    expect(getStreamSource('tab')).not.toHaveProperty('jumpHosts');
  });

  it('uses a legacy Serial host as the device and prefers an explicit device when available', () => {
    expect(buildStreamRequest(serial)).toEqual({ protocol: 'Serial', serialDevice: 'COM3', baudRate: 9600 });
    expect(buildStreamRequest({ ...serial, serialDevice: ' /dev/ttyUSB0 ', baudRate: 115200 }))
      .toEqual({ protocol: 'Serial', serialDevice: '/dev/ttyUSB0', baudRate: 115200 });
  });

  it.each([
    { ...tcp, host: ' ' }, { ...tcp, protocol: 'Raw' as const, port: 0 },
    { ...tcp, port: 65536 }, { ...tcp, port: 1.5 }, { ...serial, serialDevice: ' ' },
    { ...serial, baudRate: 0 }, { ...serial, baudRate: 2 ** 32 }, { ...tcp, protocol: 'SSH' as const },
  ])('rejects an invalid endpoint before calling native code', async source => {
    await expect(openTerminalStream('tab', source)).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('terminal stream lifecycle', () => {
  it('uses edited endpoints on retry and keeps an existing terminal isolated from a later SSH profile', async () => {
    await openTerminalStream('tab', tcp);
    expect(getStreamSource('tab', { ...tcp, port: 2323 })).toMatchObject({ port: 2323 });
    expect(getStreamSource('tab', { ...tcp, protocol: 'SSH', port: 22 }))
      .toMatchObject({ protocol: 'Telnet', port: 23 });
  });

  it.each([true, false])('ignores a pending attempt after tab close, whether it succeeded or failed (%s)', async succeeds => {
    let settle!: () => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<void>((resolve, reject) => {
      settle = () => succeeds ? resolve() : reject(new Error('cancelled'));
    }));
    const opening = openTerminalStream('tab', tcp);
    const runId = getStreamRunId('tab');
    await closeTerminalStream('tab');
    expect(invoke).toHaveBeenLastCalledWith('terminal_stream_close', { runId });
    expect(getStreamRunId('tab')).toBeUndefined();
    settle();
    await expect(opening).resolves.toBe(false);
  });

  it('waits for the serial port to be released and gives the replacement a fresh ID', async () => {
    await openTerminalStream('tab', serial);
    const runId = getStreamRunId('tab');
    let release!: () => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    const reconnecting = openTerminalStream('tab', serial);
    expect(invoke).toHaveBeenLastCalledWith('terminal_stream_close', { runId });
    release();
    await expect(reconnecting).resolves.toBe(true);
    expect(getStreamRunId('tab')).not.toBe(runId);
    expect(invoke).toHaveBeenLastCalledWith('terminal_stream_open', {
      runId: getStreamRunId('tab'), request: buildStreamRequest(serial),
    });
  });
});
