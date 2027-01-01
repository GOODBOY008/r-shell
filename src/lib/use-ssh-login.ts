import { loginRevision, SSH_READY_EVENT } from './login-revision';
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { ConnectionConfig } from '@/components/connection-dialog';
import { ConnectionStorageManager, type ConnectionData } from './connection-storage';
import { openConnectionSecrets, withoutSecrets } from './credential-crypto';
import { startSavedForwards } from './forwarding-storage';
import { allowsBackgroundLogin } from './login-policy';
import { cancelSshConnect } from './ssh-auth-flow';
import { sshConnect, type SshConnectResult } from './ssh-connect';
import { buildSshConnectRequest } from './ssh-connect-request';
import { manualStage, type LoginDisplay, type SshLoginProgress } from './ssh-login';
import type { OpenSecretsOptions } from './login-secrets';
import { useTerminalGroups } from './terminal-group-context';
import { APP_SETTINGS_STORAGE_KEY } from './keyboard-shortcuts';
import i18n from './i18n';

interface LoginOptions {
  /** Only new tabs need a group. All other entries own an existing tab. */
  groupId?: string;
  origin: 'user' | 'restore' | 'reconnect';
  reconnect?: boolean;
  timeoutMs?: number;
  typed?: OpenSecretsOptions;
}

interface Attempt {
  id?: string;
  released?: number;
  phase?: LoginDisplay['phase'];
  stop?: () => void;
  answer?: (promptId: string | undefined, answers: string[]) => void;
}

export type LoginOutcome = boolean | 'waiting' | 'repair';
type Source = ConnectionData | ConnectionConfig;
const BACKOFF_MS = [2000, 4000, 8000, 16000, 30000];

function canReconnect(): boolean {
  try {
    const settings = JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY) ?? '{}') as { autoReconnect?: boolean };
    return settings.autoReconnect !== false;
  } catch {
    return false;
  }
}

/** Authentication is owned by the runtime id. Only public tab metadata goes
 * through the layout reducer. A portal can move or remount at any point. */
