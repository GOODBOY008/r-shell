import { type SshExtendedOptions, sshExtendedOptions, type SshJumpHost } from '@/lib/ssh-options';
import { useLayoutEffect, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { manualStage } from '@/lib/ssh-login';
import { LoginPolicySelect } from './login-policy-select';
import { LoginPolicyWarning } from './login-policy-warning';
import { loginPolicyRelaxations } from '@/lib/login-policy-review';
import type { OpenSecretsOptions } from '@/lib/login-secrets';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from './ui/dialog';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Textarea } from './ui/textarea';
import { ManagedKeyPicker } from './managed-key-picker';
import { SharedCredentialPicker } from './shared-credential-picker';
import { getCredentials, stripLinkedSecrets, validTargetCredentialLinks, withCredentialNames } from '@/lib/credential-links';
import { isMacScreenSharing, validMacCredential, validMacLogin } from '@/lib/vnc-auth';
import { LINK_FIELDS } from '@/lib/credential-transfer';
import { getFolderCredential } from '@/lib/folder-credentials';
import { useSharedCredentials } from '@/lib/shared-credentials';
import { KeyPathInput } from './key-path-input';
import { StoredSecretInput } from './stored-secret-input';
import { Label } from './ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';

import { Switch } from './ui/switch';
import { ChoiceStrip } from './ui/choice-strip';
import '@/styles/session-dialog.css';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';

import { Separator } from './ui/separator';
import { ConnectionProfileManager, type ConnectionProfile } from '../lib/connection-profiles';
import { ConnectionStorageManager, type ConnectionData, type X11Config } from '../lib/connection-storage';
import { forwardingRouteKey, savedForwardingRoute } from '../lib/ssh-route';
import { getForwards, type ForwardRule } from '../lib/port-forwarding';
import { WebConnectionForm } from './web-connection-form';
import { ForwardRuleList } from './forward-rule-list';
import { SECRET_FIELDS, CONNECT_SECRET_FIELDS, isSealed, sealSecret, openSecret, openConnectionSecrets, sealJumpHosts, isPasswordSavingAllowed, type SecretField } from '../lib/credential-crypto';
import { validateStreamEndpoint } from '@/lib/terminal-stream';
import { editedKeyRequirements } from '../lib/config-sync/key-bindings';
import { folderPathFromArg } from '../lib/connection-folder';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';
import { SshIdentityEditor, SshJumpHostsEditor } from './ssh-options-editor';
import { notify } from '@/lib/notifications';
import {
  Server,
  Shield,
  Key,
  X,
  Network,
  Terminal as TerminalIcon,
  Monitor,
  Waypoints,
  ArrowLeftRight,
} from 'lucide-react';
import {
  getDefaultPort, getAuthMethods, getHiddenFields, isDesktopProtocol, isStreamProtocol,
  isSupportedProtocol, DEFAULT_BAUD_RATE, MAX_BAUD_RATE, SUPPORTED_PROTOCOLS, TERMINAL_PROTOCOLS, type Protocol,
} from '@/lib/protocol-config';
import { normalizeRdpScalingPreference, type DesktopScalingMode, type RdpScalingPreference } from '@/lib/desktop-utils';

import type { SshDraft } from '@/lib/quick-connect';

interface ConnectionDialogProps {
  sshDraft?: SshDraft;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConnect: (config: ConnectionConfig, typed?: OpenSecretsOptions) => void;
  onSave?: (config: ConnectionConfig) => void | Promise<void>;
  editingConnection?: ConnectionConfig | null;
  editingWebConnection?: ConnectionData | null;
  onWebSaved?: (id: string, url: string) => void;
  onOpenWeb?: (id: string, url: string) => void;
  pendingLogin?: boolean;
  initialFolder?: string;
}

export interface ConnectionConfig extends SshExtendedOptions {
  id?: string;
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  serialDevice?: string;
  baudRate?: number;
  username: string;
  authMethod: 'password' | 'publickey' | 'auto' | 'keyboard-interactive' | 'anonymous';
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  /** Typed into the terminal from its right-click menu; stored like the password. */
  sudoPassword?: string;
  /** Free text kept for the host; shown and stored as is. */
  notes?: string;

  // Advanced options
  proxyType?: 'none' | 'http' | 'socks4' | 'socks5';
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;

  // SSH tunnel (jump host)
  tunnelEnabled?: boolean;
  tunnelHost?: string;
  tunnelPort?: number;
  tunnelUsername?: string;
  tunnelAuthMethod?: 'password' | 'publickey' | 'keyboard-interactive';
  tunnelPassword?: string;
  tunnelKeyPath?: string;
  tunnelPassphrase?: string;

  // FTP specific
  ftpsEnabled?: boolean;
  /** Verify the FTPS certificate; treated as true when absent. */
  ftpsVerifyCert?: boolean;

  // SSH specific
  compression?: boolean;
  keepAlive?: boolean;
  keepAliveInterval?: number;
  serverAliveCountMax?: number;

  // X11 forwarding (SSH specific)
  x11?: X11Config;
  forwardRules?: ForwardRule[];

  // RDP specific
  domain?: string;
  rdpResolution?: '1024x768' | '1280x720' | '1920x1080' | '2560x1440' | 'fit' | 'retina';
  rdpScalingMode?: RdpScalingPreference;
  rdpAudio?: boolean;
  rdpClipboard?: boolean;
  rdpLastScalingMode?: DesktopScalingMode;

  // VNC specific
  vncAuth?: 'macos';
  vncColorDepth?: '24' | '16' | '8';
  vncPassword?: string;
}

/**
 * Merge form overrides on top of defaults, falling back to the default when a
 * field is `undefined`. Historical connections saved before advanced/proxy
 * fields were persisted have no such values — without this fallback their edit
 * dialog would show blank controls instead of the defaults used for new ones.
 */
function mergeWithDefaults(defaults: ConnectionConfig, overrides: ConnectionConfig): ConnectionConfig {
  const merged: ConnectionConfig = { ...defaults, ...overrides };
  const mergedRecord = merged as unknown as Record<string, unknown>;
  for (const key of Object.keys(defaults) as Array<keyof ConnectionConfig>) {
    if (mergedRecord[key] === undefined) {
      mergedRecord[key] = defaults[key];
    }
  }
  return merged;
}

/**
 * Sealed secret fields carried over from the connection being edited, so a
 * blank form field on save means "keep the stored one". Empty for a new
 * connection — reset on dialog open/close so secrets never leak across
 * connections.
 */
type StoredSecrets = Record<SecretField, string>;
type SavedSecrets = Pick<ConnectionConfig, SecretField> & Pick<SshExtendedOptions, 'jumpHosts'>;

function credentialBindings(row: SshExtendedOptions & Pick<ConnectionConfig, 'vncAuth'>) {
  return JSON.stringify([
    row.credentialId, row.vncAuth, row.vncCredentialId, row.askForPassword, row.sudoCredentialId,
    row.proxyCredentialId, row.tunnelCredentialId, row.jumpHosts?.map(h => h.credentialId),
  ]);
}

function hopIdentity(hop: SshJumpHost) {
  return JSON.stringify([hop.host, hop.port, hop.username]);
}

/** Snapshot only the chosen identity on open. Future folder changes, moves,
 * imports and edits must never change a connection's authentication. */
function folderSuggestion(folderId?: string) {
  if (!folderId) return;
  try {
    const id = getFolderCredential(folderId);
    if (!id) return;
    const entry = getCredentials().find(c => c.id === id);
    if (entry) return { id, account: !!entry.username };
  } catch { /* no suggestion if local preferences or credentials are unavailable */ }
}

function savedSecretsSource(config: ConnectionConfig): ConnectionConfig {
  // Failed connect callbacks can carry a decrypted in-memory copy. Retain
  // credentials from storage so saving the edit never replaces sealed values
  // with that transient plaintext (which persistence would correctly strip).
  const stored = config.id ? ConnectionStorageManager.getConnection(config.id) : undefined;
  if (!stored) return stripLinkedSecrets(config);
  const source = { ...config };
  for (const field of SECRET_FIELDS) {
    source[field] = isSealed(config[field]) ? config[field] : (stored[field] ?? '');
  }
  source.jumpHosts = config.jumpHosts?.map(hop => {
    const previous = stored.jumpHosts?.find(h =>
      h.host === hop.host && h.port === hop.port && h.username === hop.username,
    );
    return {
      ...hop,
      password: previous && !isSealed(hop.password) ? (previous.password ?? '') : hop.password,
      passphrase: previous && !isSealed(hop.passphrase) ? (previous.passphrase ?? '') : hop.passphrase,
    };
  });
  return stripLinkedSecrets(source);
}

function legacyJump(config: SshExtendedOptions & Pick<ConnectionConfig,
  'tunnelEnabled' | 'tunnelHost' | 'tunnelPort' | 'tunnelUsername' | 'tunnelPassword' |
  'tunnelAuthMethod' | 'tunnelKeyPath' | 'tunnelPassphrase'>, removed: readonly SecretField[] = []): SshJumpHost[] | undefined {
  if (config.jumpHosts !== undefined) return config.jumpHosts;
  if (!config.tunnelEnabled) return undefined;
  return [{
    host: config.tunnelHost ?? '',
    port: config.tunnelPort ?? 22,
    username: config.tunnelUsername ?? '',
    credentialId: config.tunnelCredentialId,
    authMethod: config.tunnelAuthMethod ?? 'password',
    loginPolicy: config.tunnelLoginPolicy,
    password: removed.includes('tunnelPassword') ? '' : config.tunnelPassword,
    privateKeyPath: config.tunnelKeyPath,
    managedKeyId: config.tunnelManagedKeyId,
    passphrase: removed.includes('tunnelPassphrase') ? '' : config.tunnelPassphrase,
  }];
}
function retainedJumpSecrets(
  hops: SshJumpHost[] | undefined,
  previous: SshJumpHost[] | undefined,
): SshJumpHost[] | undefined {
  return hops?.map(hop => {
    const saved = previous?.find(h =>
      h.host === hop.host && h.port === hop.port && h.username === hop.username,
    );
    return {
      ...hop,
      password: hop.password || saved?.password || (hop.authMethod === 'password' ? '' : undefined),
      passphrase: hop.managedKeyId ? undefined : hop.passphrase || saved?.passphrase,
    };
  });
}

const EMPTY_STORED_SECRETS: StoredSecrets = {
  password: '',
  passphrase: '',
  proxyPassword: '',
  vncPassword: '',
  tunnelPassword: '',
  tunnelPassphrase: '',
  sudoPassword: '',
};

const CONNECTION_TABS = [
  { value: 'connection', label: 'connectionDialog.tab.connection', icon: Server },
  { value: 'authentication', label: 'connectionDialog.tab.auth', icon: Shield },
  { value: 'proxy', label: 'connectionDialog.tab.proxy', icon: Network },
  { value: 'tunnel', label: 'connectionDialog.tab.tunnel', icon: Waypoints },
  { value: 'forwarding', label: 'portForwarding.title', icon: ArrowLeftRight },
  { value: 'advanced', label: 'connectionDialog.tab.advanced', icon: TerminalIcon },
] as const;

function defaultPortInput(protocol: Protocol): number | '' {
  return protocol === 'Raw' ? '' : getDefaultPort(protocol);
}

/**
 * Default protocol for NEW connections, from the Settings "Default Protocol"
 * dropdown. Only values the dropdown offers are honored; anything else keeps
 * the historical 'SSH' default.
 */
function getDefaultProtocolSetting(): ConnectionConfig['protocol'] {
  try {
    const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
    if (!raw) return 'SSH';
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return 'SSH';
    const value = (parsed as Record<string, unknown>).defaultProtocol;
    return TERMINAL_PROTOCOLS.find(protocol => protocol === value) ?? 'SSH';
  } catch {
    return 'SSH';
  }
}

/**
 * Default keepalive prefill for NEW connections, from the Settings
 * "Keep Alive Interval" slider (30–300). Out-of-range or non-numeric values
 * keep the historical 60 s default.
 */
function getDefaultKeepAliveIntervalSetting(): number {
  try {
    const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
    if (!raw) return 60;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return 60;
    const value = (parsed as Record<string, unknown>).keepAliveInterval;
    return typeof value === 'number' && Number.isInteger(value) && value >= 30 && value <= 300
      ? value
      : 60;
  } catch {
    return 60;
  }
}

