// A saved VNC connection may still have a username from a different protocol.
// Only an explicit choice permits sending account credentials through ARD.
export function isMacScreenSharing(source: { protocol?: string; vncAuth?: string }): boolean {
  return source.protocol === 'VNC' && source.vncAuth === 'macos';
}

/** ARD reserves one byte of each 64-byte field for a NUL terminator. */
export function validMacCredential(value?: string): boolean {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
    && new TextEncoder().encode(value).length < 64;
}

export function validMacLogin({ username, password }: { username: string; password?: string }): boolean {
  return validMacCredential(username) && !!username.trim() && validMacCredential(password);
}
