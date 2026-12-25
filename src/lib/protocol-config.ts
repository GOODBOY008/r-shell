/**
 * Protocol configuration helpers for connection dialog.
 *
 * Provides mappings from protocol type to default ports, authentication methods,
 * and field visibility rules.
 */

const STREAM_PROTOCOLS = ['Telnet', 'Raw', 'Serial'] as const;
export const TERMINAL_PROTOCOLS = ['SSH', ...STREAM_PROTOCOLS] as const;
export const SUPPORTED_PROTOCOLS = ['SSH', 'SFTP', 'FTP', 'RDP', 'VNC', ...STREAM_PROTOCOLS] as const;
export const DEFAULT_BAUD_RATE = 9600;
export const MAX_BAUD_RATE = 0xffff_ffff;

export type StreamProtocol = (typeof STREAM_PROTOCOLS)[number];
export type Protocol = (typeof SUPPORTED_PROTOCOLS)[number];
export type ConnectionProtocolInfo = { protocol?: string; ftpsEnabled?: boolean };

/** FTPS is stored as FTP with TLS enabled, not as a separate transport. */
export function connectionProtocolLabel({ protocol, ftpsEnabled }: ConnectionProtocolInfo) {
  return protocol === 'FTP' && ftpsEnabled ? 'FTPS' : protocol;
}

export function connectionProtocolHint(connection: ConnectionProtocolInfo) {
  return connection.protocol === 'Raw' ? 'Raw TCP' : connectionProtocolLabel(connection);
}

export function isStreamProtocol(value: unknown): value is StreamProtocol {
  return STREAM_PROTOCOLS.some(protocol => protocol === value);
}

export function isSupportedProtocol(value: unknown): value is Protocol {
  return SUPPORTED_PROTOCOLS.some(protocol => protocol === value);
}

export type AuthMethod = 'password' | 'publickey' | 'auto' | 'keyboard-interactive' | 'anonymous';

const DEFAULT_PORTS: Record<Protocol, number> = {
  SSH: 22,
  SFTP: 22,
  FTP: 21,
  Telnet: 23,
  Raw: 0,
  Serial: 0,
  RDP: 3389,
  VNC: 5900,
};

const AUTH_METHODS: Record<Protocol, AuthMethod[]> = {
  SSH: ['password', 'publickey', 'auto', 'keyboard-interactive'],
  SFTP: ['password', 'publickey', 'auto'],
  FTP: ['password', 'anonymous'],
  Telnet: [],
  Raw: [],
  Serial: [],
  RDP: ['password'],
  VNC: ['password'],
};

/** SSH-specific fields that should be hidden for non-SSH protocols. */
const SSH_SPECIFIC_FIELDS = ['compression', 'keepAliveInterval', 'serverAliveCountMax'] as const;

export type SshSpecificField = (typeof SSH_SPECIFIC_FIELDS)[number];

/**
 * Returns the default port for the given protocol.
 */
export function getDefaultPort(protocol: Protocol): number {
  return DEFAULT_PORTS[protocol];
}

/**
 * Returns the valid authentication methods for the given protocol.
 */
export function getAuthMethods(protocol: Protocol): AuthMethod[] {
  return AUTH_METHODS[protocol];
}

/**
 * Returns the list of SSH-specific fields that should be hidden
 * when the selected protocol is not SSH.
 * For SSH, returns an empty array (all fields visible).
 */
export function getHiddenFields(protocol: Protocol): SshSpecificField[] {
  if (protocol === 'SSH') {
    return [];
  }
  return [...SSH_SPECIFIC_FIELDS];
}

/**
 * Returns true if the protocol is a remote desktop protocol (RDP or VNC).
 */
export function isDesktopProtocol(protocol: string): protocol is 'RDP' | 'VNC' {
  return protocol === 'RDP' || protocol === 'VNC';
}
