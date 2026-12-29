// Each successful PTY handshake gets a new handle. A runtime tab ID alone
// cannot distinguish a reviewed session from a subsequent reconnect.
export interface BroadcastTarget {
  readonly id: string;
  /** Captured on attach. A saved profile or restored tab can have stale host details. */
  readonly endpoint?: string;
  /** From the attached PTY, never inferred from the current saved preference. */
  readonly tmuxSession?: string;
  ready(): boolean;
  send(text: string, execute: boolean): boolean;
}

let targets: ReadonlyMap<string, BroadcastTarget> = new Map();
const listeners = new Set<() => void>();

export const getBroadcastTargets = () => targets;

export function subscribeBroadcastTargets(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(next: Map<string, BroadcastTarget>) {
  targets = next;
  listeners.forEach(listener => listener());
}

export function registerBroadcastTarget(target: BroadcastTarget) {
  publish(new Map(targets).set(target.id, target));
  return () => {
    if (targets.get(target.id) !== target) return;
    const next = new Map(targets);
    next.delete(target.id);
    publish(next);
  };
}

// A duplicated SSH tab can point at the very same remote tmux pane.
// Requiring an explicit choice avoids both double execution and guessing
// which terminal should deliver the command.
export function sharedTmuxSessions(targets: readonly BroadcastTarget[]) {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { tmuxSession } of targets) {
    if (!tmuxSession) continue;
    if (seen.has(tmuxSession)) shared.add(tmuxSession);
    seen.add(tmuxSession);
  }
  return shared;
}

/** Preflight the whole set before the first paste. A write failure can still
 * happen partway through. Never replay input to already accepted terminals. */
export function sendBroadcast(reviewed: BroadcastTarget[], text: string, execute: boolean) {
  const current = (target: BroadcastTarget) => targets.get(target.id) === target && target.ready();
  if (!reviewed.length || new Set(reviewed.map(target => target.id)).size !== reviewed.length ||
      sharedTmuxSessions(reviewed).size || !reviewed.every(current)) return null;

  return reviewed.filter(target => {
    try {
      return !current(target) || !target.send(text, execute);
    } catch {
      return true;
    }
  });
}
