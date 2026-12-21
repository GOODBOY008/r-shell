import type { SshExtendedOptions } from './ssh-options';

export type LoginPolicy = 'manual' | 'auto';

interface Route extends SshExtendedOptions {
  protocol?: string;
  authMethod?: string;
  tunnelEnabled?: boolean;
  tunnelAuthMethod?: string;
}

/** One hop cannot grant background access on behalf of another hop. */
export function allowsBackgroundLogin(source: Route): boolean {
  const ssh = !source.protocol || source.protocol === 'SSH';
  if (!ssh && source.protocol !== 'SFTP') return true;
  const canLogin = (policy?: LoginPolicy, method?: string, menu = false) =>
    method !== 'keyboard-interactive' && (policy === 'auto' || (policy === undefined && !menu));
  if (!canLogin(ssh ? source.loginPolicy : undefined, source.authMethod, ssh && !!source.terminalOnly)) return false;
  if (source.jumpHosts) return source.jumpHosts.every(hop => canLogin(hop.loginPolicy, hop.authMethod));
  return !source.tunnelEnabled || canLogin(source.tunnelLoginPolicy, source.tunnelAuthMethod);
}
