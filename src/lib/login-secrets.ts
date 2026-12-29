import type { SecretField } from './credential-crypto';

export interface OpenSecretsOptions {
  typed?: boolean | readonly SecretField[];
  typedHops?: readonly {password?: boolean; passphrase?: boolean}[];
  native?: boolean;
}

/** Provenance is private to the short-lived connect copy, never the saved row. */
const sealedBySource = new WeakMap<object, Record<string, string>>();

export function rememberSealed(source: object, fields: Record<string, string>) {
  sealedBySource.set(source, fields);
}

export function splitSaved<T extends { jumpHosts?: object[] }>(input: T) {
  const source = { ...input };
  const sealed = sealedBySource.get(input);
  if (!sealed) {
    // Do not let an unprepared saved row (or a spread that lost its
    // provenance) accidentally put ciphertext on the ordinary password path.
    for (const row of [source, ...(source.jumpHosts ?? [])]) {
      for (const field of ['password', 'passphrase', 'tunnelPassword', 'tunnelPassphrase', 'proxyPassword']) {
        const value = (row as Record<string, unknown>)[field];
        if (typeof value === 'string' && value.startsWith('v1:')) throw new Error('Credential source unavailable');
      }
    }
  } else if (Object.keys(sealed).length) {
    if (input.jumpHosts) source.jumpHosts = input.jumpHosts.map(hop => ({ ...hop }));
    for (const [key, value] of Object.entries(sealed)) {
      const [field, index] = key.split('.');
      const owner = (index === undefined ? source : source.jumpHosts?.[Number(index)]) as Record<string,unknown>;
      if (!owner || owner[field] !== value) throw new Error('Credential changed during login');
      delete owner[field];
    }
  }
  return { source, sealed: sealed && Object.keys(sealed).length ? sealed : undefined };
}
