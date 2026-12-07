import { invoke } from '@tauri-apps/api/core';

/**
 * Fallback used when the remote login directory cannot be resolved.
 * `/` exists on every POSIX target; `/home` does not (macOS, BSD, `/root`, containers).
 */
export const FALLBACK_REMOTE_HOME = '/';

/** Remote browser paths must be absolute POSIX paths. */
export function isAbsoluteRemotePath(path: unknown): path is string {
  return typeof path === 'string' && path.startsWith('/');
}

/**
 * Resolve the remote login directory for a connection.
 *
 * Returns `null` when the backend rejects the lookup or returns a non-absolute
 * path, so each surface keeps its own retry/fallback policy.
 */
export async function resolveRemoteHome(connectionId: string): Promise<string | null> {
  try {
    const home = await invoke<string>('get_remote_home_dir', { connectionId });
    return isAbsoluteRemotePath(home) ? home : null;
  } catch {
    return null;
  }
}
