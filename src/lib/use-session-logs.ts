import { useEffect, useEffectEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { notify } from './notifications';

export interface SessionLogConfig {
  enabled: boolean;
  maxFileMib: number;
  maxFiles: number;
}

type Problem = 'load' | 'storage' | 'optOut' | 'overflow';

interface SessionLogStatus {
  directory: string;
  config: SessionLogConfig;
  problem: Problem | null;
}

const readStatus = () => invoke<SessionLogStatus>('ssh_session_log_settings', { config: null });

// Opt-in is managed by the desktop backend. Imported preferences and cloud
// sync must never turn recording on or change the local destination.
export function useSessionLogs(open: boolean) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<SessionLogStatus | null>();
  const [draft, change] = useState<SessionLogConfig>();

  useEffect(() => {
    if (!open || !isTauri()) return;
    let active = true;
    void readStatus()
      .then(result => { if (active) setStatus(result?.config ? result : null); })
      .catch(() => { if (active) setStatus(null); });
    return () => {
      active = false;
      change(undefined);
      setStatus(undefined);
    };
  }, [open]);

  const warn = useEffectEvent((problem: Problem) => {
    notify.warning(t(`sessionLogs.${problem}`));
    setStatus(current => current && { ...current, problem });
  });

  // The worker starts before the webview. Subscribe first, then check for
  // startup failures even while Settings is closed. A live warning wins.
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let received = false;
    const subscription = listen<Problem>('ssh-session-log-warning', ({ payload }) => {
      if (!active) return;
      received = true;
      warn(payload);
    }).catch(() => undefined);
    void subscription.then(async () => {
      if (!active || received) return;
      const initial = await readStatus();
      if (active && !received && initial?.problem) warn(initial.problem);
    }).catch(() => undefined);
    return () => {
      active = false;
      void subscription.then(unlisten => unlisten?.());
    };
  }, []);

  return {
    status,
    config: draft ?? status?.config,
    change,
    reset: () => {
      if (isTauri()) change({ enabled: false, maxFileMib: 5, maxFiles: 10 });
    },
    pending: draft !== undefined,
    save: async () => {
      const result = await invoke<SessionLogStatus>('ssh_session_log_settings', { config: draft });
      // Retention may fail after the preference was persisted. Show the
      // paused state in the dialog and let the user retry or switch off.
      setStatus(result);
      return !result.problem;
    },
  };
}
