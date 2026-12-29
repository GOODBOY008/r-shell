import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { LoginPolicyReviewError, type LoginPolicyChange } from '@/lib/login-policy-review';
import { LoginPolicyWarning } from '../login-policy-warning';
import { notify } from '@/lib/notifications';
import { writeText as writeClipboardText } from '@tauri-apps/plugin-clipboard-manager';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Switch } from '../ui/switch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Separator } from '../ui/separator';
import { Checkbox } from '../ui/checkbox';
import { PasswordInput } from '../ui/password-input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Monitor, Upload, Download, RefreshCw, Copy, Info } from 'lucide-react';
import {
  applyConfigBundle,
  bundleHasCredentials,
  exportAllConfig,
  pickConfigBundle,
  WrongPassphraseError,
  type ConfigBundle,
  type ImportResult,
} from '@/lib/config-export-import';
import {
  DEFAULT_UPDATE_CONTEXT,
  isCurrentChannelEligible,
  type UpdateContext,
} from '@/lib/update-channel';
import { refreshSyncStatus } from '@/lib/config-sync/controller';
import { englishText, settingMatchesQuery } from './shared';

/** Shortest export passphrase accepted; it is the only thing protecting the block. */
const MIN_PASSPHRASE_LENGTH = 8;

interface AdvancedSectionProps {
  appVersion: string | null;
  updateContext: UpdateContext | null;
  checkUpdates: boolean;
  updateChannel: string;
  updateProxy: string;
  onChange: (key: 'checkUpdates' | 'updateChannel' | 'updateProxy', value: unknown) => void;
  /** Save the modal, then run the manual update check (Check Now flow). */
  onSaveAndCheckForUpdates: () => void;
  /** Reload appearance/editor state after a config import changed them. */
  onConfigImported: () => void;
  query: string;
}