export function useSshLogin() {
  const { dispatch } = useTerminalGroups();
  const [displays, setDisplays] = useState<ReadonlyMap<string, LoginDisplay>>(new Map());
  const active = useRef(new Map<string, Attempt>());
  const resume = useRef(new Map<string, string>());
  const unsaved = useRef(new Map<string, Source>());

  const display = useCallback((id: string, view?: LoginDisplay, release = false) => {
    setDisplays(previous => {
      const next = new Map(previous);
      if (view) next.set(id, view);
      else next.delete(id);
      if (release) {
        for (const [otherId, other] of next) {
          if (other.owner === id) next.set(otherId, { phase: 'waiting' });
        }
      }
      return next;
    });
  }, []);

  const cancel = useCallback((id: string, close = false) => {
    const attempt = active.current.get(id);
    active.current.delete(id);
    attempt?.stop?.();
    cancelSshConnect(id);
    const resumeId = resume.current.get(id);
    if (resumeId) {
      resume.current.delete(id);
      void invoke('ssh_cancel_connect', { connection_id: id, attempt_id: resumeId }).catch(() => {});
    }
    if (close) unsaved.current.delete(id);
    display(id, close ? undefined : { phase: 'waiting' }, true);
  }, [display]);

  useEffect(() => {
    const tasks = active.current;
    const retained = resume.current;
    return () => {
      for (const id of new Set([...tasks.keys(), ...retained.keys()])) cancel(id, true);
    };
  }, [cancel]);

  const answer = useCallback((id: string, promptId: string | undefined, answers: string[]) => {
    active.current.get(id)?.answer?.(promptId, answers);
  }, []);

  const login = useCallback(async (id: string, source: Source, options: LoginOptions): Promise<LoginOutcome> => {
    if (active.current.has(id)) return 'waiting';
    const attempt: Attempt = {};
    active.current.set(id, attempt);
    const current = () => active.current.get(id) === attempt;
    const automatic = options.origin !== 'user';
    const savedId = source.id ?? id;
    const resumeId = resume.current.get(id);
    const metadata = ({ host, port, username, name, terminalOnly }: Source) => ({
      name, host, sshPort: port || 22, username, terminalOnly: !!terminalOnly, protocol: 'SSH', tabType: 'terminal' as const,
    });
    if (options.groupId) {
      dispatch({ type: 'ADD_TAB', groupId: options.groupId, tab: {
        ...metadata(source), id, originalConnectionId: savedId !== id ? savedId : undefined,
        connectionStatus: 'pending', reconnectCount: 0,
      } });
    } else {
      dispatch({ type: 'UPDATE_TAB_STATUS', tabId: id, status: 'pending' });
      dispatch({ type: 'UPDATE_TAB_CONNECTION', tabId: id, connection: metadata(source) });
    }
    if (options.typed && !ConnectionStorageManager.getConnection(savedId)) {
      // Preserve only the endpoint of an unsaved session for manual retry.
      unsaved.current.set(id, withoutSecrets(source));
    }
    let stage: LoginDisplay['stage'];
    const show = (view: LoginDisplay, release = false) => {
      if (!current()) return;
      attempt.phase = view.phase;
      display(id, { stage, ...view }, release);
    };
    const wait = () => {
      show({ phase: 'waiting', manualHop: manualStage(source), reconnect: options.reconnect }, true);
      return 'waiting' as const;
    };
    let last: SshLoginProgress | undefined;
    const onProgress = (update: SshLoginProgress) => {
      if (!current()) return;
      last = update;
      attempt.answer = undefined;
      attempt.id = update.attempt_id;
      if (update.state === 'released') attempt.released = update.hop_index;
      if (update.host) {
        const { host, username, port, hop_index, hop_count } = update;
        stage = { host, username, port, hop_index, hop_count };
      }
      const prompt = update.request;
      if (update.state === 'ask' && prompt && prompt.id === update.id) {
        attempt.answer = (promptId, responses) => {
          if (prompt.id !== promptId || !current()) return;
          // Consume before dispatch. A later ask can overtake the IPC ack.
          attempt.answer = undefined;
          show({ phase: 'verifying' });
          const failed = () => {
            if (last !== update || !current()) return;
            active.current.delete(id);
            cancelSshConnect(id);
            display(id, { phase: 'failed', stage, detail: i18n.t('sshAuthPrompt.sendFailed') }, true);
          };
          void invoke<boolean>('ssh_auth_respond', {
            id: prompt.id, connectionId: id, attemptId: update.attempt_id, responses, cancelled: false,
          }).then(accepted => { if (!accepted) failed(); }, failed);
        };
        show({ phase: 'ask', prompt });
      } else {
        show({ phase: update.state === 'verifying' ? 'verifying' : 'connecting' }, update.state === 'released');
      }
    };

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (automatic && (!allowsBackgroundLogin(source) || resumeId ||
          (options.origin === 'reconnect' && !canReconnect()))) return wait();
      show({ phase: 'connecting' });
      const revision = loginRevision(savedId);
      // Re-read storage even when an import or a legacy writer did not emit
      // a change event. Ignore metadata updated by another successful tab.
      const snapshot = (row: Source | undefined) => row && JSON.stringify({ ...row, lastConnected: undefined, name: undefined });
      const original = automatic && snapshot(source);
      const opened = { ...source };
      if (!opened.protocol) opened.protocol = 'SSH';
      if (source.askForPassword && !options.typed) delete opened.password;
      try {
        await openConnectionSecrets(opened, { ...options.typed, native: true });
      } catch (error) {
        show({ phase: 'repair', detail: error instanceof Error ? error.message : undefined }, true);
        return 'repair';
      }
      if (!current()) return 'waiting';
      if ((opened.authMethod ?? 'password') === 'password' && opened.password == null) {
        if (automatic) return wait();
        show({ phase: 'password' });
        const password = await new Promise<string | undefined>(resolve => {
          attempt.stop = () => resolve(undefined);
          attempt.answer = (promptId, answers) => {
            if (promptId !== undefined || answers.length !== 1) return;
            attempt.answer = undefined;
            resolve(answers[0]);
          };
        });
        if (!current() || password === undefined) return 'waiting';
        opened.password = password;
        show({ phase: 'connecting' });
      }
      dispatch({ type: 'UPDATE_TAB_CONNECTION', tabId: id, connection: metadata(opened) });
      let request;
      try {
        request = buildSshConnectRequest(id, opened);
      } catch (error) {
        show({ phase: 'repair', detail: error instanceof Error ? error.message : undefined }, true);
        return 'repair';
      }
      if (options.reconnect && !resumeId) {
        await invoke('ssh_disconnect', { connection_id: id }).catch(() => {});
        if (!current()) return 'waiting';
      }
      resume.current.delete(id);
      let result: SshConnectResult;
      for (let failures = 0; ; failures++) {
        if (automatic && (!allowsBackgroundLogin(source) ||
          (options.origin === 'reconnect' && !canReconnect()) ||
          revision !== loginRevision(savedId) ||
          original !== snapshot(ConnectionStorageManager.getConnection(savedId)))) return wait();
        const pending = sshConnect(request, { interactive: !automatic, onProgress, resumeId });
        result = options.timeoutMs ? await Promise.race([pending, new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error(i18n.t('app.restoreTimedOut'))), options.timeoutMs);
        })]) : await pending;
        if (!current()) return 'waiting';
        // Only unattended, transient network errors have a backoff budget.
        if (options.origin !== 'reconnect' || failures >= BACKOFF_MS.length || result.success || result.cancelled ||
          result.authentication_started || result.busy_connection_id || result.needs_input || result.needs_reconnect || result.resume_id ||
          result.credential_error || result.missing_managed_key_id || result.auth_required || result.host_key_changed ||
          /authenticat|credential|password|passphrase|verification|host key/i.test(result.error ?? '') ||
          !/network|timed? out|connection (refused|reset)|unreachable|no route/i.test(result.error ?? '')) break;
        show({ phase: 'backoff' }, true);
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, BACKOFF_MS[failures]);
          attempt.stop = () => { clearTimeout(timer); resolve(); };
        });
        if (!current()) return 'waiting';
        show({ phase: 'connecting' });
      }
      if (result.success) {
        display(id, undefined, true);
        dispatch({ type: 'RECONNECT_TAB', tabId: id, terminalOnly: !!opened.terminalOnly });
        startSavedForwards(id, opened);
        window.dispatchEvent(new CustomEvent(SSH_READY_EVENT, { detail: savedId }));
        try { ConnectionStorageManager.updateLastConnected(savedId); } catch { /* Session is already live. */ }
        return true;
      }
      if (result.cancelled) return wait();
      if (result.busy_connection_id) {
        const owner = result.busy_connection_id;
        const holder = active.current.get(owner);
        const busy = holder && (!result.busy_attempt_id || !holder.id || holder.id === result.busy_attempt_id)
          && (result.busy_hop_index === undefined || (holder.released ?? -1) < result.busy_hop_index);
        show(busy ? { phase: 'busy', owner } : { phase: 'waiting' }, true);
        return 'waiting';
      }
      if (result.credential_error) {
        const [field, hop] = (result.credential_field ?? '').split('.');
        const name = hop !== undefined ? source.jumpHosts?.[Number(hop)]?.host
          : field.startsWith('tunnel') ? source.tunnelHost : field === 'proxyPassword' ? source.proxyHost : source.name;
        show({ phase: 'repair', detail: i18n.t('sshLoginPolicy.unreadable', { name: name || source.name }) }, true);
        return 'repair';
      }
      if (result.resume_id) resume.current.set(id, result.resume_id);
      if (result.missing_managed_key_id) {
        show({ phase: 'repair', detail: result.error }, true);
        return 'repair';
      }
      if (!result.resume_id && !result.needs_reconnect && (result.needs_input || result.auth_required ||
        (automatic && result.host_key_changed))) return wait();
      show({ phase: 'failed', detail: result.error, reconnect: true,
        upstreamLost: !!result.needs_reconnect }, true);
      return false;
    } catch (error) {
      if (!current()) return 'waiting';
      cancelSshConnect(id);
      show({ phase: 'failed', detail: error instanceof Error ? error.message : String(error), reconnect: true }, true);
      return false;
    } finally {
      clearTimeout(timeout);
      if (current()) active.current.delete(id);
    }
  }, [display, dispatch]);

  return { login, displays, cancel, answer, unsaved, active };
}
