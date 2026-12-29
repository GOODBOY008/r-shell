import { invoke } from '@tauri-apps/api/core';
import { quickConnectConnection } from './app-events';
import { loginRevision } from './login-revision';
import { ConnectionStorageManager, connectionHasCredentials } from './connection-storage';
import { isDashboardConnection } from './dashboard-config';
import { openConnectionSecrets } from './credential-crypto';
import { displayCredentials, withCredentialNames } from './credential-links';
import { allowsBackgroundLogin } from './login-policy';
import { buildSshConnectRequest } from './ssh-connect-request';
import { sshConnect, type SshConnectResult } from './ssh-connect';
import { cancelSshConnect, sshRouteTimeoutMs } from './ssh-auth-flow';
import type { DashboardRuntimeDependencies } from './dashboard-runtime';
import type { MonitorCommandResult } from './use-monitor-command';
import i18n from './i18n';

const pending = new Map<string, AbortController>();

export const dashboardTransport: DashboardRuntimeDependencies = {
  // Keep a healthy lease across credential rotation. The next request is
  // built from the latest row, while Rust compares the full key for reuse.
  fingerprint: connection => JSON.stringify(withCredentialNames(connection, displayCredentials()),
    (key, value: unknown) => /password$|passphrase$|loginPolicy$|lastConnected|^name$/i.test(key) && key !== 'askForPassword'
      ? undefined : value),
  async connect(saved, runtimeId, interactive, borrow = false) {
    if (loginRevision(saved.id)) {
      const current = ConnectionStorageManager.getConnection(saved.id);
      if (!current) return { success: false, needsInput: true };
      saved = current;
    }
    if (!isDashboardConnection(saved)) {
      return { success: false, error: i18n.t('dashboard.missingConnection', { name: saved.name }) };
    }
    const controller = new AbortController();
    pending.set(runtimeId, controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = (error?: string) => {
      // Manual retry opens the owning terminal on a lease miss. The board
      // can only borrow its published session, never ask or send an OTP.
      if (interactive && !controller.signal.aborted) quickConnectConnection(saved.id);
      return { success: false, needsInput: true, error };
    };
    try {
      const connection = structuredClone(saved);
      if (connection.askForPassword && connection.authMethod !== 'keyboard-interactive') {
        return wait(i18n.t('dashboard.credentialsRequired'));
      }
      try {
        await openConnectionSecrets(connection as unknown as Record<string, unknown>, { native: true });
      } catch {
        return wait(i18n.t('dashboard.credentialsRequired'));
      }
      if (controller.signal.aborted) return wait();
      if (!connectionHasCredentials(connection)) return wait(i18n.t('dashboard.credentialsRequired'));
      const request = buildSshConnectRequest(runtimeId, connection);
      request.reuse_existing = true;
      request.reuse_only = borrow || interactive || !allowsBackgroundLogin(connection);
      const result = await Promise.race<SshConnectResult>([
        sshConnect(request, { interactive: false }),
        new Promise(resolve => {
          timer = setTimeout(() => {
            cancelSshConnect(runtimeId);
            resolve({ success: false, error: i18n.t('dashboard.connectTimeout') });
          }, sshRouteTimeoutMs(connection, 30_000, request.connect_timeout));
        }),
      ]);
      if (result.success) return { success: true };
      if (controller.signal.aborted || result.cancelled || result.busy_connection_id) {
        return { success: false, needsInput: true, error: result.error };
      }
      if (request.reuse_only || result.authentication_started || result.needs_input || result.auth_required || result.host_key_changed ||
          result.missing_managed_key_id || result.credential_error ||
          /auth|password|passphrase|private.key|host.key|credential/i.test(result.error ?? '')) {
        return wait(result.credential_error ? i18n.t('dashboard.credentialsRequired') : result.error);
      }
      return { success: false, error: result.error };
    } catch {
      return wait(i18n.t('dashboard.credentialsRequired'));
    } finally {
      clearTimeout(timer);
      if (pending.get(runtimeId) === controller) pending.delete(runtimeId);
    }
  },
  disconnect: runtimeId => invoke('ssh_disconnect', { connection_id: runtimeId }),
  cancelConnect: runtimeId => { pending.get(runtimeId)?.abort(); cancelSshConnect(runtimeId); },
  execute: (connectionId, runId, source) => invoke<MonitorCommandResult>('run_monitor_command', {
    connectionId, runId, command: source.command, timeoutMs: source.timeoutSeconds * 1000,
  }),
  cancel: (connectionId, runId) => { void invoke('cancel_monitor_command', { connectionId, runId }).catch(() => {}); },
};