export function AdvancedSection({
  appVersion,
  updateContext,
  checkUpdates,
  updateChannel,
  updateProxy,
  onChange,
  onSaveAndCheckForUpdates,
  onConfigImported,
  query,
}: AdvancedSectionProps) {
  const { t } = useTranslation();
  const [importMerge, setImportMerge] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [includeCredentials, setIncludeCredentials] = useState(false);
  const [includeKeys, setIncludeKeys] = useState(false);
  const [portableIds, setPortableIds] = useState<string[] | null>(null);
  const [keyListFailed, setKeyListFailed] = useState(false);
  useEffect(() => {
    if (!includeKeys) return;
    let active = true;
    void invoke<{ id: string; portable: boolean }[]>('managed_key_list').then(keys => {
      if (active) setPortableIds(keys.filter(key => key.portable).map(key => key.id));
    }).catch(() => { if (active) setKeyListFailed(true); });
    return () => { active = false; };
  }, [includeKeys]);

  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportPassphraseRepeat, setExportPassphraseRepeat] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [passphrasePrompt, setPassphrasePrompt] = useState({ open: false, wrong: false });
  const passphraseResolver = useRef<((answer: string | null | undefined) => void) | null>(null);

  const [policyChanges, setPolicyChanges] = useState<LoginPolicyChange[]>([]);
  const policyAnswer = useRef<((answer: boolean) => void) | null>(null);
  const confirmLoginPolicy = (changes: LoginPolicyChange[]) => new Promise<boolean>(resolve => {
    policyAnswer.current = resolve;
    setPolicyChanges(changes);
  });
  const answerPolicy = (allow: boolean) => {
    setPolicyChanges([]);
    policyAnswer.current?.(allow);
    policyAnswer.current = null;
  };
  useEffect(() => () => {
    policyAnswer.current?.(false);
    passphraseResolver.current?.(undefined);
  }, []);

  const encryptedExport = includeCredentials || includeKeys;
  const passphraseMismatch = encryptedExport && exportPassphrase !== exportPassphraseRepeat;
  const exportBlocked =
    (includeKeys && !portableIds?.length) ||
    (encryptedExport && (exportPassphrase.length < MIN_PASSPHRASE_LENGTH || passphraseMismatch));

  /**
   * Ask for the credentials passphrase. Resolves the passphrase, `null` for
   * "Skip credentials", or `undefined` when the dialog was dismissed (Esc,
   * overlay, X), which cancels the import instead of importing without secrets.
   */
  const askPassphrase = (wrong: boolean) =>
    new Promise<string | null | undefined>((resolve) => {
      passphraseResolver.current = resolve;
      setImportPassphrase('');
      setPassphrasePrompt({ open: true, wrong });
    });
  const answerPassphrase = (answer: string | null | undefined) => {
    setPassphrasePrompt({ open: false, wrong: false });
    setImportPassphrase('');
    passphraseResolver.current?.(answer);
    passphraseResolver.current = null;
  };

  const currentChannelEligible = isCurrentChannelEligible(updateContext ?? DEFAULT_UPDATE_CONTEXT);
  const homebrewManaged = updateContext?.homebrewManaged ?? false;
  const channelValue =
    updateChannel === 'current' && currentChannelEligible ? 'current' : 'stable';

  const handleExportConfig = async () => {
    setIsExporting(true);
    try {
      const saved = await exportAllConfig({
        credentialsPassphrase: includeCredentials ? exportPassphrase : undefined,
        ...(includeKeys && portableIds && { managedKeys: { passphrase: exportPassphrase, expectedIds: portableIds } }),
      });
      if (saved) {
        notify.success(t('settings.advanced.exportSuccess'));
      } else {
        notify.info(t('settings.advanced.exportCancelled'));
      }
    } catch (error) {
      if (String(error).includes('BACKUP_KEYS_CHANGED')) {
        notify.error(t('settings.advanced.managedKeysChanged'));
        return;
      }
      console.error('[export-config]', error);
      notify.error(t('settings.advanced.exportFailed'), {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      // A typed passphrase never outlives the attempt, whatever its outcome.
      setExportPassphrase('');
      setExportPassphraseRepeat('');
      setIncludeKeys(false);
      setPortableIds(null);
      setIsExporting(false);
    }
  };

  // A wrong passphrase re-opens the prompt; skipping imports everything else;
  // dismissing the prompt cancels (null result).
  const applyBundle = async (
    bundle: ConfigBundle,
    passphrase: string | null | undefined,
  ): Promise<ImportResult | null> => {
    if (passphrase === undefined) return null;
    try {
      return await applyConfigBundle(bundle, {
        merge: importMerge, confirmLoginPolicy,
        credentialsPassphrase: passphrase ?? undefined,
        skipCredentials: passphrase === null,
      });
    } catch (error) {
      if (error instanceof LoginPolicyReviewError && error.reason === 'cancelled') return null;
      if (error instanceof WrongPassphraseError) {
        return applyBundle(bundle, await askPassphrase(true));
      }
      throw error;
    }
  };

  const handleImportConfig = async () => {
    setIsImporting(true);
    try {
      const bundle = await pickConfigBundle();
      if (!bundle) {
        notify.info(t('settings.advanced.importCancelled'));
        return;
      }
      const passphrase = bundleHasCredentials(bundle) ? await askPassphrase(false) : null;
      const result = await applyBundle(bundle, passphrase);
      if (!result) {
        notify.info(t('settings.advanced.importCancelled'));
        return;
      }
      const summary = [
        t('settings.advanced.importSuccessDesc', {
          connections: result.connections,
          profiles: result.profiles,
        }),
      ];
      if (result.credentials > 0) {
        summary.push(t('settings.advanced.importCredentialsRestored', { count: result.credentials }));
      }
      if (result.syncStorage === 'restored') {
        summary.push(t('settings.advanced.importSyncStorageRestored'));
        // Show the restored storage in the Cloud sync section right away.
        void refreshSyncStatus().catch((error: unknown) => console.warn('[config-sync] status refresh failed:', error));
      } else if (result.syncStorage === 'kept') {
        summary.push(t('settings.advanced.importSyncStorageKept'));
      }
      notify.success(t('settings.advanced.importSuccess'), { description: summary.join(' ') });
      onConfigImported();
    } catch (error) {
      console.error('[import-config]', error);
      notify.error(t('settings.advanced.importFailed'), {
        description: error instanceof LoginPolicyReviewError ? t('loginPolicySync.stale')
          : error instanceof Error ? error.message : String(error),
      });
    } finally {
      setIsImporting(false);
    }
  };

  // t() is strictly keyed off en.json; the search helper takes dynamic keys,
  // so widen it once at this boundary.
  const tt = t as unknown as (key: string) => string;
  const show = (labelKey: string, ...aliases: string[]) =>
    settingMatchesQuery(query, [tt(labelKey), englishText(labelKey), ...aliases]);

  const showUpdates = show('settings.updates.channel.label', 'update channel proxy check version');
  const showBackup = show('settings.advanced.configBackup', 'export import backup config');

  if (!showUpdates && !showBackup) {
    return null;
  }

  return (
    <>
    <Card className="gap-4 rounded-lg shadow-none">
      <CardHeader className="px-4 pt-4">
        <CardTitle className="flex items-center gap-2">
          <Monitor className="h-4 w-4" />
          {t('settings.advanced.title')}
        </CardTitle>
        <CardDescription>
          {t('settings.advanced.desc')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 px-4 last:pb-4">
        {showUpdates && (
          <>
            <Separator />

            {/* Current app version — visible on every platform (issue #166) */}
            <div className="flex items-center justify-between gap-4">
              <div className="space-y-0.5">
                <Label>{t('settings.advanced.version')}</Label>
                <p className="text-sm text-muted-foreground font-mono">{appVersion ?? '—'}</p>
              </div>
            </div>

            <Separator />

            {homebrewManaged ? (
              <div className="space-y-2 rounded-lg border border-border bg-muted/50 p-3">
                <p className="text-sm font-medium">
                  {t('settings.updates.homebrewManaged.title')}
                </p>
                <p className="text-sm text-muted-foreground">
                  {t('settings.updates.homebrewManaged.desc')}
                </p>
                <div className="flex items-center gap-2">
                  <code className="flex-1 rounded border border-border bg-background px-2 py-1.5 font-mono text-xs">
                    {t('settings.updates.homebrewManaged.command')}
                  </code>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 w-7 shrink-0 p-0"
                    aria-label={t('settings.updates.homebrewManaged.copyCommand')}
                    onClick={() => {
                      void writeClipboardText(t('settings.updates.homebrewManaged.command'))
                        .then(() => notify.success(t('settings.updates.homebrewManaged.commandCopied')))
                        .catch((err: unknown) => console.warn('clipboard write failed:', err));
                    }}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className="space-y-2">
                  <Label>{t('settings.updates.channel.label')}</Label>
                  <Select
                    value={channelValue}
                    onValueChange={(value) => onChange('updateChannel', value)}
                  >
                    <SelectTrigger aria-label={t('settings.updates.channel.label')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="stable">{t('settings.updates.channel.stable')}</SelectItem>
                      <SelectItem value="current" disabled={!currentChannelEligible}>
                        {t('settings.updates.channel.current')}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-sm text-muted-foreground">
                    {currentChannelEligible
                      ? t('settings.updates.channel.currentHint')
                      : t('settings.updates.channel.currentUnavailable')}
                  </p>
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5">
                    <Label>{t('settings.advanced.checkUpdates')}</Label>
                    <p className="text-sm text-muted-foreground">
                      {t('settings.advanced.checkUpdatesDesc')}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={onSaveAndCheckForUpdates}
                      className="gap-1.5"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      {t('settings.advanced.checkNow')}
                    </Button>
                    <Switch aria-label={t('settings.advanced.checkUpdates')}
                      checked={checkUpdates}
                      onCheckedChange={(checked) => onChange('checkUpdates', checked)}
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="update-proxy">{t('settings.advanced.updateProxy')}</Label>
                  <Input
                    id="update-proxy"
                    type="url"
                    placeholder={t('settings.advanced.updateProxyPlaceholder')}
                    value={updateProxy}
                    onChange={(event) => onChange('updateProxy', event.target.value)}
                  />
                  <p className="text-sm text-muted-foreground">
                    {t('settings.advanced.updateProxyDesc')}
                  </p>
                </div>
              </>
            )}
          </>
        )}

        {showBackup && (
          <>
            <Separator />

            {/* Config Backup Section */}
            <div className="space-y-4">
              <div className="flex items-center gap-2">
                <Monitor className="h-4 w-4" />
                <Label className="text-base font-medium">{t('settings.advanced.configBackup')}</Label>
              </div>
              <p className="text-sm text-muted-foreground">
                {t('settings.advanced.configBackupDesc')}
              </p>

              {/* Info: exports never carry credentials (issue #162) */}
              <div className="flex items-start gap-2 p-3 rounded-lg bg-blue-500/10 border border-blue-500/20">
                <Info className="h-4 w-4 text-blue-500 shrink-0 mt-0.5" />
                <p className="text-xs text-blue-600 dark:text-blue-400">
                  {t('settings.advanced.passwordWarning')}
                </p>
              </div>

              <div className="flex flex-col gap-3">
                <div className="space-y-3 p-3 rounded-lg border border-border bg-card">
                  <div className="flex items-center justify-between gap-4">
                    <div className="space-y-0.5">
                      <p className="text-sm font-medium">{t('settings.advanced.exportConfig')}</p>
                      <p className="text-xs text-muted-foreground">
                        {t('settings.advanced.exportConfigDesc')}
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleExportConfig}
                      disabled={isExporting || isImporting || exportBlocked}
                      className="gap-1.5 shrink-0"
                    >
                      <Download className="h-3.5 w-3.5" />
                      {t('settings.advanced.exportConfig')}
                    </Button>
                  </div>
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="export-include-credentials"
                      checked={includeCredentials}
                      onCheckedChange={(checked) => setIncludeCredentials(checked === true)}
                    />
                    <label
                      htmlFor="export-include-credentials"
                      className="text-xs text-muted-foreground cursor-pointer select-none"
                    >
                      {t('settings.advanced.exportIncludeCredentials')}
                    </label>
                  </div>
                  <div className="flex items-center gap-2">
                    <Checkbox id="export-include-keys" checked={includeKeys} onCheckedChange={checked => {
                      setPortableIds(null);
                      setKeyListFailed(false);
                      setIncludeKeys(checked === true);
                    }} />
                    <Label htmlFor="export-include-keys" className="text-xs text-muted-foreground cursor-pointer">
                      {t('settings.advanced.exportManagedKeys')}
                    </Label>
                  </div>
                  {includeKeys && (keyListFailed || portableIds) && (
                    <p role="status" className="text-xs text-muted-foreground">
                      {keyListFailed ? t('settings.advanced.managedKeysUnavailable')
                        : t('settings.advanced.managedKeysCount', { total: portableIds?.length ?? 0 })}
                    </p>
                  )}
                  {encryptedExport && (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="export-passphrase" className="text-xs">
                          {t('settings.advanced.exportPassphrase')}
                        </Label>
                        <PasswordInput
                          id="export-passphrase"
                          autoComplete="new-password"
                          value={exportPassphrase}
                          onChange={(event) => setExportPassphrase(event.target.value)}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="export-passphrase-repeat" className="text-xs">
                          {t('settings.advanced.exportPassphraseRepeat')}
                        </Label>
                        <PasswordInput
                          id="export-passphrase-repeat"
                          autoComplete="new-password"
                          value={exportPassphraseRepeat}
                          onChange={(event) => setExportPassphraseRepeat(event.target.value)}
                        />
                      </div>
                      <p
                        className={`sm:col-span-2 text-xs ${
                          passphraseMismatch && exportPassphraseRepeat ? 'text-destructive' : 'text-muted-foreground'
                        }`}
                      >
                        {passphraseMismatch && exportPassphraseRepeat
                          ? t('settings.advanced.exportPassphraseMismatch')
                          : t('settings.advanced.exportPassphraseHint', { min: MIN_PASSPHRASE_LENGTH })}
                      </p>
                      {includeCredentials && <p className="sm:col-span-2 text-xs text-muted-foreground">
                        {t('settings.advanced.exportSyncStorageNote')}
                      </p>}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between gap-4 p-3 rounded-lg border border-border bg-card">
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium">{t('settings.advanced.importConfig')}</p>
                    <p className="text-xs text-muted-foreground">
                      {t('settings.advanced.importConfigDesc')}
                    </p>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id="import-merge"
                        checked={importMerge}
                        onCheckedChange={(checked) => setImportMerge(checked === true)}
                      />
                      <label
                        htmlFor="import-merge"
                        className="text-xs text-muted-foreground cursor-pointer select-none"
                      >
                        {t('settings.advanced.mergeOption')}
                      </label>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleImportConfig}
                      disabled={isExporting || isImporting}
                      className="gap-1.5"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      {t('settings.advanced.importConfig')}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>

    <Dialog open={policyChanges.length > 0} onOpenChange={open => { if (!open) answerPolicy(false); }}>
      <DialogContent className="inset-0! m-auto! translate-x-0! translate-y-0! max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('loginPolicySync.title')}</DialogTitle>
          <DialogDescription>{t('settings.advanced.importConfig')}</DialogDescription>
        </DialogHeader>
        <LoginPolicyWarning changes={policyChanges} />
        <DialogFooter>
          <Button variant="outline" autoFocus onClick={() => answerPolicy(false)}>{t('common.cancel')}</Button>
          <Button onClick={() => answerPolicy(true)}>{t('loginPolicySync.confirm')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog open={passphrasePrompt.open} onOpenChange={(open) => { if (!open) answerPassphrase(undefined); }}>
      <DialogContent className="inset-0! m-auto! translate-x-0! translate-y-0! h-fit max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('settings.advanced.importPassphraseTitle')}</DialogTitle>
          <DialogDescription>{t('settings.advanced.importPassphraseDesc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="import-passphrase">{t('settings.advanced.exportPassphrase')}</Label>
          <PasswordInput
            id="import-passphrase"
            autoFocus
            autoComplete="off"
            value={importPassphrase}
            onChange={(event) => setImportPassphrase(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter' && importPassphrase) answerPassphrase(importPassphrase);
            }}
          />
          {passphrasePrompt.wrong && (
            <p className="text-xs text-destructive">{t('settings.advanced.importPassphraseWrong')}</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => answerPassphrase(null)}>
            {t('settings.advanced.importWithoutCredentials')}
          </Button>
          <Button onClick={() => answerPassphrase(importPassphrase)} disabled={!importPassphrase}>
            {t('settings.advanced.importConfig')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}