export function ConnectionDialog(props: ConnectionDialogProps) {
  // A new edit snapshot can arrive for the same ID after a failed login.
  // Never carry typed credentials or retained secrets to another draft.
  const source = props.open ? props.editingConnection : undefined;
  const folder = folderPathFromArg(props.initialFolder);
  const [draft, setDraft] = useState({ source, folder, revision: 0 });
  if (draft.source !== source || draft.folder !== folder) {
    setDraft({ source, folder, revision: draft.revision + 1 });
  }

  if (!props.open) return null;
  // A saved website never needs the session editor's credentials or SSH defaults.
  if (props.editingWebConnection) {
    return (
      <Dialog open={props.open} onOpenChange={props.onOpenChange}>
        <WebConnectionForm
          key={props.editingWebConnection.id}
          entry={props.editingWebConnection}
          onClose={() => props.onOpenChange(false)}
          onWebSaved={props.onWebSaved}
          onOpenWeb={props.onOpenWeb}
        />
      </Dialog>
    );
  }
  return <SessionConnectionDialog key={draft.revision} {...props} initialFolder={folder} />;
}

function loadSessionDraft(editingConnection?: ConnectionConfig | null, initialFolder?: string, sshDraft?: SshDraft) {
  const prefilledProtocol = editingConnection || sshDraft ? 'SSH' : getDefaultProtocolSetting();
  const defaultConfig: ConnectionConfig = {
    name: '',
    protocol: prefilledProtocol,
    host: '',
    port: getDefaultPort(prefilledProtocol),
    username: '',
    authMethod: 'password',
    password: '',
    privateKeyPath: '',
    passphrase: '',
    sudoPassword: '',
    notes: '',
    proxyType: 'none',
    proxyHost: '',
    proxyPort: 8080,
    proxyUsername: '',
    proxyPassword: '',
    tunnelEnabled: false,
    tunnelHost: '',
    tunnelPort: 22,
    tunnelUsername: '',
    tunnelAuthMethod: 'password',
    tunnelPassword: '',
    tunnelKeyPath: '',
    tunnelPassphrase: '',
    // Off by default, matching OpenSSH's client: on anything faster than a
    // thin WAN link zlib costs more than it saves — measured on a LAN, the
    // server-side compressor capped downloads at ~20 MB/s (uploads were fine
    // because the server only decompresses), and it was the trigger for the
    // russh 0.44 compressed-upload corruption. WAN users can still enable it
    // per connection.
    compression: false,
    keepAlive: true,
    keepAliveInterval: getDefaultKeepAliveIntervalSetting(),
    serverAliveCountMax: 3
  };

  const folders = ConnectionStorageManager.getValidFolders();
  const owner = !editingConnection && initialFolder && folders.find(f => f.path === initialFolder);
  const saved = editingConnection && savedSecretsSource(editingConnection);
  const formConfig = editingConnection ? mergeWithDefaults(defaultConfig, editingConnection) : sshDraft
    ? { ...defaultConfig, ...sshDraft, name: sshDraft.host } : defaultConfig;
  const latest = editingConnection?.id ? ConnectionStorageManager.getConnection(editingConnection.id) : undefined;
  let savedTmuxRoute: string | undefined;
  if (editingConnection) {
    // Failed-login dialogs can arrive with a pre-login snapshot. Never
    // bring back an old listener when the user only corrects credentials.
    formConfig.forwardRules = (latest ?? editingConnection).forwardRules;
    if (latest?.protocol === 'SSH' && ConnectionStorageManager.getTmuxSession(latest.id)) {
      const resolved = savedForwardingRoute(latest);
      if (resolved) savedTmuxRoute = forwardingRouteKey(resolved);
    }
    if (formConfig.protocol === 'Serial') {
      // Older serial profiles stored the device in the only address field.
      formConfig.serialDevice ??= editingConnection.host;
      formConfig.host = '';
    }
    // StoredSecretInput shows a fixed mask. Never echo a sealed value or
    // transient plaintext from a failed login back into the editable form.
    for (const field of SECRET_FIELDS) formConfig[field] = '';
    formConfig.jumpHosts = formConfig.jumpHosts?.map(h => ({ ...h, password: '', passphrase: '' }));
  }

  const previousSecrets = { ...EMPTY_STORED_SECRETS };
  if (saved) {
    for (const field of SECRET_FIELDS) previousSecrets[field] = saved[field] ?? '';
  }

  return {
    defaultConfig,
    formConfig,
    previousSecrets,
    savedTmuxRoute,
    originalForwardRoute: latest && forwardingRouteKey(latest),
    availableFolders: folders.map(f => f.path).sort(),
    suggestion: owner ? folderSuggestion(owner.id) : undefined,
    displayValues: {
      port: editingConnection?.port ?? sshDraft?.port ?? defaultPortInput(formConfig.protocol),
      baudRate: editingConnection?.baudRate ?? DEFAULT_BAUD_RATE,
      proxyPort: editingConnection?.proxyPort ?? 8080,
      tunnelPort: editingConnection?.tunnelPort ?? 22,
      keepAliveInterval: editingConnection ? editingConnection.keepAliveInterval ?? 60 : defaultConfig.keepAliveInterval ?? 60,
      serverAliveCountMax: editingConnection?.serverAliveCountMax ?? 3,
    },
  };
}

