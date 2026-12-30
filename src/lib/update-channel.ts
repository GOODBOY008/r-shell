import { APP_SETTINGS_STORAGE_KEY } from '@/lib/keyboard-shortcuts';

export type UpdateChannel = 'stable' | 'current';

/** An opaque selection, bound to the Rust-side update until installation. */
export interface UpdateMeta {
  selectionId: string;
  version: string;
  currentVersion: string;
  body: string | null;
  ready: boolean;
}

/** Mirror of the `UpdateContext` struct returned by `get_update_context`. */
export interface UpdateContext {
  readyUpdate?: UpdateMeta | null;
  platform: string;
  arch: string;
  macosMajor: number | null;
  /**
   * True when the backend suppresses the startup auto-check: dev/e2e builds
   * (or `RSHELL_DISABLE_AUTO_UPDATE=1`) must not fetch release manifests or
   * pop an update dialog mid-automation. Optional so contexts from older
   * binaries keep typechecking; treated as false when absent. Manual checks
   * are never suppressed.
   */
  autoCheckDisabled?: boolean;
}

/** Assumed context before `get_update_context` resolves (or in browser dev). */
export const DEFAULT_UPDATE_CONTEXT: UpdateContext = {
  platform: '',
  arch: '',
  macosMajor: null,
};

/** Match the native architecture and minimum OS of the Current build. */
export function isCurrentChannelEligible(context: UpdateContext): boolean {
  return (
    context.platform === 'macos' &&
    context.arch === 'aarch64' &&
    context.macosMajor !== null &&
    context.macosMajor >= 26
  );
}

/** Read the persisted channel preference (default and legacy value: stable). */
export function getUpdateChannel(): UpdateChannel {
  try {
    const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
    if (!raw) return 'stable';
    const parsed = JSON.parse(raw) as { updateChannel?: unknown };
    return parsed.updateChannel === 'current' ? 'current' : 'stable';
  } catch {
    return 'stable';
  }
}
