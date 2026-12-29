import type { LoginPolicy } from './login-policy';
import { clearInteractiveCredentials, type CredentialLinks } from './credential-links';

/** Options shared by saved connections, the editor and SSH/SFTP requests. */
export interface SshIdentityOptions {
  loginPolicy?: LoginPolicy;
  managedKeyId?: string;
  identityFiles?: string[];
  identityAgent?: string;
  /** Device-local preference for an RSA agent supporting only SHA-512. */
  preferAgentRsaSha512?: boolean;
  identitiesOnly?: boolean;
  connectTimeout?: number;
}

export interface SshJumpHost extends SshIdentityOptions {
  /** OpenSSH -4/-6 on the locally dialed gateway. Omitted allows either family. */
  addressFamily?: 'inet' | 'inet6';
  credentialId?: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'auto' | 'password' | 'publickey' | 'keyboard-interactive';
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  requireKnownHostKey?: boolean;
  compression?: boolean;
  keepAlive?: boolean;
  keepAliveInterval?: number;
  serverAliveCountMax?: number;
}

export interface OpenSshSnapshot extends SshJumpHost {
  jumpHosts: SshJumpHost[];
}

export interface SshConfigSource {
  path: string;
  alias: string;
  snapshot: OpenSshSnapshot;
}

export interface SshExtendedOptions extends SshIdentityOptions, CredentialLinks {
  /** Open a fresh login for each tab and avoid auxiliary sessions on menu gateways. */
  terminalOnly?: boolean;
  tunnelLoginPolicy?: LoginPolicy;
  tunnelManagedKeyId?: string;
  syncKeyRequirements?: import('./config-sync/key-bindings').LocalKeyRequirements;
  requireKnownHostKey?: boolean;
  jumpHosts?: SshJumpHost[];
  sshConfigSource?: SshConfigSource;
}

/** Keep every explicit mapping path in sync without copying runtime secrets. */
export function sshExtendedOptions(source: SshExtendedOptions): SshExtendedOptions {
  return {
    terminalOnly: source.terminalOnly,
    loginPolicy: source.loginPolicy,
    tunnelLoginPolicy: source.tunnelLoginPolicy,
    credentialId: source.credentialId,
    proxyCredentialId: source.proxyCredentialId,
    vncCredentialId: source.vncCredentialId,
    sudoCredentialId: source.sudoCredentialId,
    tunnelCredentialId: source.tunnelCredentialId,
    askForPassword: source.askForPassword,
    managedKeyId: source.managedKeyId,
    tunnelManagedKeyId: source.tunnelManagedKeyId,
    syncKeyRequirements: source.syncKeyRequirements,
    identityFiles: source.identityFiles,
    identityAgent: source.identityAgent,
    preferAgentRsaSha512: source.preferAgentRsaSha512,
    identitiesOnly: source.identitiesOnly,
    connectTimeout: source.connectTimeout,
    requireKnownHostKey: source.requireKnownHostKey,
    jumpHosts: source.jumpHosts,
    sshConfigSource: source.sshConfigSource,
  };
}

export interface SshAuthRequired {
  attempt_id: string;
  endpoint: string;
  key_path: string;
  managed_key_id?: string;
  key_digest?: string;
  reason: 'encrypted_key' | 'incorrect_passphrase';
}

export interface SshAuthReply {
  attempt_id?: string;
  endpoint: string;
  key_path: string;
  managed_key_id?: string;
  key_digest?: string;
  passphrase?: string;
  skip?: boolean;
  remember?: boolean;
}

export interface SshIdentityRequest {
  login_policy?: LoginPolicy;
  tunnel_login_policy?: LoginPolicy;
  sealed_secrets?: Record<string, string>;
  resume_id?: string;
  saved_connection_id?: string;
  login_revision?: string;
  login_origin?: 'user' | 'background';
  managed_key_id?: string;
  tunnel_managed_key_id?: string;
  identity_files?: string[];
  identity_agent?: string;
  prefer_agent_rsa_sha512?: boolean;
  identities_only?: boolean;
  jump_hosts?: SshJumpHost[];
  attempt_id?: string;
  auth_responses?: SshAuthReply[];
}

export function sshIdentityRequest(source: SshExtendedOptions): SshIdentityRequest {
  return {
    ...(source.loginPolicy && { login_policy: source.loginPolicy }),
    ...(source.tunnelLoginPolicy && { tunnel_login_policy: source.tunnelLoginPolicy }),
    identity_files: source.managedKeyId ? undefined : source.identityFiles,
    identity_agent: source.identityAgent,
    ...(source.preferAgentRsaSha512 && { prefer_agent_rsa_sha512: true }),
    identities_only: source.identitiesOnly,
    jump_hosts: source.jumpHosts?.map(hop => {
      if (hop.authMethod === 'keyboard-interactive') {
        const interactive = { ...hop };
        clearInteractiveCredentials(interactive);
        return interactive;
      }
      if (!hop.managedKeyId) return hop;
      const { privateKeyPath: _path, identityFiles: _files, passphrase: _phrase, ...managed } = hop;
      return managed;
    }),
  };
}
