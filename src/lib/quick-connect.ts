export interface SshDraft {
  username: string;
  host: string;
  port: number;
}

/** A single SSH destination, never a command line, URI or password. */
export function parseSshDraft(value: string): SshDraft | undefined {
  if (value.length > 512 || /[\r\n\0]/.test(value)) return;
  const match = /^ssh[ \t]+([\w.][\w.-]*)@([\w][\w.-]*|\[[\da-fA-F:.]+\])(?::(\d{1,5}))?$/.exec(value.trim());
  if (!match) return;
  const [, username, address, digits] = match;
  const port = digits ? Number(digits) : 22;
  if (port < 1 || port > 65535) return;
  if (address.startsWith('[')) {
    try { new URL('http://' + address); } catch { return; }
    return { username, host: address.slice(1, -1), port };
  }
  if (address.length > 253 || address.includes('..')) return;
  return { username, host: address, port };
}
