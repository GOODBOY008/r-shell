import { loginPolicyRelaxations, type LoginPolicyChange } from '../login-policy-review';
import type { SyncChoices, SyncPreview, SyncRecords } from './types';

export interface LoginConsent {
  planId: string;
  choices: SyncChoices;
  affected: string[];
}

export interface LoginReview {
  changes: LoginPolicyChange[];
  consent: LoginConsent;
}

/** A relationship conflict replaces all public owners at once. Use the same
 * selection as resolvedPublicSnapshot. Never put raw records into a warning. */
export function reviewLoginPolicies(
  local: SyncRecords, preview: SyncPreview, choices: SyncChoices, resolved?: SyncRecords,
): LoginReview {
  const changes: LoginPolicyChange[] = [];
  const affected: string[] = [];
  const conflicts = new Map(preview.conflicts.map(conflict => [conflict.key, conflict]));
  const group = conflicts.get('@relationships');
  for (const [key, previous] of Object.entries(local)) {
    if (!key.startsWith('connections/') && !key.startsWith('profiles/')) continue;
    let candidate = (resolved ?? preview.snapshot.records)[key];
    const conflict = group ?? conflicts.get(key);
    if (!resolved && conflict) {
      const side = choices[conflict.key];
      if (!side) continue;
      const value = conflict[side];
      candidate = group ? (value as SyncRecords)?.[key] : value;
    }
    const removed = loginPolicyRelaxations(previous, candidate);
    if (removed.length) {
      affected.push(key);
      changes.push(...removed);
    }
  }
  return { changes, consent: { planId: preview.planId, choices: { ...choices }, affected: affected.sort() } };
}
