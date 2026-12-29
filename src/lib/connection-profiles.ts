import { displayCredentials, stripLinkedSecrets, withCredentialNames } from './credential-links';
import { transferLinks } from './credential-transfer';
import { CURRENT_CONNECTION_VERSION, isConnectionVersion, minimumConnectionVersion, validateArchivedPolicy } from './connection-format';
import { requireImportConsent, type ConfirmLoginPolicy } from './login-policy-review';
import type { SshExtendedOptions } from '@/lib/ssh-options';
/**
 * Connection Profile Management
 * Handles saving, loading, and managing SSH connection profiles
 */
import { withoutSecrets } from './credential-crypto';

export interface ConnectionProfile extends SshExtendedOptions {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'key' | 'auto' | 'keyboard-interactive';
  password?: string; // Note: In production, use encrypted storage
  privateKey?: string;
  createdAt: string;
  updatedAt: string;
  favorite?: boolean;
  color?: string; // Optional color tag
  tags?: string[]; // Optional tags for organization
}

const STORAGE_KEY = 'r-shell-connection-profiles';

// Older readers accept arrays only. Wrap profiles with login or routing
// requirements that a legacy reader could silently drop.
export function serializeProfiles(profiles: ConnectionProfile[]): string {
  let version = 1;
  for (const row of profiles) {
    validateArchivedPolicy(row, CURRENT_CONNECTION_VERSION);
    version = Math.max(version, minimumConnectionVersion(row));
  }
  return JSON.stringify(version >= 6 ? { kind: 'r-shell-profiles', version, profiles } : profiles, null, 2);
}

function parseProfiles(json: string): ConnectionProfile[] {
  const file = JSON.parse(json) as { kind?: unknown; version?: unknown; profiles?: unknown };
  const version = file?.kind === 'r-shell-profiles' && isConnectionVersion(file.version) && file.version >= 6 ? file.version : 1;
  const profiles = version >= 6 ? file.profiles : file;
  if (!Array.isArray(profiles)) throw new Error('Invalid profile archive');
  const rows = profiles as ConnectionProfile[];
  for (const row of rows) validateArchivedPolicy(row, version);
  return rows;
}

export class ConnectionProfileManager {
  /**
   * Get all saved connection profiles
   */
  static getProfiles(): ConnectionProfile[] {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (!stored) return [];
      return JSON.parse(stored) as ConnectionProfile[];
    } catch (error) {
      console.error('Failed to load connection profiles:', error);
      return [];
    }
  }

  /**
   * Get a single profile by ID
   */
  static getProfile(id: string): ConnectionProfile | undefined {
    const profiles = this.getProfiles();
    return profiles.find(p => p.id === id);
  }

  /**
   * Save a new connection profile
   */
  static saveProfile(profile: Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>): ConnectionProfile {
    const profiles = this.getProfiles();
    
    const newProfile: ConnectionProfile = {
      ...stripLinkedSecrets(profile),
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    
    profiles.push(newProfile);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(profiles));
    
    return newProfile;
  }

  /**
   * Update an existing profile
   */
  static updateProfile(id: string, updates: Partial<Omit<ConnectionProfile, 'id' | 'createdAt'>>): ConnectionProfile | null {
    const profiles = this.getProfiles();
    const index = profiles.findIndex(p => p.id === id);
    
    if (index === -1) return null;
    
    profiles[index] = stripLinkedSecrets({
      ...profiles[index],
      ...updates,
      updatedAt: new Date().toISOString(),
    });
    
    localStorage.setItem(STORAGE_KEY, JSON.stringify(profiles));
    return profiles[index];
  }

  /**
   * Delete a profile
   */
  static deleteProfile(id: string): boolean {
    const profiles = this.getProfiles();
    const filtered = profiles.filter(p => p.id !== id);
    
    if (filtered.length === profiles.length) return false;
    
    localStorage.setItem(STORAGE_KEY, JSON.stringify(filtered));
    return true;
  }

  /**
   * Export profiles as JSON
   */
  static exportProfiles(): string {
    const credentials = displayCredentials();
    const profiles = this.getProfiles().map(profile =>
      transferLinks(withoutSecrets(withCredentialNames(profile, credentials)))
    );
    return serializeProfiles(profiles);
  }

  /**
   * Import profiles from JSON
   */
  static importProfiles(
    json: string, merge: boolean = false, importedIds?: ReadonlyMap<string, string>,
    importedCredentialIds?: ReadonlyMap<string, string>,
    confirmLoginPolicy?: ConfirmLoginPolicy,
  ): number {
    try {
      const imported = parseProfiles(json);
      const existing = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]') as ConnectionProfile[];
      requireImportConsent(existing, imported, merge, confirmLoginPolicy);
      const profiles = merge ? existing : [];

      // Add imported profiles with new IDs to avoid conflicts. Bundles may
      // predate export sanitization — never persist secrets coming from
      // outside (storage secrets are handled by the startup seal migration).
      imported.forEach(profile => {
        const clone = transferLinks(withoutSecrets(profile), importedCredentialIds);
        profiles.push({
          ...clone,
          id: importedIds?.get(profile.id) ?? crypto.randomUUID(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      });
      
      localStorage.setItem(STORAGE_KEY, JSON.stringify(profiles));
      return imported.length;
    } catch (error) {
      console.error('Failed to import profiles:', error);
      throw error;
    }
  }

  /**
   * Get favorite profiles
   */
  static getFavorites(): ConnectionProfile[] {
    return this.getProfiles().filter(p => p.favorite);
  }

  /**
   * Get profiles by tag
   */
  static getProfilesByTag(tag: string): ConnectionProfile[] {
    return this.getProfiles().filter(p => p.tags?.includes(tag));
  }

  /**
   * Get all unique tags
   */
  static getAllTags(): string[] {
    const profiles = this.getProfiles();
    const tags = new Set<string>();
    
    profiles.forEach(p => {
      p.tags?.forEach(tag => tags.add(tag));
    });
    
    return Array.from(tags).sort();
  }

  /**
   * Clear all profiles (use with caution!)
   */
  static clearAll(): void {
    localStorage.removeItem(STORAGE_KEY);
  }
}
