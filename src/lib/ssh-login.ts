import { allowsBackgroundLogin } from './login-policy';
import type { HostKeyChangedInfo } from './host-key';
import type { SshAuthRequired } from './ssh-options';

export interface SshLoginPrompt {
  id: string;
  kind: 'challenge' | 'retry' | 'unlock' | 'host-key';
  host: string;
  port: number;
  username: string;
  name: string;
  instructions: string;
  prompts: { prompt: string; echo: boolean }[];
  unlock?: SshAuthRequired;
  host_key?: HostKeyChangedInfo & { algorithm?: string };
  expires_at?: number;
}

export interface SshLoginProgress {
  connection_id: string;
  attempt_id: string;
  revision: number;
  state: 'ask' | 'verifying' | 'closed' | 'stage' | 'released';
  id: string;
  request?: SshLoginPrompt;
  host?: string;
  port?: number;
  username?: string;
  hop_index?: number;
  hop_count?: number;
}

export interface LoginDisplay {
  phase: 'connecting' | 'password' | 'ask' | 'verifying' | 'waiting' | 'repair' | 'failed' | 'busy' | 'backoff';
  stage?: Pick<SshLoginProgress, 'host' | 'port' | 'username' | 'hop_index' | 'hop_count'>;
  prompt?: SshLoginPrompt;
  owner?: string;
  manualHop?: string;
  reconnect?: boolean;
  upstreamLost?: boolean;
  detail?: string;
}

export interface LoginActions {
  displays: ReadonlyMap<string, LoginDisplay>;
  answer: (id: string, promptId: string | undefined, answers: string[]) => void;
  cancel: (id: string) => void;
  repair: (id: string) => void;
  select: (id: string) => void;
}

export function manualStage(source: Parameters<typeof allowsBackgroundLogin>[0] & { tunnelHost?: string }): string | undefined {
  const hops = source.jumpHosts ?? (source.tunnelEnabled ? [{
    host: source.tunnelHost, loginPolicy: source.tunnelLoginPolicy, authMethod: source.tunnelAuthMethod,
  }] : []);
  return hops.find(hop => !allowsBackgroundLogin(hop))?.host;
}