function SessionConnectionDialog({
  open,
  onOpenChange,
  onConnect,
  onSave,
  onWebSaved,
  onOpenWeb,
  editingConnection,
  pendingLogin = false,
  initialFolder,
  sshDraft,
}: ConnectionDialogProps) {
  const [initial] = useState(() => loadSessionDraft(editingConnection, initialFolder, sshDraft));
  const { defaultConfig, savedTmuxRoute, availableFolders } = initial;
  const [webMode, setWebMode] = useState(false);
  const [formConfig, setConfig] = useState(initial.formConfig);
  const stream = isStreamProtocol(formConfig.protocol);
  const credentials = useSharedCredentials();
  const [suggestion, setSuggestion] = useState(initial.suggestion);
  const mac = isMacScreenSharing(formConfig);
  const standardVnc = formConfig.protocol === 'VNC' && !mac;
  const applySuggestion = !editingConnection && suggestion && formConfig.authMethod === 'password' &&
    (suggestion.account ? ['SSH', 'SFTP', 'FTP', 'RDP'].includes(formConfig.protocol) : standardVnc);
  // Every save and connect below reads this, so removing a key here also ends
  // the synchronized requirement for that key (#344).
  const config: ConnectionConfig = stream ? formConfig : withCredentialNames({
    ...formConfig,
    ...(applySuggestion && (suggestion.account ? { credentialId: suggestion.id } : { vncCredentialId: suggestion.id })),
    syncKeyRequirements: editedKeyRequirements(formConfig, editingConnection),
  }, credentials);
  const isVnc = config.protocol === 'VNC';
  const manualHop = config.protocol === 'SSH' ? manualStage(config) : undefined;
  const targetCredential = standardVnc ? config.vncCredentialId : config.credentialId;
  const serial = config.protocol === 'Serial';
  // Sealed secrets of the connection being edited (empty for a new one). A
  // blank form field on save resolves back to these — plaintext is never
  // echoed into the form.
  const [previousSecrets, setPreviousSecrets] = useState(initial.previousSecrets);
  // Stored secrets the user chose to delete; saving writes them as empty.
  const [removedSecrets, setRemovedSecrets] = useState<SecretField[]>([]);
  // What a blank field keeps: the stored secret, unless the user removed it.
  const keptSecret = (field: SecretField) => removedSecrets.includes(field) ? '' : previousSecrets[field];
  const removedHopPasswords = useRef(new Set<string>());
  const loadedProfile = useRef<ConnectionProfile | undefined>(undefined);
  const previousJumpHosts = () => {
    const profile = loadedProfile.current;
    if (!profile && !editingConnection) return undefined;
    const saved = profile ? undefined : editingConnection && savedSecretsSource(editingConnection);
    // Removing a legacy tunnel secret also removes the retained value when
    // that tunnel is converted to the ordered jump-host editor.
    const previous = saved ? legacyJump(saved, removedSecrets) : profile?.jumpHosts;
    return previous?.map(h => removedHopPasswords.current.has(hopIdentity(h))
      ? { ...h, password: undefined } : h);
  };

  // Track number input display values separately from config to allow
  // the field to be empty while editing — React controlled inputs need
  // value="" to render empty, but ConnectionConfig uses strict number types.
  type DisplayValues = Record<keyof typeof initial.displayValues, number | ''>;
  const [displayValues, setDisplayValues] = useState<DisplayValues>(initial.displayValues);

  /** Handle onChange for a controlled number input that must allow empty. */
  const handleNumberInput = (
    field: keyof DisplayValues,
    rawValue: string,
    onValid: (n: number) => void,
  ) => {
    if (rawValue === '') {
      setDisplayValues(prev => ({ ...prev, [field]: '' }));
      return;
    }
    const parsed = stream ? Number(rawValue) : parseInt(rawValue, 10);
    if (!Number.isNaN(parsed)) {
      setDisplayValues(prev => ({ ...prev, [field]: parsed }));
      onValid(parsed);
    }
  };

  const [isConnecting, setIsConnecting] = useState(false);
  const [pendingProfile, setPendingProfile] = useState<{
    source: ConnectionProfile;
    candidate: ConnectionProfile;
    changes: ReturnType<typeof loginPolicyRelaxations>;
  }>();
  const [_savedProfiles, setSavedProfiles] = useState(() => ConnectionProfileManager.getProfiles());
  const [_showSaveProfile, setShowSaveProfile] = useState(false);
  const [saveAsConnection, setSaveAsConnection] = useState(!editingConnection);
  const [tmuxEdit, setTmuxEdit] = useState<{ route: string; enabled: boolean }>();
  const canRestoreTmux = config.protocol === 'SSH' && !config.terminalOnly && (!!editingConnection?.id || saveAsConnection);
  const tmuxRoute = canRestoreTmux ? forwardingRouteKey(config) : undefined;
  const tmuxChange = tmuxEdit?.route === tmuxRoute ? tmuxEdit : undefined;

  const { t } = useTranslation();

  function saveTmuxEdit(id: string): boolean {
    if (!tmuxChange) return true;
    try {
      if (ConnectionStorageManager.setTmuxRestore(id, tmuxChange.enabled, tmuxChange.route)) return true;
    } catch { /* Storage may be full. Do not start a pending login with stale settings. */ }
    notify.error(t('settings.saveError'));
    return false;
  }
  const protocolSupported = isSupportedProtocol(config.protocol);
  // Validate the displayed numbers. Empty fields retain their previous value
  // in config, and must not silently reconnect to that old port or baud rate.
  const endpoint = stream ? validateStreamEndpoint({
    name: config.name,
    protocol: config.protocol,
    host: config.host,
    port: Number(displayValues.port),
    serialDevice: config.serialDevice ?? '',
    baudRate: Number(displayValues.baudRate),
  }) : null;
  const endpointError = !protocolSupported
    ? t('connectionDialog.unsupportedProtocol', { protocol: config.protocol })
    : endpoint && 'error' in endpoint && endpoint.error;
  // Keep SSH, proxy and jump credentials out of stream profiles.
  const streamProfile: ConnectionConfig | null = endpoint && !('error' in endpoint) ? {
    ...endpoint,
    name: config.name.trim(),
    host: endpoint.protocol === 'Serial' ? endpoint.serialDevice : endpoint.host,
    port: endpoint.protocol === 'Serial' ? 0 : endpoint.port,
    username: '',
    authMethod: 'password',
    notes: config.notes,
  } : null;
  const invalidHopFamily = (config.protocol === 'SSH' || config.protocol === 'SFTP') &&
    config.jumpHosts?.some((hop, index) => index > 0 && hop.addressFamily !== undefined);
  const canSubmit = protocolSupported && !invalidHopFamily && (!stream || !!streamProfile?.name);
  const clearsCredentials = stream && editingConnection && (
    !isStreamProtocol(editingConnection.protocol) || SECRET_FIELDS.some(field => !!previousSecrets[field])
    || LINK_FIELDS.some(field => !!editingConnection[field]) || !!editingConnection.jumpHosts?.length
  );
  const [connectionFolder, setConnectionFolder] = useState(initialFolder ?? 'All Connections');
  const connectionIdRef = useRef<string | null>(null);
  const authTab = useRef<HTMLButtonElement>(null);
  // A close or a replacement draft can unmount this editor while a
  // credential is being sealed. The retired draft must not start a login.
  useLayoutEffect(() => () => { connectionIdRef.current = null; }, []);

  const secretInput = (field: SecretField, id: string, label: string, placeholder: string) => (
    <StoredSecretInput
      id={id}
      label={label}
      placeholder={placeholder}
      value={config[field] ?? ''}
      onChange={(value) => updateConfig({ [field]: value })}
      saved={!!previousSecrets[field]}
      encrypted={isSealed(previousSecrets[field])}
      removed={removedSecrets.includes(field)}
      onRemovedChange={(removed) =>
        setRemovedSecrets((prev) => (removed ? [...prev, field] : prev.filter((f) => f !== field)))
      }
      savingDisabled={!isPasswordSavingAllowed()}
    />
  );

  const _handleSaveProfile = async () => {
    if (invalidHopFamily) {
      notify.error(t('openSsh.addressFamily.firstHopOnly'));
      return;
    }
    try {
      const secrets = await resolveSecretsForSave();
      const profile = ConnectionProfileManager.saveProfile({
        ...sshExtendedOptions(config),
        // A profile stores SSH login and ordered hops, not desktop credentials
        // or connection-specific proxy and privilege settings.
        vncCredentialId: undefined, proxyCredentialId: undefined,
        tunnelCredentialId: undefined, sudoCredentialId: undefined,
        tunnelLoginPolicy: undefined, tunnelManagedKeyId: undefined,
        jumpHosts: legacyJump({ ...config, jumpHosts: secrets.jumpHosts,
          tunnelPassword: secrets.tunnelPassword, tunnelPassphrase: secrets.tunnelPassphrase }),
        sshConfigSource: undefined,
        name: config.name,
        host: config.host,
        port: config.port,
        username: config.username,
        authMethod: config.authMethod === 'publickey' ? 'key' : config.authMethod === 'anonymous' ? 'password' : config.authMethod,
        password: secrets.password,
        privateKey: config.privateKeyPath,
      });
      setSavedProfiles(ConnectionProfileManager.getProfiles());
      notify.success(t('connectionDialog.toast.savedProfile', { name: profile.name }));
      setShowSaveProfile(false);
    } catch (_error) {
      notify.error(t('connectionDialog.toast.failedToSaveProfile'));
    }
  };

  const _handleLoadProfile = (profile: ConnectionProfile) => {
    const candidate = withCredentialNames({ ...profile, jumpHosts: legacyJump(profile) }, credentials);
    const changes = loginPolicyRelaxations(config, candidate);
    if (changes.length) setPendingProfile({ source: profile, candidate, changes });
    else applyProfile(candidate);
  };

  const confirmProfile = () => {
    if (!pendingProfile) return;
    const { source, candidate, changes } = pendingProfile;
    const latest = ConnectionProfileManager.getProfile(source.id);
    if (JSON.stringify(latest) !== JSON.stringify(source) ||
        JSON.stringify(loginPolicyRelaxations(config, candidate)) !== JSON.stringify(changes) ||
        JSON.stringify(withCredentialNames(candidate, credentials)) !== JSON.stringify(candidate)) {
      setPendingProfile(undefined);
      notify.error(t('loginPolicySync.stale'));
      return;
    }
    applyProfile(candidate);
  };

  const applyProfile = (profile: ConnectionProfile) => {
    setPendingProfile(undefined);
    // Loading a profile replaces the previous authentication source, including
    // any retained password from the last connection displayed by the editor.
    loadedProfile.current = profile;
    setSuggestion(undefined);
    removedHopPasswords.current.clear();
    setPreviousSecrets({ ...EMPTY_STORED_SECRETS, password: stripLinkedSecrets(profile).password ?? '' });
    setRemovedSecrets([]);
    setConfig({
      ...defaultConfig,
      id: config.id,
      protocol: 'SSH',
      name: profile.name,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      ...sshExtendedOptions(profile),
      tunnelLoginPolicy: undefined, tunnelManagedKeyId: undefined, tunnelCredentialId: undefined,
      jumpHosts: profile.jumpHosts?.map(h => ({ ...h, password: '', passphrase: '' })),
      authMethod: profile.authMethod === 'key' ? 'publickey' : profile.authMethod,
      password: '',
      privateKeyPath: profile.privateKey,
    });
    notify.success(t('connectionDialog.toast.loadedProfile', { name: profile.name }));
  };

  const _handleDeleteProfile = (id: string) => {
    if (ConnectionProfileManager.deleteProfile(id)) {
      setSavedProfiles(ConnectionProfileManager.getProfiles());
      notify.success(t('connectionDialog.toast.profileDeleted'));
    }
  };

  const _handleToggleFavorite = (id: string) => {
    const profile = ConnectionProfileManager.getProfile(id);
    if (profile) {
      ConnectionProfileManager.updateProfile(id, { favorite: !profile.favorite });
      setSavedProfiles(ConnectionProfileManager.getProfiles());
    }
  };

  function resetConnectionState() {
    setIsConnecting(false);
    connectionIdRef.current = null;
  }

  /**
   * UX contract for stored secrets: a saved password is NEVER shown back to
   * the user. When editing a connection that has one, the field shows a fixed
   * mask with Change / Remove while its value stays empty. An empty value on
   * save therefore means "keep whatever is stored" (unless removed); a typed
   * value means "replace". Returns the secret values ready for persistence — already
   * encrypted (sealed) so plaintext never reaches localStorage.
   */
  const resolveSecretsForSave = async (): Promise<SavedSecrets> => {
    // Password-saving master switch (Settings) off → never write NEW
    // secrets: the connect request below still uses the typed value from
    // `config`, so the connection itself works, and an edited connection
    // keeps its previously stored sealed values (returning them unchanged
    // is what "existing saved credentials are untouched" promises — an
    // empty string here would overwrite them in updateConnection's merge).
    // Typing a replacement secret while the switch is off does not persist
    // it; turn the switch back on to update stored credentials. Removing a
    // stored secret stores nothing, so it is honoured either way.
    if (!isPasswordSavingAllowed()) {
      const kept = { ...previousSecrets };
      for (const field of removedSecrets) kept[field] = '';
      return stripLinkedSecrets({
        ...config,
        ...kept,
        jumpHosts: await sealJumpHosts(config.jumpHosts, previousJumpHosts(), false),
      });
    }
    const result: Pick<ConnectionConfig, SecretField> = {
      password: '',
      passphrase: '',
      proxyPassword: '',
      vncPassword: '',
      tunnelPassword: '',
      tunnelPassphrase: '',
      sudoPassword: '',
    };
    for (const field of SECRET_FIELDS) {
      if (field === 'password' && (targetCredential || config.askForPassword)) continue;
      // Use the value as typed — never trim it. Leading/trailing whitespace
      // can be part of a credential, and the connect request below sends the
      // unmodified `config` value, so trimming here would store a different
      // secret than the one that just authenticated.
      const typed = config[field] ?? '';
      if (typed.length === 0) {
        // Field left blank → keep the previously stored (sealed) value.
        result[field] = keptSecret(field);
      } else {
        // User typed a new value → seal it for storage.
        try {
          result[field] = await sealSecret(typed);
        } catch (error) {
          console.error(`[Credential] Failed to encrypt ${field}:`, error);
          throw error; // surface to caller — do not persist plaintext
        }
      }
    }
    return stripLinkedSecrets({
      ...config,
      ...result,
      jumpHosts: await sealJumpHosts(
        config.jumpHosts,
        previousJumpHosts(),
        true,
      ),
    });
  };

  // Save only deliberate edits. Reject a stale editor rather than overwriting
  // changes made in another window or changing a rule that is now running.
  function forwardingEdits(id: string) {
    if (config.protocol !== 'SSH') return { forwardRules: undefined };
    const draft = config.forwardRules ?? [];
    const original = initial.formConfig.forwardRules ?? [];
    if (JSON.stringify(draft) === JSON.stringify(original)) return {};
    // A destination with no rules can still have been deleted or repointed
    // while the picker was open. Compare the saved route, not the user's edits.
    const current = ConnectionStorageManager.getConnection(id);
    if (!current || forwardingRouteKey(current) !== initial.originalForwardRoute ||
        JSON.stringify(current.forwardRules ?? []) !== JSON.stringify(original)) {
      notify.error(t('portForwarding.saveFailed'));
      return null;
    }
    const changed = original.filter(rule => JSON.stringify(rule) !==
      JSON.stringify(draft.find(next => next.ruleId === rule.ruleId)));
    if (getForwards().some(run => run.savedConnectionId === id &&
      changed.some(rule => rule.ruleId === run.rule.ruleId))) {
      notify.error(t('portForwarding.stopFirst'));
      return null;
    }
    return { forwardRules: draft };
  }

  function validateVncLogin(connecting: boolean): boolean {
    if (!isVnc) return true;
    if (!validTargetCredentialLinks(config) || (targetCredential !== undefined &&
        !credentials.some(c => c.id === targetCredential && !!c.username === mac))) {
      authTab.current?.focus();
      notify.error(t('sharedCredentials.missingSelection'));
      return false;
    }
    if (!mac) return true;
    // Editing must not unlock a stored account. Check its password at login.
    const canSaveWithoutPassword = !connecting && (config.askForPassword || removedSecrets.includes('password'));
    const passwordReady = targetCredential || (config.password
      ? validMacCredential(config.password)
      : keptSecret('password') || canSaveWithoutPassword);
    if (!config.username.trim() || !validMacCredential(config.username) || !passwordReady) {
      if (!passwordReady) authTab.current?.focus();
      notify.error(t('connectionDialog.vnc.macosCredentials'));
      return false;
    }
    return true;
  }

  const handleConnect = async (saveOnly = false) => {
    if (isConnecting || !canSubmit || (saveOnly && (!saveAsConnection || editingConnection))) {
      return;
    }

    setIsConnecting(true);
    // A random id, never a timestamp: connection ids address sessions on the
    // local bridge, so they must not be guessable (issue #138).
    const connectionId = editingConnection?.id || crypto.randomUUID();
    connectionIdRef.current = connectionId;

    // A saved draft is not a successful login. Keep it out of the recent list.
    const persistNew = (profile: Parameters<typeof ConnectionStorageManager.saveConnection>[0]) => {
      if (saveOnly) return ConnectionStorageManager.saveConnection(profile).id;
      ConnectionStorageManager.saveConnectionWithId(connectionId, profile);
      return connectionId;
    };

    if (streamProfile) {
      try {
        if (saveAsConnection) {
          persistNew({ ...streamProfile, folder: connectionFolder });
        }
        if (!saveOnly) onConnect({ ...streamProfile, id: connectionId });
        onOpenChange(false);
      } finally {
        resetConnectionState();
      }
      return;
    }

    // Anonymous FTP and standard VNC do not require a username.
    const requiresUsername = config.authMethod !== 'anonymous' && !standardVnc;
    if (!config.name || !config.host || (requiresUsername && !config.username)) {
      notify.error(t('connectionDialog.toast.missingFields'), {
        description: requiresUsername
          ? t('connectionDialog.toast.missingFieldsDesc')
          : t('connectionDialog.toast.missingFieldsNoUsernameDesc'),
      });
      resetConnectionState();
      return;
    }
    if (!validateVncLogin(!saveOnly)) {
      resetConnectionState();
      return;
    }
    if (!saveOnly && config.protocol !== 'SSH' && config.askForPassword && !config.password) {
      notify.error(t('connectionDialog.toast.passwordRequired'), {
        description: t('connectionDialog.toast.passwordRequiredDesc'),
      });
      resetConnectionState();
      return;
    }

    // Validate authentication method specific fields.
    // A blank password is allowed — it is a valid credential for hosts that
    // allow passwordless login (e.g. PermitEmptyPasswords / "none"-auth
    // devices). If it is wrong, the backend reports a specific auth error.
    // An empty public key path is allowed too: the backend falls back to the
    // user's default key (~/.ssh/id_rsa, then id_ed25519).

    // Encrypt secrets for persistence (blank field = keep stored value).
    let sealedSecrets: SavedSecrets;
    try {
      sealedSecrets = await resolveSecretsForSave();
    } catch {
      notify.error(t('connectionDialog.toast.credentialSyncFailed'));
      resetConnectionState();
      return;
    }

    if (connectionIdRef.current !== connectionId) return;
    // Resolve retained values separately from the encrypted settings being
    // saved. The SSH tab owns all credential access after this handoff.
    const connectConfig: ConnectionConfig = {
      ...config,
      jumpHosts: retainedJumpSecrets(
        config.jumpHosts,
        previousJumpHosts(),
      ),
    };
    if (config.protocol !== 'SSH') {
      if (!saveOnly) {
        try {
          await openConnectionSecrets(connectConfig as unknown as Record<string, unknown>);
        } catch {
          notify.error(t('sharedCredentials.unavailable'));
          resetConnectionState();
          return;
        }
        for (const field of CONNECT_SECRET_FIELDS) {
          if (field === 'password' && (targetCredential || config.askForPassword)) continue;
          if (connectConfig[field] === '' && keptSecret(field)) {
            try {
              connectConfig[field] = await openSecret(keptSecret(field));
            } catch (error) {
              // Decrypt failed (keychain hiccup etc.) — leave blank; auth will
              // fail with a clear error rather than a wrong password.
              console.error(`[Credential] Failed to decrypt ${field} for connect:`, error);
            }
          }
        }

        if (mac && !validMacLogin(connectConfig)) {
          notify.error(t('connectionDialog.vnc.macosCredentials'));
          resetConnectionState();
          return;
        }
      }
      if (connectionIdRef.current !== connectionId) return;
      try {
        // Save connection if requested
        if (editingConnection?.id) {
          ConnectionStorageManager.updateConnection(editingConnection.id, {
            name: config.name,
            host: config.host,
            port: config.port || getDefaultPort(config.protocol),
            username: config.username,
            protocol: config.protocol,
            authMethod: config.authMethod,
            password: sealedSecrets.password,
            privateKeyPath: config.privateKeyPath,
            ...sshExtendedOptions(config),
            jumpHosts: sealedSecrets.jumpHosts,
            passphrase: sealedSecrets.passphrase,
            ftpsEnabled: config.ftpsEnabled,
            ftpsVerifyCert: config.ftpsVerifyCert,
            proxyType: config.proxyType,
            proxyHost: config.proxyHost,
            proxyPort: config.proxyPort,
            proxyUsername: config.proxyUsername,
            tunnelEnabled: config.tunnelEnabled,
            tunnelHost: config.tunnelHost,
            tunnelPort: config.tunnelPort,
            tunnelUsername: config.tunnelUsername,
            tunnelAuthMethod: config.tunnelAuthMethod,
            tunnelPassword: sealedSecrets.tunnelPassword,
            tunnelKeyPath: config.tunnelKeyPath,
            tunnelPassphrase: sealedSecrets.tunnelPassphrase,
            proxyPassword: sealedSecrets.proxyPassword,
            sudoPassword: sealedSecrets.sudoPassword,
            notes: config.notes,
            compression: config.compression,
            keepAlive: config.keepAlive,
            keepAliveInterval: config.keepAliveInterval,
            serverAliveCountMax: config.serverAliveCountMax,
            x11: config.x11,
            domain: config.domain,
            rdpResolution: config.rdpResolution,
            rdpScalingMode: config.rdpScalingMode,
            rdpAudio: config.rdpAudio,
            rdpClipboard: config.rdpClipboard,
            vncAuth: config.vncAuth,
            vncColorDepth: config.vncColorDepth,
            lastConnected: new Date().toISOString(),
          });
        } else if (saveAsConnection) {
          persistNew({
            name: config.name,
            host: config.host,
            port: config.port || getDefaultPort(config.protocol),
            username: config.username,
            protocol: config.protocol,
            folder: connectionFolder,
            authMethod: config.authMethod,
            password: sealedSecrets.password,
            privateKeyPath: config.privateKeyPath,
            ...sshExtendedOptions(config),
            jumpHosts: sealedSecrets.jumpHosts,
            passphrase: sealedSecrets.passphrase,
            ftpsEnabled: config.ftpsEnabled,
            ftpsVerifyCert: config.ftpsVerifyCert,
            proxyType: config.proxyType,
            proxyHost: config.proxyHost,
            proxyPort: config.proxyPort,
            proxyUsername: config.proxyUsername,
            tunnelEnabled: config.tunnelEnabled,
            tunnelHost: config.tunnelHost,
            tunnelPort: config.tunnelPort,
            tunnelUsername: config.tunnelUsername,
            tunnelAuthMethod: config.tunnelAuthMethod,
            tunnelPassword: sealedSecrets.tunnelPassword,
            tunnelKeyPath: config.tunnelKeyPath,
            tunnelPassphrase: sealedSecrets.tunnelPassphrase,
            proxyPassword: sealedSecrets.proxyPassword,
            sudoPassword: sealedSecrets.sudoPassword,
            notes: config.notes,
            compression: config.compression,
            keepAlive: config.keepAlive,
            keepAliveInterval: config.keepAliveInterval,
            serverAliveCountMax: config.serverAliveCountMax,
            x11: config.x11,
            domain: config.domain,
            rdpResolution: config.rdpResolution,
            rdpScalingMode: config.rdpScalingMode,
            rdpAudio: config.rdpAudio,
            rdpClipboard: config.rdpClipboard,
            vncAuth: config.vncAuth,
            vncColorDepth: config.vncColorDepth,
          });
        }

        // Delegate actual connection to App.tsx handler
        if (!saveOnly) onConnect({ ...connectConfig, id: connectionId });
        onOpenChange(false);

        if (!editingConnection) {
          setConfig(defaultConfig);
        }
      } finally {
        resetConnectionState();
      }
      return;
    }

    let profileId = connectionId;
    // Save connection config FIRST (consistent with SFTP/FTP/Desktop),
    // so the config is preserved even if the remote server is temporarily unreachable.
    if (editingConnection?.id) {
      const changes = forwardingEdits(editingConnection.id);
      if (!changes) {
        resetConnectionState();
        return;
      }
      ConnectionStorageManager.updateConnection(editingConnection.id, {
        name: config.name,
        host: config.host,
        port: config.port || 22,
        username: config.username,
        protocol: config.protocol,
        authMethod: config.authMethod,
        password: sealedSecrets.password,
        privateKeyPath: config.privateKeyPath,
        ...sshExtendedOptions(config),
        jumpHosts: sealedSecrets.jumpHosts,
        passphrase: sealedSecrets.passphrase,
        proxyType: config.proxyType,
        proxyHost: config.proxyHost,
        proxyPort: config.proxyPort,
        proxyUsername: config.proxyUsername,
        tunnelEnabled: config.tunnelEnabled,
        tunnelHost: config.tunnelHost,
        tunnelPort: config.tunnelPort,
        tunnelUsername: config.tunnelUsername,
        tunnelAuthMethod: config.tunnelAuthMethod,
        tunnelPassword: sealedSecrets.tunnelPassword,
        tunnelKeyPath: config.tunnelKeyPath,
        tunnelPassphrase: sealedSecrets.tunnelPassphrase,
        proxyPassword: sealedSecrets.proxyPassword,
        sudoPassword: sealedSecrets.sudoPassword,
        notes: config.notes,
        compression: config.compression,
        keepAlive: config.keepAlive,
        keepAliveInterval: config.keepAliveInterval,
        serverAliveCountMax: config.serverAliveCountMax,
        x11: config.x11,
        vncAuth: undefined,
        ...changes,
        lastConnected: new Date().toISOString(),
      });
    } else if (saveAsConnection) {
      profileId = persistNew({
        name: config.name,
        host: config.host,
        port: config.port || 22,
        username: config.username,
        protocol: config.protocol,
        folder: connectionFolder,
        authMethod: config.authMethod,
        password: sealedSecrets.password,
        privateKeyPath: config.privateKeyPath,
        ...sshExtendedOptions(config),
        jumpHosts: sealedSecrets.jumpHosts,
        passphrase: sealedSecrets.passphrase,
        proxyType: config.proxyType,
        proxyHost: config.proxyHost,
        proxyPort: config.proxyPort,
        proxyUsername: config.proxyUsername,
        tunnelEnabled: config.tunnelEnabled,
        tunnelHost: config.tunnelHost,
        tunnelPort: config.tunnelPort,
        tunnelUsername: config.tunnelUsername,
        tunnelAuthMethod: config.tunnelAuthMethod,
        tunnelPassword: sealedSecrets.tunnelPassword,
        tunnelKeyPath: config.tunnelKeyPath,
        tunnelPassphrase: sealedSecrets.tunnelPassphrase,
        proxyPassword: sealedSecrets.proxyPassword,
        sudoPassword: sealedSecrets.sudoPassword,
        notes: config.notes,
        compression: config.compression,
        keepAlive: config.keepAlive,
        keepAliveInterval: config.keepAliveInterval,
        serverAliveCountMax: config.serverAliveCountMax,
        x11: config.x11,
        forwardRules: config.protocol === 'SSH' ? config.forwardRules : undefined,
      });
    }

    if (!saveTmuxEdit(profileId) || saveOnly) {
      // The new profile was already saved. Retrying here would duplicate it.
      if (!editingConnection) onOpenChange(false);
      resetConnectionState();
      return;
    }

    // Leave retained credentials sealed until the tab owns this login.
    // The origin flags distinguish freshly typed values even when the user
    // typed text which happens to look like a sealed credential.
    for (const field of CONNECT_SECRET_FIELDS) {
      if (!connectConfig[field] && keptSecret(field)) connectConfig[field] = keptSecret(field);
    }
    if (config.askForPassword && !config.password) delete connectConfig.password;
    onConnect({ ...connectConfig, id: connectionId }, {
      typed: CONNECT_SECRET_FIELDS.filter(field => !!config[field]),
      typedHops: config.jumpHosts?.map(hop => ({ password: !!hop.password, passphrase: !!hop.passphrase })),
    });
    onOpenChange(false);
    if (!editingConnection) setConfig(defaultConfig);
    resetConnectionState();
  };

  const handleSave = async () => {
    if (!editingConnection?.id || !canSubmit) return;
    if (!validateVncLogin(pendingLogin)) return;
    if (!stream && pendingLogin && config.protocol !== 'SSH' && config.askForPassword && !config.password) {
      notify.error(t('connectionDialog.toast.passwordRequired'), {
        description: t('connectionDialog.toast.passwordRequiredDesc'),
      });
      return;
    }

    // Encrypt secrets for persistence (blank field = keep stored value).
    connectionIdRef.current = editingConnection.id;
    let sealed: SavedSecrets;
    try {
      sealed = streamProfile ? {} : await resolveSecretsForSave();
    } catch {
      notify.error(t('connectionDialog.toast.credentialSyncFailed'));
      return;
    }

    if (connectionIdRef.current !== editingConnection.id) return;
    // The nested manager can bulk-reassign this connection while it is open.
    // Never overwrite that newer binding (or restore an old inline password).
    const latest = ConnectionStorageManager.getConnection(editingConnection.id);
    if (latest && credentialBindings(latest) !== credentialBindings(editingConnection)) {
      notify.error(t('sharedCredentials.stale'));
      return;
    }
    const changes = forwardingEdits(editingConnection.id);
    if (!changes) return;

    if (streamProfile) {
      // updateConnection merges fields. Remove obsolete secrets and key
      // references when converting a saved connection to a stream.
      const updates: ConnectionConfig = {
        ...streamProfile,
        serialDevice: streamProfile.serialDevice,
        baudRate: streamProfile.baudRate,
        ...sshExtendedOptions({}),
        privateKeyPath: undefined,
        proxyType: 'none',
        proxyUsername: undefined,
        tunnelEnabled: false,
        tunnelUsername: undefined,
        tunnelKeyPath: undefined,
        domain: undefined,
        vncAuth: undefined,
        x11: undefined,
        ...changes,
      };
      for (const field of SECRET_FIELDS) updates[field] = undefined;
      ConnectionStorageManager.updateConnection(editingConnection.id, updates);
      // Saving can resume a pending connection. Let the user close its tab
      // to cancel while the endpoint is opening.
      onOpenChange(false);
      resetConnectionState();
      await onSave?.({ ...streamProfile, id: editingConnection.id });
      return;
    }

    // Save updated connection to storage
    ConnectionStorageManager.updateConnection(editingConnection.id, {
      name: config.name,
      host: config.host,
      serialDevice: undefined,
      baudRate: undefined,
      port: config.port || getDefaultPort(config.protocol),
      username: config.username,
      protocol: config.protocol,
      authMethod: config.authMethod,
      password: sealed.password,
      privateKeyPath: config.privateKeyPath,
      ...sshExtendedOptions(config),
      jumpHosts: sealed.jumpHosts,
      passphrase: sealed.passphrase,
      ftpsEnabled: config.ftpsEnabled,
      ftpsVerifyCert: config.ftpsVerifyCert,
      proxyType: config.proxyType,
      proxyHost: config.proxyHost,
      proxyPort: config.proxyPort,
      proxyUsername: config.proxyUsername,
      tunnelEnabled: config.tunnelEnabled,
      tunnelHost: config.tunnelHost,
      tunnelPort: config.tunnelPort,
      tunnelUsername: config.tunnelUsername,
      tunnelAuthMethod: config.tunnelAuthMethod,
      tunnelPassword: sealed.tunnelPassword,
      tunnelKeyPath: config.tunnelKeyPath,
      tunnelPassphrase: sealed.tunnelPassphrase,
      proxyPassword: sealed.proxyPassword,
      sudoPassword: sealed.sudoPassword,
      notes: config.notes,
      compression: config.compression,
      keepAlive: config.keepAlive,
      keepAliveInterval: config.keepAliveInterval,
      serverAliveCountMax: config.serverAliveCountMax,
      x11: config.x11,
      ...changes,
      domain: config.domain,
      rdpResolution: config.rdpResolution,
      rdpScalingMode: config.rdpScalingMode,
      rdpAudio: config.rdpAudio,
      rdpClipboard: config.rdpClipboard,
      vncAuth: config.vncAuth,
      vncColorDepth: config.vncColorDepth,
    });

    if (!saveTmuxEdit(editingConnection.id)) {
      resetConnectionState();
      return;
    }

    // Release the modal before the tab starts authentication.
    if (pendingLogin && (config.protocol === 'SSH' || isDesktopProtocol(config.protocol))) {
      onOpenChange(false);
      resetConnectionState();
      await onSave?.({ ...config, id: editingConnection.id });
      return;
    }

    // Notify parent to update tab display info (e.g. tab title)
    await onSave?.({
      ...config,
      id: editingConnection.id,
    });

    onOpenChange(false);
    resetConnectionState();
  };

  const updateConfig = (updates: Partial<ConnectionConfig>) => {
    // The same password field serves different protocols. Discard both the
    // draft and the retained value when crossing either VNC login boundary.
    if ((updates.protocol && (isVnc || updates.protocol === 'VNC')) ||
        ('vncAuth' in updates && updates.vncAuth !== config.vncAuth)) {
      setPreviousSecrets(prev => ({ ...prev, password: '', vncPassword: '' }));
      updates = {
        ...updates, askForPassword: updates.vncAuth === 'macos' || undefined,
        username: '', domain: undefined, password: '', vncPassword: '',
        credentialId: undefined, vncCredentialId: undefined,
      };
    }
    // A compatible protocol change may still use the suggestion. Any explicit
    // login choice (including manual entry) wins for the rest of this draft.
    if (suggestion && !updates.protocol && (
      'username' in updates || 'domain' in updates || 'authMethod' in updates ||
      'password' in updates || 'credentialId' in updates || 'vncCredentialId' in updates
    )) setSuggestion(undefined);
    setConfig(prev => {
      const next = { ...prev, ...updates };
      if (prev.rdpClipboard && (prev.host !== next.host || prev.port !== next.port)) {
        next.rdpClipboard = false;
      }
      return next;
    });
  };

  // Switching authentication sources is explicit. In particular, switching
  // back to manual must never resurrect the old connection's sealed value.
  const changeSource = (field: SecretField, updates: Partial<ConnectionConfig>) => {
    setPreviousSecrets(prev => ({ ...prev, [field]: '' }));
    updateConfig({ ...updates, [field]: '' });
  };

  const handleOpenChange = (newOpen: boolean) => {
    if (!newOpen) {
      setPendingProfile(undefined);
      resetConnectionState();
    }
    onOpenChange(newOpen);
  };

  const usernameInput = (
    <div className="space-y-2">
      <Label htmlFor="username">{t('connectionDialog.label.username')}</Label>
      <Input
        id="username"
        readOnly={!!config.credentialId}
        placeholder={t('connectionDialog.placeholder.username')}
        value={config.username}
        onChange={(e) => updateConfig({ username: e.target.value })}
      />
    </div>
  );

  const chooseProtocol = (value: ConnectionConfig['protocol'] | 'WEB') => {
    if (value === 'WEB') {
      setWebMode(true);
      return;
    }
    setWebMode(false);
    if (value === config.protocol) return;
    const validAuthMethods = getAuthMethods(value);
    const currentAuthValid = validAuthMethods.includes(config.authMethod);
    const defaultPort = getDefaultPort(value);
    updateConfig({
      protocol: value,
      vncAuth: undefined,
      rdpAudio: undefined,
      rdpClipboard: undefined,
      credentialId: undefined,
      vncCredentialId: undefined,
      askForPassword: undefined,
      ...(config.askForPassword && { password: '' }),
      ...(value !== 'SSH' && { sudoCredentialId: undefined }),
      ...(value !== 'SSH' && value !== 'VNC' && { proxyCredentialId: undefined }),
      ...(value !== 'SSH' && value !== 'SFTP' && {
        tunnelCredentialId: undefined,
        jumpHosts: config.jumpHosts?.map(h => ({ ...h, credentialId: undefined })),
      }),
      ...(!currentAuthValid && { managedKeyId: undefined }),
      port: defaultPort,
      ...(!currentAuthValid && { authMethod: validAuthMethods[0] ?? 'password' }),
      ...(value !== 'FTP' && {
        ftpsEnabled: undefined,
        ftpsVerifyCert: undefined,
      }),
    });
    setDisplayValues(prev => ({ ...prev, port: defaultPortInput(value) }));
  };
  const chooseAuthentication = (value: ConnectionConfig['authMethod']) => {
    if (value === config.authMethod) return;
    updateConfig({
      authMethod: value, managedKeyId: undefined, credentialId: undefined,
      vncCredentialId: undefined, askForPassword: undefined,
      ...(config.askForPassword && { password: '' }),
    });
  };
  const authOptions = {
    password: { label: t('connectionDialog.authMethod.password'), description: t('nightShift.authPassword') },
    publickey: { label: t('connectionDialog.authMethod.publicKey'), description: t('nightShift.authKey') },
    auto: { label: t('openSsh.editor.auto'), description: t('nightShift.authAgent') },
    'keyboard-interactive': { label: t('connectionDialog.authMethod.keyboardInteractive'), description: t('nightShift.authPrompt') },
    anonymous: { label: t('connectionDialog.authMethod.anonymous'), description: t('nightShift.authGuest') },
  };
  const terminalOnlyControl = config.protocol === 'SSH' && (
    <div className="session-terminal-only">
      <div>
        <Label htmlFor="terminal-only">{t('connectionDialog.advanced.terminalOnly')}</Label>
        <p id="terminal-only-desc">{t('connectionDialog.advanced.terminalOnlyDesc')}</p>
      </div>
      <Switch id="terminal-only" aria-describedby="terminal-only-desc" checked={config.terminalOnly ?? false}
        onCheckedChange={enabled => updateConfig({ terminalOnly: enabled || undefined })} />
    </div>
  );
  const protocolPicker = (
    <div className="session-protocol space-y-1">
      <Label htmlFor="protocol">{t('connectionDialog.label.protocol')}</Label>
      <ChoiceStrip<ConnectionConfig['protocol'] | 'WEB'>
        label={t('connectionDialog.label.protocol')} value={webMode ? 'WEB' : config.protocol}
        onChange={chooseProtocol} disabled={isConnecting}
        options={[
          ...SUPPORTED_PROTOCOLS.map(value => ({ value, label: value })),
          ...(!editingConnection ? [{ value: 'WEB' as const, label: 'Web' }] : []),
        ]}
        compact={
          <Select
            value={webMode ? 'WEB' : config.protocol}
            disabled={isConnecting}
            onValueChange={chooseProtocol}
          >
            <SelectTrigger id="protocol">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SUPPORTED_PROTOCOLS.map(protocol => (
                <SelectItem key={protocol} value={protocol}>{protocol}</SelectItem>
              ))}
              {!editingConnection && <SelectItem value="WEB">Web</SelectItem>}
            </SelectContent>
          </Select>
        } />
    </div>
  );

  if (webMode && !editingConnection) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <WebConnectionForm
          initial={{ name: config.name, folder: connectionFolder, notes: config.notes }}
          protocolPicker={protocolPicker}
          onClose={() => onOpenChange(false)}
          onWebSaved={onWebSaved}
          onOpenWeb={onOpenWeb}
        />
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="session-dialog inset-0! m-auto! translate-x-0! translate-y-0! w-[min(900px,calc(100vw-2rem))] max-w-none h-[min(720px,calc(100dvh-2rem))] flex flex-col overflow-hidden p-0 gap-0">
        <DialogHeader className="px-6 py-5 pr-14 border-b border-border bg-sidebar/50">
          <div className="flex items-start gap-3">
            <div className="p-2 bg-primary/10 rounded-lg">
              <Server className="h-5 w-5 text-primary" />
            </div>
            <div>
              <DialogTitle>{editingConnection ? t('connectionDialog.title.edit') : t('connectionDialog.title.new')}</DialogTitle>
              <DialogDescription className="sr-only">
                {t(stream ? 'terminalStream.description' : 'connectionDialog.description')}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <Tabs defaultValue={editingConnection?.askForPassword && !isStreamProtocol(editingConnection.protocol) ? 'authentication' : 'connection'} className="session-sections min-h-0 flex-1 flex flex-col overflow-hidden">
          <TabsList className="w-full shrink-0 justify-start rounded-none border-b border-border bg-sidebar/30 h-auto p-0 px-4 overflow-x-auto">
            {CONNECTION_TABS.map(({ value, label, icon: Icon }) => {
              if (value !== 'connection' && (stream || !protocolSupported)) return null;
              if (value === 'forwarding' && config.protocol !== 'SSH') return null;
              return (
                <TabsTrigger
                  key={value}
                  ref={value === 'authentication' ? authTab : undefined}
                  value={value}
                  className="flex-none items-center gap-2 rounded-none border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none px-2.5 py-2.5 text-sm whitespace-nowrap"
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{t(label)}</span>
                </TabsTrigger>
              );
            })}
          </TabsList>

          <TabsContent value="connection" className="configuration-content min-h-0 flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-4 mt-0 bg-background/50">
            <Card className="session-overview">
              <CardContent>
                <div className="session-identity">
                  <div className="space-y-2">
                    <Label htmlFor="connection-name">{t('connectionDialog.label.connectionName')}</Label>
                    <Input
                      id="connection-name"
                      placeholder={t('connectionDialog.placeholder.connectionName')}
                      value={config.name}
                      onChange={(e) => updateConfig({ name: e.target.value })}
                    />
                  </div>
                  {protocolPicker}
                  {!editingConnection && saveAsConnection && <div className="session-folder space-y-2">
                    <Label htmlFor="connection-folder">{t('nightShift.folder')}</Label>
                    <Select value={connectionFolder} onValueChange={path => {
                      setSuggestion(undefined);
                      setConnectionFolder(path);
                    }}>
                      <SelectTrigger id="connection-folder" aria-label={t('connectionDialog.selectFolder')} className="w-full">
                        <SelectValue placeholder={t('connectionDialog.selectFolder')} />
                      </SelectTrigger>
                      <SelectContent>
                        {availableFolders.length > 0 ? (
                          availableFolders.map((folder) => (
                            <SelectItem key={folder} value={folder}>
                              {folder === 'All Connections' ? t('connectionDialog.allConnections') : folder}
                            </SelectItem>
                          ))
                        ) : (
                          <SelectItem value="All Connections">{t('connectionDialog.allConnections')}</SelectItem>
                        )}
                      </SelectContent>
                    </Select>
                  </div>}
                </div>

                {serial ? (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="sm:col-span-2 space-y-2">
                      <Label htmlFor="serial-device">{t('terminalStream.serialDevice')}</Label>
                      <Input
                        id="serial-device"
                        placeholder={t('terminalStream.devicePlaceholder')}
                        value={config.serialDevice ?? ''}
                        onChange={(e) => updateConfig({ serialDevice: e.target.value })}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="baud-rate">{t('terminalStream.baudRate')}</Label>
                      <Input
                        id="baud-rate"
                        type="number"
                        min={1}
                        max={MAX_BAUD_RATE}
                        value={displayValues.baudRate}
                        onChange={(e) => handleNumberInput('baudRate', e.target.value, baudRate => updateConfig({ baudRate }))}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="session-endpoint">
                    <div className="space-y-2">
                      <Label htmlFor="host">{t('connectionDialog.label.host')}</Label>
                      <Input
                        id="host"
                        placeholder={t('connectionDialog.placeholder.host')}
                        value={config.host}
                        onChange={(e) => updateConfig({ host: e.target.value })}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="port">{t('connectionDialog.label.port')}</Label>
                      <Input
                        id="port"
                        type="number"
                        min={1}
                        max={65535}
                        value={displayValues.port}
                        onChange={(e) => handleNumberInput('port', e.target.value, (n) => updateConfig({ port: n }))}
                      />
                    </div>
                  </div>
                )}

                {applySuggestion && (
                  <div className="flex min-w-0 items-center gap-2 rounded-md bg-muted px-3 py-1.5 text-sm">
                    <Key className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 break-all">
                      {t('folderCredentials.applied', {
                        name: credentials.find(c => c.id === suggestion.id)?.name ?? t('sharedManager.missing'),
                      })}
                    </span>
                    <Button type="button" variant="ghost" size="icon" className="shrink-0"
                      aria-label={t('folderCredentials.clear')} title={t('folderCredentials.clear')}
                      onClick={() => setSuggestion(undefined)}>
                      <X className="size-4" />
                    </Button>
                  </div>
                )}

                {stream && (
                  <p className="rounded-lg bg-muted p-3 text-sm">
                    {serial ? t('terminalStream.serialHint') : config.protocol === 'Telnet'
                      ? t('terminalStream.telnetWarning')
                      : t('terminalStream.rawWarning')}
                  </p>
                )}

                {isVnc && (
                  <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-4">
                    <div className="min-w-0 space-y-2">
                      <Label htmlFor="vnc-auth">{t('connectionDialog.vnc.auth')}</Label>
                      <Select
                        value={config.vncAuth ?? 'standard'}
                        disabled={isConnecting}
                        onValueChange={value => updateConfig({ vncAuth: value === 'macos' ? 'macos' : undefined })}
                      >
                        <SelectTrigger
                          id="vnc-auth"
                          aria-describedby="desktop-info"
                          className="min-h-9 data-[size=default]:h-auto whitespace-normal text-start py-1"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="standard">{t('connectionDialog.vnc.standard')}</SelectItem>
                          <SelectItem value="macos">{t('connectionDialog.vnc.macos')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="min-w-0 space-y-2">
                      <Label htmlFor="vnc-depth">{t('connectionDialog.label.colorDepth')}</Label>
                      <Select
                        value={config.vncColorDepth || '24'}
                        onValueChange={(value) => updateConfig({ vncColorDepth: value as ConnectionConfig['vncColorDepth'] })}
                      >
                        <SelectTrigger id="vnc-depth"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="24">{t('connectionDialog.vnc.trueColor')}</SelectItem>
                          <SelectItem value="16">{t('connectionDialog.vnc.highColor')}</SelectItem>
                          <SelectItem value="8">{t('connectionDialog.vnc.colors256')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                )}

                {!stream && !standardVnc && usernameInput}

                {/* RDP-specific: domain, display, audio and clipboard */}
                {config.protocol === 'RDP' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label htmlFor="rdp-domain">{t('connectionDialog.label.domain')}</Label>
                      <Input
                        id="rdp-domain"
                        readOnly={!!config.credentialId}
                        placeholder={t('connectionDialog.placeholder.domain')}
                        value={config.domain || ''}
                        onChange={(e) => updateConfig({ domain: e.target.value })}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label>{t('connectionDialog.label.displayResolution')}</Label>
                      <Select
                        value={config.rdpResolution || 'fit'}
                        onValueChange={(value) => updateConfig({ rdpResolution: value as ConnectionConfig['rdpResolution'] })}
                      >
                        <SelectTrigger aria-label={t('connectionDialog.label.displayResolution')}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="fit">{t('connectionDialog.rdp.fitToWindow')}</SelectItem>
                          <SelectItem value="1024x768">{t('connectionDialog.rdp.h1024x768')}</SelectItem>
                          <SelectItem value="1280x720">{t('connectionDialog.rdp.h1280x720')}</SelectItem>
                          <SelectItem value="1920x1080">{t('connectionDialog.rdp.h1920x1080')}</SelectItem>
                          <SelectItem value="2560x1440">{t('connectionDialog.rdp.h2560x1440')}</SelectItem>
                          <SelectItem value="retina">{t('connectionDialog.rdp.retina')}</SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {t(config.rdpResolution === 'retina' ? 'connectionDialog.rdp.retinaHint' : 'connectionDialog.rdp.balancedHint')}
                      </p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="rdp-scaling-mode">{t('connectionDialog.label.defaultScaling')}</Label>
                      <Select
                        value={normalizeRdpScalingPreference(config.rdpScalingMode)}
                        onValueChange={(value) => updateConfig({ rdpScalingMode: normalizeRdpScalingPreference(value) })}
                      >
                        <SelectTrigger id="rdp-scaling-mode">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="remember">{t('connectionDialog.rdp.rememberScaling')}</SelectItem>
                          <SelectItem value="fit">{t('connectionDialog.rdp.fitScaling')}</SelectItem>
                          <SelectItem value="native">{t('desktopToolbar.oneToOne')}</SelectItem>
                        </SelectContent>
                      </Select>
                      <div className="flex items-center justify-between gap-2 pt-2">
                        <Label htmlFor="rdp-audio">{t('connectionDialog.rdp.playAudio')}</Label>
                        <Switch
                          id="rdp-audio"
                          checked={config.rdpAudio === true}
                          onCheckedChange={(checked) => updateConfig({ rdpAudio: checked })}
                        />
                      </div>
                    </div>
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="rdp-clipboard">{t('connectionDialog.rdp.shareClipboard')}</Label>
                        <Switch
                          id="rdp-clipboard"
                          aria-describedby="rdp-clipboard-hint"
                          checked={config.rdpClipboard === true}
                          onCheckedChange={(checked) => updateConfig({ rdpClipboard: checked })}
                        />
                      </div>
                      <p id="rdp-clipboard-hint" className="text-xs leading-relaxed text-muted-foreground">
                        {t('connectionDialog.rdp.clipboardHint')}
                      </p>
                    </div>
                  </div>
                )}

                {/* Desktop protocol info */}
                {isDesktopProtocol(config.protocol) && (
                  <div className="p-4 bg-muted rounded-lg">
                    <div className="flex items-center gap-2 mb-2">
                      <Monitor className="h-4 w-4" />
                      <span className="font-medium">{t('connectionDialog.desktopInfo.title')}</span>
                    </div>
                    <p id="desktop-info" className="text-sm text-muted-foreground">
                      {config.protocol === 'RDP'
                        ? t('connectionDialog.desktopInfo.rdp')
                        : t(mac ? 'connectionDialog.vnc.macosInfo' : 'connectionDialog.desktopInfo.vnc')}
                    </p>
                  </div>
                )}

                {protocolSupported && !stream && !isDesktopProtocol(config.protocol) && (
                  <div className="session-auth">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <span>{t('connectionDialog.section.authentication')}</span>
                      <button type="button" className="inline-flex items-center gap-1 text-primary hover:underline"
                        onClick={() => authTab.current?.focus()}>
                        <Key className="size-3" />{t('nightShift.authDetails')}
                      </button>
                    </div>
                    <ChoiceStrip cards label={t('connectionDialog.section.authentication')} value={config.authMethod}
                      disabled={isConnecting} options={getAuthMethods(config.protocol).map(value => ({ value, ...authOptions[value] }))}
                      onChange={chooseAuthentication} />
                  </div>
                )}
                {terminalOnlyControl}
                <div className="space-y-2">
                  <Label htmlFor="notes">{t('connectionDialog.label.notes')}</Label>
                  <Textarea
                    id="notes"
                    placeholder={t('connectionDialog.placeholder.notes')}
                    value={config.notes ?? ''}
                    onChange={(e) => updateConfig({ notes: e.target.value })}
                  />
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="authentication" className="configuration-content min-h-0 flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-4 mt-0 bg-background/50">
            <Card className="gap-4 rounded-lg shadow-none">
              <CardHeader className="px-5 pt-5">
                <CardTitle className="flex items-center gap-2">
                  <Shield className="h-4 w-4" />
                  {mac ? t('connectionDialog.vnc.macos') : t('connectionDialog.section.authentication')}
                  {mac && <bdi className="truncate font-mono text-sm">{config.host}</bdi>}
                </CardTitle>
                <CardDescription>
                  {t(mac ? 'connectionDialog.vnc.macosInfo' : 'connectionDialog.section.authenticationDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4 px-5 last:pb-5">
                {mac ? usernameInput : (
                  <div className="space-y-2">
                    <Label>{t('connectionDialog.section.authentication')}</Label>
                    <Select
                      value={config.authMethod}
                      onValueChange={chooseAuthentication}
                    >
                      <SelectTrigger aria-label={t('connectionDialog.section.authentication')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {protocolSupported && getAuthMethods(config.protocol).map((method) => (
                          <SelectItem key={method} value={method}>
                            {authOptions[method].label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                {config.authMethod === 'auto' && <SshIdentityEditor value={config} onChange={updateConfig} />}

                {config.authMethod === 'password' && (
                  <div className="space-y-2">
                    {['SSH', 'SFTP', 'FTP', 'RDP', 'VNC'].includes(config.protocol) && (
                      <SharedCredentialPicker
                        id="credential-source"
                        role={t('connectionDialog.label.password')}
                        credentials={credentials}
                        selected={targetCredential}
                        kind={standardVnc ? 'password' : 'account'}
                        ask={!!config.askForPassword}
                        username={standardVnc ? undefined : config.username}
                        domain={config.protocol === 'RDP' ? config.domain : undefined}
                        typed={config.password}
                        onChange={(c, ask) => changeSource('password', {
                          credentialId: standardVnc ? undefined : c?.id,
                          vncCredentialId: standardVnc ? c?.id : undefined,
                          username: c?.username ?? config.username,
                          ...(config.protocol === 'RDP' && { domain: c ? c.domain : config.domain }),
                          askForPassword: ask || undefined,
                        })}
                      />
                    )}
                    {!targetCredential && <>
                      <Label htmlFor="password">{t('connectionDialog.label.password')}</Label>
                      {secretInput(
                        'password',
                        'password',
                        t('connectionDialog.label.password'),
                        t('connectionDialog.placeholder.password'),
                      )}
                    </>}
                  </div>
                )}

                {config.authMethod === 'publickey' && (
                  <div className="space-y-4">
                    <div className="space-y-2">
                      <Label htmlFor={config.managedKeyId ? "private-key-source" : "private-key"}>{t(config.managedKeyId ? 'managedKeys.source' : 'connectionDialog.label.privateKey')}</Label>
                      <ManagedKeyPicker
                        id="private-key-source"
                        selected={config.managedKeyId}
                        onChange={(managedKeyId) => {
                          updateConfig({ managedKeyId, privateKeyPath: '', passphrase: '', identityFiles: undefined });
                          setRemovedSecrets(previous => [...previous.filter(f => f !== 'passphrase'), 'passphrase']);
                        }}
                      />
                      {!config.managedKeyId && (
                        <KeyPathInput
                          id="private-key"
                          placeholder={t('connectionDialog.placeholder.privateKey')}
                          value={config.privateKeyPath ?? ''}
                          onChange={(privateKeyPath) => updateConfig({ privateKeyPath })}
                        />
                      )}
                    </div>
                    {!config.managedKeyId && <div className="space-y-2">
                      <Label htmlFor="passphrase">{t('connectionDialog.label.passphrase')}</Label>
                      {secretInput(
                        'passphrase',
                        'passphrase',
                        t('connectionDialog.label.passphrase'),
                        t('connectionDialog.placeholder.passphrase'),
                      )}
                    </div>}
                  </div>
                )}

                {config.authMethod === 'anonymous' && (
                  <div className="p-4 bg-muted rounded-lg">
                    <p className="text-sm text-muted-foreground">
                      {t('connectionDialog.securityNote.anonymous')}
                    </p>
                  </div>
                )}

                {config.protocol === 'FTP' && (
                  <>
                    <Separator />
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <Label>{t('connectionDialog.ftp.enableFtps')}</Label>
                        <p className="text-sm text-muted-foreground">
                          {t('connectionDialog.ftp.enableFtpsDesc')}
                        </p>
                      </div>
                      <Switch
                        aria-label={t('connectionDialog.ftp.enableFtps')}
                        checked={config.ftpsEnabled ?? false}
                        onCheckedChange={(checked) => updateConfig({ ftpsEnabled: checked })}
                      />
                    </div>
                    {config.ftpsEnabled && (
                      <>
                        <Separator />
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="space-y-0.5">
                            <Label>{t('connectionDialog.ftp.verifyCert')}</Label>
                            <p className="text-sm text-muted-foreground">
                              {t('connectionDialog.ftp.verifyCertDesc')}
                            </p>
                          </div>
                          <Switch
                            aria-label={t('connectionDialog.ftp.verifyCert')}
                            checked={config.ftpsVerifyCert ?? true}
                            onCheckedChange={(checked) => updateConfig({ ftpsVerifyCert: checked })}
                          />
                        </div>
                      </>
                    )}
                  </>
                )}

                {!['SFTP', 'FTP', 'RDP', 'VNC'].includes(config.protocol) && (
                  <div className="space-y-2">
                    {config.protocol === 'SSH' && <SharedCredentialPicker
                      id="sudo-credential-source"
                      role={t('connectionDialog.label.sudoPassword')}
                      credentials={credentials}
                      selected={config.sudoCredentialId}
                      kind="either"
                      typed={config.sudoPassword}
                      onChange={c => changeSource('sudoPassword', { sudoCredentialId: c?.id })}
                    />}
                    {!config.sudoCredentialId && <>
                      <Label htmlFor="sudo-password">{t('connectionDialog.label.sudoPassword')}</Label>
                      {secretInput(
                        'sudoPassword',
                        'sudo-password',
                        t('connectionDialog.label.sudoPassword'),
                        t('connectionDialog.placeholder.sudoPassword'),
                      )}
                    </>}
                    <p className="text-xs text-muted-foreground">{t('connectionDialog.hint.sudoPassword')}</p>
                  </div>
                )}

                {config.authMethod !== 'keyboard-interactive' && (
                  <div className="p-4 bg-muted rounded-lg">
                    <div className="flex items-center gap-2 mb-2">
                      <Key className="h-4 w-4" />
                      <span className="font-medium">{t('connectionDialog.securityNote.title')}</span>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {config.authMethod === 'password' ? (
                        <>{t('connectionDialog.securityNote.password')}</>
                      ) : config.authMethod === 'anonymous' ? (
                        <>{t('connectionDialog.securityNote.anonymous')}</>
                      ) : (
                        <>{t('connectionDialog.securityNote.publicKey')}</>
                      )}
                    </p>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="proxy" className="configuration-content min-h-0 flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-4 mt-0 bg-background/50">
            <Card className="gap-4 rounded-lg shadow-none">
              <CardHeader className="px-5 pt-5">
                <CardTitle className="flex items-center gap-2">
                  <Network className="h-4 w-4" />
                  {t('connectionDialog.section.proxySettings')}
                </CardTitle>
                <CardDescription>
                  {t('connectionDialog.section.proxySettingsDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4 px-5 last:pb-5">
                <div className="space-y-2">
                  <Label>{t('connectionDialog.label.proxyType')}</Label>
                  <Select
                    value={config.proxyType}
                    onValueChange={(value: string) => updateConfig({
                      proxyType: value as ConnectionConfig['proxyType'],
                      ...(value === 'none' && { proxyCredentialId: undefined }),
                    })}
                  >
                    <SelectTrigger aria-label={t('connectionDialog.label.proxyType')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">{t('connectionDialog.proxy.noProxy')}</SelectItem>
                      <SelectItem value="http">{t('connectionDialog.proxy.httpProxy')}</SelectItem>
                      <SelectItem value="socks4">{t('connectionDialog.proxy.socks4')}</SelectItem>
                      <SelectItem value="socks5">{t('connectionDialog.proxy.socks5')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {config.proxyType !== 'none' && (
                  <>
                    <div className="grid grid-cols-3 gap-4">
                      <div className="col-span-2 space-y-2">
                        <Label htmlFor="proxy-host">{t('connectionDialog.label.proxyHost')}</Label>
                        <Input
                          id="proxy-host"
                          placeholder={t('connectionDialog.placeholder.proxyHost')}
                          value={config.proxyHost}
                          onChange={(e) => updateConfig({ proxyHost: e.target.value })}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="proxy-port">{t('connectionDialog.label.proxyPort')}</Label>
                        <Input
                          id="proxy-port"
                          type="number"
                          value={displayValues.proxyPort}
                          onChange={(e) => handleNumberInput('proxyPort', e.target.value, (n) => updateConfig({ proxyPort: n }))}
                        />
                      </div>
                    </div>

                    {(config.protocol === 'SSH' || isVnc) && <SharedCredentialPicker
                      id="proxy-credential-source"
                      role={t('connectionDialog.label.proxyPassword')}
                      credentials={credentials}
                      selected={config.proxyCredentialId}
                      kind="account"
                      username={config.proxyUsername}
                      typed={config.proxyPassword}
                      onChange={c => changeSource('proxyPassword', {
                        proxyCredentialId: c?.id,
                        proxyUsername: c?.username ?? config.proxyUsername,
                      })}
                    />}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <Label htmlFor="proxy-username">{t('connectionDialog.label.proxyUsername')}</Label>
                        <Input
                          id="proxy-username"
                          readOnly={!!config.proxyCredentialId}
                          placeholder={t('connectionDialog.placeholder.proxyUsername')}
                          value={config.proxyUsername}
                          onChange={(e) => updateConfig({ proxyUsername: e.target.value })}
                        />
                      </div>
                      {!config.proxyCredentialId && <div className="space-y-2">
                        <Label htmlFor="proxy-password">{t('connectionDialog.label.proxyPassword')}</Label>
                        {secretInput(
                          'proxyPassword',
                          'proxy-password',
                          t('connectionDialog.label.proxyPassword'),
                          t('connectionDialog.placeholder.proxyPassword'),
                        )}
                      </div>}
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="tunnel" className="configuration-content min-h-0 flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-4 mt-0 bg-background/50">
            {(() => {
              const canTunnel = config.protocol === 'SSH' || config.protocol === 'SFTP';
              if (!canTunnel) {
                return (
                  <Card className="gap-4 rounded-lg shadow-none">
                    <CardHeader className="px-5 pt-5">
                      <CardTitle className="flex items-center gap-2">
                        <Waypoints className="h-4 w-4" />
                        {t('connectionDialog.section.tunnelSettings')}
                      </CardTitle>
                      <CardDescription>
                        {t('connectionDialog.section.noTunnelForProtocol', { protocol: config.protocol })}
                      </CardDescription>
                    </CardHeader>
                  </Card>
                );
              }

              if (config.jumpHosts !== undefined) return (
                <Card className="gap-4 rounded-lg shadow-none">
                  <CardHeader><CardTitle>{t('openSsh.fields.jumpHosts')}</CardTitle></CardHeader>
                  <CardContent>
                    <SshJumpHostsEditor
                      value={config.jumpHosts}
                      allowKeyboardInteractive={config.protocol === 'SSH'}
                      credentials={credentials}
                      onChangeSource={hop => removedHopPasswords.current.add(hopIdentity(hop))}
                      onChange={jumpHosts => updateConfig({ jumpHosts })}
                    />
                  </CardContent>
                </Card>
              );

              return (
                <Card className="gap-4 rounded-lg shadow-none">
                  <CardHeader className="px-5 pt-5">
                    <CardTitle className="flex items-center gap-2">
                      <Waypoints className="h-4 w-4" />
                      {t('connectionDialog.section.tunnelSettings')}
                    </CardTitle>
                    <CardDescription>
                      {t('connectionDialog.section.tunnelSettingsDesc')}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4 px-5 last:pb-5">
                    <Button variant="outline" onClick={() => {
                      // The ordered route owns authentication from now on.
                      // Retained secrets move with the hop in previousJumpHosts.
                      const clear = { tunnelPassword: '', tunnelPassphrase: '' };
                      setPreviousSecrets(prev => ({ ...prev, ...clear }));
                      updateConfig({
                        ...clear, jumpHosts: legacyJump(config) ?? [],
                        tunnelCredentialId: undefined, tunnelManagedKeyId: undefined, tunnelLoginPolicy: undefined, tunnelEnabled: false,
                      });
                    }}>
                      {t('openSsh.editor.editChain')}
                    </Button>

                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <Label>{t('connectionDialog.tunnel.enable')}</Label>
                        <p className="text-sm text-muted-foreground">
                          {t('connectionDialog.tunnel.enableDesc')}
                        </p>
                      </div>
                      <Switch
                        aria-label={t('connectionDialog.tunnel.enable')}
                        checked={config.tunnelEnabled ?? false}
                        onCheckedChange={(checked) => updateConfig({
                          tunnelEnabled: checked,
                          ...(!checked && { tunnelCredentialId: undefined }),
                        })}
                      />
                    </div>

                    {config.tunnelEnabled && (
                      <>
                        <Separator />
                        <div className="grid grid-cols-3 gap-4">
                          <div className="col-span-2 space-y-2">
                            <Label htmlFor="tunnel-host">{t('connectionDialog.label.tunnelHost')}</Label>
                            <Input
                              id="tunnel-host"
                              placeholder={t('connectionDialog.placeholder.tunnelHost')}
                              value={config.tunnelHost}
                              onChange={(e) => updateConfig({ tunnelHost: e.target.value })}
                            />
                          </div>
                          <div className="space-y-2">
                            <Label htmlFor="tunnel-port">{t('connectionDialog.label.tunnelPort')}</Label>
                            <Input
                              id="tunnel-port"
                              type="number"
                              value={displayValues.tunnelPort}
                              onChange={(e) => handleNumberInput('tunnelPort', e.target.value, (n) => updateConfig({ tunnelPort: n }))}
                            />
                          </div>
                        </div>

                        <div className="space-y-2">
                          <Label htmlFor="tunnel-username">{t('connectionDialog.label.tunnelUsername')}</Label>
                          <Input
                            id="tunnel-username"
                            readOnly={!!config.tunnelCredentialId}
                            placeholder={t('connectionDialog.placeholder.tunnelUsername')}
                            value={config.tunnelUsername}
                            onChange={(e) => updateConfig({ tunnelUsername: e.target.value })}
                          />
                        </div>

                        <div className="space-y-2">
                          <Label>{t('connectionDialog.label.tunnelAuthMethod')}</Label>
                          <Select
                            value={config.tunnelAuthMethod}
                            onValueChange={(value: string) => updateConfig({
                              tunnelAuthMethod: value as ConnectionConfig['tunnelAuthMethod'],
                              tunnelManagedKeyId: undefined, tunnelCredentialId: undefined,
                            })}
                          >
                            <SelectTrigger aria-label={t('connectionDialog.label.tunnelAuthMethod')}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="password">{t('connectionDialog.authMethod.password')}</SelectItem>
                              {config.protocol === 'SSH' && <SelectItem value="keyboard-interactive">{t('connectionDialog.authMethod.keyboardInteractive')}</SelectItem>}
                              <SelectItem value="publickey">{t('connectionDialog.authMethod.publicKey')}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>

                        <LoginPolicySelect id="tunnel-login-policy" value={config.tunnelLoginPolicy}
                          manualDefault={config.tunnelAuthMethod === 'keyboard-interactive'}
                          onChange={tunnelLoginPolicy => updateConfig({ tunnelLoginPolicy })} />
                        {config.tunnelAuthMethod === 'password' && (
                          <div className="space-y-2">
                            <SharedCredentialPicker
                              id="tunnel-credential-source"
                              role={t('connectionDialog.label.tunnelPassword')}
                              credentials={credentials}
                              selected={config.tunnelCredentialId}
                              kind="account"
                              username={config.tunnelUsername}
                              typed={config.tunnelPassword}
                              onChange={c => changeSource('tunnelPassword', {
                                tunnelCredentialId: c?.id,
                                tunnelUsername: c?.username ?? config.tunnelUsername,
                              })}
                            />
                            {!config.tunnelCredentialId && <>
                              <Label htmlFor="tunnel-password">{t('connectionDialog.label.tunnelPassword')}</Label>
                              {secretInput(
                                'tunnelPassword',
                                'tunnel-password',
                                t('connectionDialog.label.tunnelPassword'),
                                t('connectionDialog.placeholder.tunnelPassword'),
                              )}
                            </>}
                          </div>
                        )}

                        {config.tunnelAuthMethod === 'publickey' && (
                          <>
                            <div className="space-y-2">
                              <Label htmlFor={config.tunnelManagedKeyId ? "tunnel-key-source" : "tunnel-key"}>{t(config.tunnelManagedKeyId ? 'managedKeys.source' : 'connectionDialog.label.tunnelKeyPath')}</Label>
                              <ManagedKeyPicker
                                id="tunnel-key-source"
                                selected={config.tunnelManagedKeyId}
                                onChange={(tunnelManagedKeyId) => {
                                  updateConfig({ tunnelManagedKeyId, tunnelKeyPath: '', tunnelPassphrase: '' });
                                  setRemovedSecrets(previous => [...previous.filter(f => f !== 'tunnelPassphrase'), 'tunnelPassphrase']);
                                }}
                              />
                              {!config.tunnelManagedKeyId && <KeyPathInput
                                id="tunnel-key"
                                placeholder={t('connectionDialog.placeholder.tunnelKeyPath')}
                                value={config.tunnelKeyPath ?? ''}
                                onChange={(tunnelKeyPath) => updateConfig({ tunnelKeyPath })}
                              />}
                            </div>
                            {!config.tunnelManagedKeyId && <div className="space-y-2">
                              <Label htmlFor="tunnel-passphrase">{t('connectionDialog.label.tunnelPassphrase')}</Label>
                              {secretInput(
                                'tunnelPassphrase',
                                'tunnel-passphrase',
                                t('connectionDialog.label.tunnelPassphrase'),
                                t('connectionDialog.placeholder.tunnelPassphrase'),
                              )}
                            </div>}
                          </>
                        )}
                      </>
                    )}
                  </CardContent>
                </Card>
              );
            })()}
          </TabsContent>

          {config.protocol === 'SSH' && (
            <TabsContent value="forwarding" className="configuration-content min-h-0 flex-1 overflow-y-auto px-4 sm:px-6 py-5 mt-0 bg-background/50">
              {editingConnection || saveAsConnection ? (
                <ForwardRuleList
                  savedConnectionId={editingConnection?.id}
                  rules={config.forwardRules ?? []}
                  onChange={forwardRules => updateConfig({ forwardRules })}
                />
              ) : (
                <p className="text-sm text-muted-foreground">{t('portForwarding.requiresSavedConnection')}</p>
              )}
            </TabsContent>
          )}

          <TabsContent value="advanced" className="configuration-content min-h-0 flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-4 mt-0 bg-background/50">
            {(config.protocol === 'SSH' || config.protocol === 'SFTP') && (
              <div className="space-y-2">
                <Label htmlFor="ssh-connect-timeout">{t('openSsh.fields.connectTimeout')}</Label>
                <Input
                  id="ssh-connect-timeout"
                  type="number"
                  min={1}
                  placeholder={t('openSsh.editor.appDefault')}
                  value={config.connectTimeout ?? ''}
                  onChange={e => updateConfig({ connectTimeout: e.target.value ? Number(e.target.value) : undefined })}
                />
              </div>
            )}

            {(() => {
              const hiddenFields = getHiddenFields(config.protocol);
              const isCompHidden = hiddenFields.includes('compression');
              const isKaHidden = hiddenFields.includes('keepAliveInterval');
              const isAllHidden = isCompHidden && isKaHidden;

              if (isAllHidden) {
                return (
                  <Card className="gap-4 rounded-lg shadow-none">
                    <CardHeader className="px-5 pt-5">
                      <CardTitle className="flex items-center gap-2">
                        <TerminalIcon className="h-4 w-4" />
                        {t('connectionDialog.section.advancedOptions')}
                      </CardTitle>
                      <CardDescription>
                        {t('connectionDialog.section.noAdvancedOptions', { protocol: config.protocol })}
                      </CardDescription>
                    </CardHeader>
                  </Card>
                );
              }

              return (
                <Card className="gap-4 rounded-lg shadow-none">
                  <CardHeader className="px-5 pt-5">
                      <CardTitle className="flex items-center gap-2">
                        <TerminalIcon className="h-4 w-4" />
                        {t('connectionDialog.section.advancedSsh')}
                      </CardTitle>
                      <CardDescription>
                        {t('connectionDialog.section.advancedSshDesc')}
                      </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4 px-5 last:pb-5">
                    <div className="space-y-4">
                      {terminalOnlyControl}
                      {config.protocol === 'SSH' && (
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0 space-y-0.5">
                            <Label htmlFor="tmux-restore">{t('connectionDialog.advanced.tmuxRestore')}</Label>
                            <p id="tmux-restore-desc" className="text-sm text-muted-foreground">
                              {t('connectionDialog.advanced.tmuxRestoreDesc')}
                            </p>
                          </div>
                          <Switch
                            id="tmux-restore"
                            aria-describedby="tmux-restore-desc"
                            disabled={!canRestoreTmux}
                            checked={canRestoreTmux && (tmuxChange?.enabled ?? (savedTmuxRoute === tmuxRoute))}
                            onCheckedChange={enabled => { if (tmuxRoute) setTmuxEdit({ route: tmuxRoute, enabled }); }}
                          />
                        </div>
                      )}
                      {config.protocol === 'SSH' && (
                        <LoginPolicySelect id="ssh-login-policy" value={config.loginPolicy}
                          manualDefault={!!config.terminalOnly || config.authMethod === 'keyboard-interactive'}
                          onChange={loginPolicy => updateConfig({ loginPolicy })} />
                      )}
                      {manualHop && (
                        <p className="break-words text-sm text-muted-foreground">{t('sshLogin.manualHop', { host: manualHop })}</p>
                      )}
                      {!isCompHidden && (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="space-y-0.5">
                            <Label>{t('connectionDialog.advanced.enableCompression')}</Label>
                            <p className="text-sm text-muted-foreground">
                              {t('connectionDialog.advanced.enableCompressionDesc')}
                            </p>
                          </div>
                          <Switch
                            aria-label={t('connectionDialog.advanced.enableCompression')}
                            checked={config.compression}
                            onCheckedChange={(checked) => updateConfig({ compression: checked })}
                          />
                        </div>
                      )}

                      {!isCompHidden && !isKaHidden && <Separator />}

                      {!isKaHidden && (
                        <>
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="space-y-0.5">
                              <Label>{t('connectionDialog.advanced.keepAlive')}</Label>
                              <p className="text-sm text-muted-foreground">
                                {t('connectionDialog.advanced.keepAliveDesc')}
                              </p>
                            </div>
                            <Switch
                              aria-label={t('connectionDialog.advanced.keepAlive')}
                              checked={config.keepAlive}
                              onCheckedChange={(checked) => updateConfig({ keepAlive: checked })}
                            />
                          </div>

                          {config.keepAlive && (
                            <div className="grid grid-cols-2 gap-4 ml-4">
                              <div className="space-y-2">
                                <Label htmlFor="keep-alive-interval">{t('connectionDialog.label.keepAliveInterval')}</Label>
                                <Input
                                  id="keep-alive-interval"
                                  type="number"
                                  value={displayValues.keepAliveInterval}
                                  onChange={(e) => handleNumberInput('keepAliveInterval', e.target.value, (n) => updateConfig({ keepAliveInterval: n }))}
                                />
                              </div>
                              <div className="space-y-2">
                                <Label htmlFor="max-count">{t('connectionDialog.label.maxCount')}</Label>
                                <Input
                                  id="max-count"
                                  type="number"
                                  value={displayValues.serverAliveCountMax}
                                  onChange={(e) => handleNumberInput('serverAliveCountMax', e.target.value, (n) => updateConfig({ serverAliveCountMax: n }))}
                                />
                              </div>
                            </div>
                          )}
                        </>
                      )}

                      <Separator />

                      {/* X11 Forwarding */}
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="space-y-0.5">
                            <Label htmlFor="x11-enable">{t('connectionDialog.x11.enable')}</Label>
                            <p className="text-sm text-muted-foreground">
                              {t('connectionDialog.x11.enableDesc')}
                            </p>
                          </div>
                          <Switch
                            id="x11-enable"
                            checked={config.x11?.enabled ?? false}
                            onCheckedChange={(checked) =>
                              setConfig((c) => ({
                                ...c,
                                x11: {
                                  enabled: checked,
                                  display: c.x11?.display,
                                },
                              }))
                            }
                          />
                        </div>

                        {config.x11?.enabled && (
                          <>
                            <div className="grid gap-1 ml-4">
                              <Label htmlFor="x11-display">{t('connectionDialog.x11.displayOverride')}</Label>
                              <Input
                                id="x11-display"
                                placeholder={t('connectionDialog.x11.displayPlaceholder')}
                                value={config.x11.display ?? ''}
                                onChange={(e) =>
                                  setConfig((c) => ({
                                    ...c,
                                    x11: {
                                      enabled: c.x11?.enabled ?? false,
                                      display: e.target.value || undefined,
                                    },
                                  }))
                                }
                              />
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  </CardContent>
                </Card>
              );
            })()}
          </TabsContent>


        </Tabs>

        <DialogFooter className="px-4 sm:px-6 py-4 border-t border-border bg-sidebar/50 flex-col sm:flex-col">
          <div className="session-footer w-full">
            {/* Save as Connection Option - Only show for new connections */}
            {!editingConnection && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Switch
                    id="save-connection"
                    checked={saveAsConnection}
                    onCheckedChange={setSaveAsConnection}
                  />
                  <Label htmlFor="save-connection" className="text-sm cursor-pointer">
                    {t('connectionDialog.saveAsConnection')}
                  </Label>
                </div>
              </div>
            )}
            {!stream && !isPasswordSavingAllowed() && (
              <p className="text-xs text-muted-foreground">
                {t('connectionDialog.passwordSavingDisabledHint')}
              </p>
            )}

            {clearsCredentials && (
              <p role="status" className="text-sm text-muted-foreground">
                {t('terminalStream.clearsCredentials')}
              </p>
            )}
            {(endpointError || invalidHopFamily) && (
              <p role="status" className="text-sm text-muted-foreground">
                {endpointError || t('openSsh.addressFamily.firstHopOnly')}
              </p>
            )}

            {/* Action Buttons */}
            <div className="session-buttons flex justify-end gap-2">
              <Button
                variant={isConnecting ? "destructive" : "outline"}
                onClick={() => handleOpenChange(false)}
              >
                {t('connectionDialog.button.cancel')}
              </Button>
              {editingConnection ? (
                <Button onClick={handleSave} disabled={!canSubmit} className="min-w-[140px]">
                  {t(!stream && pendingLogin && (config.askForPassword || config.protocol === 'SSH' || isDesktopProtocol(config.protocol)) ? 'connectionDialog.button.connect' : 'connectionDialog.button.save')}
                </Button>
              ) : (
                <>
                  {saveAsConnection && <Button variant="outline" onClick={() => void handleConnect(true)}
                    disabled={!canSubmit || isConnecting}>{t('workbench.saveOnly')}</Button>}
                  <Button onClick={() => void handleConnect()} disabled={!canSubmit || isConnecting} className="min-w-[140px]">
                    {isConnecting ? t('connectionDialog.button.connecting') : t('connectionDialog.button.connect')}
                  </Button>
                </>
              )}
            </div>
          </div>
        </DialogFooter>
        {pendingProfile && (
          <Dialog open onOpenChange={visible => { if (!visible) setPendingProfile(undefined); }}>
            <DialogContent className="inset-0! m-auto! translate-x-0! translate-y-0! max-h-[90dvh] overflow-auto">
              <DialogHeader><DialogTitle>{t('loginPolicySync.title')}</DialogTitle></DialogHeader>
              <LoginPolicyWarning changes={pendingProfile.changes} />
              <DialogFooter>
                <Button variant="outline" onClick={() => setPendingProfile(undefined)}>{t('common.cancel')}</Button>
                <Button onClick={confirmProfile}>{t('loginPolicySync.confirm')}</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </DialogContent>
    </Dialog>
  );
}
