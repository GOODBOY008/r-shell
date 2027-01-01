import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { notify } from '@/lib/notifications';
import { currentPlatformIsMac } from '@/lib/keyboard-shortcut-model';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from './ui/dialog';
import { Button } from './ui/button';
import { Input } from './ui/input';
import {
  Settings,
  Terminal as TerminalIcon,
  Shield,
  Palette,
  Keyboard,
  Network,
  Monitor,
  Code2,
  Search,
  X,
  Cloud,
} from 'lucide-react';
import {
  TERMINAL_PALETTES,
  TerminalAppearanceSettings,
  defaultAppearanceSettings,
  loadAppearanceSettings,
  saveAppearanceSettings,
} from '../lib/terminal-config';
import {
  APP_SETTINGS_CHANGED_EVENT,
  APP_SETTINGS_STORAGE_KEY,
  SHORTCUT_BINDINGS_VERSION,
  stripRemovedSettingsKeys,
} from '../lib/keyboard-shortcuts';
import {
  findConflicts,
  loadShortcutOverrides,
  type ShortcutCommandId,
  type ShortcutOverrides,
} from '../lib/shortcut-registry';
import { applyTheme, getSavedTheme, type ThemeMode } from '../lib/utils';
import {
  EDITOR_THEMES,
  loadEditorConfig,
  saveEditorConfig,
  dispatchEditorConfigChanged,
  DEFAULT_EDITOR_CONFIG,
  type EditorConfig,
} from '@/lib/editor-config';
import { getCustomFonts, subscribeCustomFonts, removeCustomFonts, type CustomFont } from '@/lib/custom-fonts';
import { normalizeFontFamily, EDITOR_FONT_FAMILIES, TERMINAL_FONT_FAMILIES } from '@/lib/font-families';
import { normalizeUpdateProxy } from '@/lib/update-proxy';
import { normalizeConnectionListAppearance } from '@/lib/connection-list-appearance';
import { isTauri, invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import type { UpdateContext } from '@/lib/update-channel';
import { enable as enableAutostart, disable as disableAutostart, isEnabled as isAutostartEnabled } from '@tauri-apps/plugin-autostart';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  SETTINGS_SECTION_IDS,
  type SettingsSectionId,
  type SettingsState,
} from './settings/shared';
import { readLocalShellPath, saveLocalShellPath } from '../lib/local-shell-settings';
import { LocalShellSetting, TerminalMouseSettings, TerminalSection } from './settings/terminal-section';
import { useSessionLogs } from '@/lib/use-session-logs';
import { SessionLogSection } from './settings/session-log-section';
import { EditorSection } from './settings/editor-section';
import { ConnectionSection } from './settings/connection-section';
import { SecuritySection } from './settings/security-section';
import { AppearanceGallery, AppearancePreview } from './settings/appearance-preview';
import '@/styles/settings.css';
import { InterfaceSection } from './settings/interface-section';
import { KeyboardSection } from './settings/keyboard-section';
import { AdvancedSection } from './settings/advanced-section';
import { CloudSyncSection } from './settings/cloud-sync-section';
import { getSyncView, openSyncReview, prepareSync } from '@/lib/config-sync/controller';
import { AUTO, getLanguagePreference, changeLanguage, applyLanguageFromPreference } from '@/lib/i18n';

interface SettingsModalProps {
  showLocalShell?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCheckForUpdates?: () => void;
}

const SECTION_ICONS: Record<SettingsSectionId, typeof TerminalIcon> = {
  terminal: TerminalIcon,
  editor: Code2,
  connection: Network,
  security: Shield,
  interface: Palette,
  keyboard: Keyboard,
  cloudSync: Cloud,
  advanced: Monitor,
};

/**
 * Settings dialog (ZCode/VS Code style): a left navigation rail picks one of
 * the seven section panes, a global search in the header stacks every section
 * and filters rows by label/description/English keywords, and the classic
 * Save / Reset / Cancel footer stays — nothing auto-saves. All state lives in
 * this shell; the section components under `./settings/` are controlled
 * views. Keyboard bindings are edited as sparse overrides (see
 * `shortcut-registry`) and Save is blocked while any conflict exists, since
 * the first-match-wins engine would silently shadow a command otherwise.
 */
export function SettingsModal({ open, onOpenChange, onCheckForUpdates, showLocalShell }: SettingsModalProps) {
  const { t } = useTranslation();
  // Mirrors formatKeyboardShortcut's platform check: labels must show the
  // keys this machine actually uses (⌘N vs Ctrl+N, ⌃Tab vs Ctrl+Tab).
  const isMac = currentPlatformIsMac();

  const [languagePref, setLanguagePref] = useState<string>(() => getLanguagePreference());
  const sessionLogs = useSessionLogs(open);
  const [localShellPath, setLocalShellPath] = useState('');
  const [terminalAppearance, setTerminalAppearance] = useState<TerminalAppearanceSettings>(defaultAppearanceSettings);
  const [editorConfig, setEditorConfig] = useState<EditorConfig>(DEFAULT_EDITOR_CONFIG);
  const catalog = useSyncExternalStore(subscribeCustomFonts, getCustomFonts);
  const [removedFonts, setRemovedFonts] = useState<CustomFont[]>([]);
  const fontRemovalHistory = useRef<string[]>([]);
  const customFonts = catalog.filter(font => !removedFonts.some(removed => removed.id === font.id));
  const saving = useRef(false);
  const [isSaving, setIsSaving] = useState(false);
  const [settings, setSettings] = useState<SettingsState>(DEFAULT_SETTINGS);
  const [shortcutOverrides, setShortcutOverrides] = useState<ShortcutOverrides>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSection, setActiveSection] = useState<SettingsSectionId>('terminal');

  // True once the user has manually changed the autostart toggle (or reset
  // settings) while the modal is open — the OS state query must not clobber it.
  const autostartTouchedRef = useRef(false);

  // While the context loads, only the effective channel falls back to stable.
  const [updateContext, setUpdateContext] = useState<UpdateContext | null>(null);

  // Running app version for the update group; null in browser dev mode → dash.
  const [appVersion, setAppVersion] = useState<string | null>(null);

  // Live conflict analysis of the edited bindings — blocks Save while any
  // exist (duplicate / reserved / macOS menu-owned chords).
  const hasShortcutConflicts = useMemo(
    () => findConflicts(shortcutOverrides, isMac).length > 0,
    [shortcutOverrides, isMac],
  );

  const searching = searchQuery.trim().length > 0;

  // Reload the draft before showing it. Keep the selected section across
  // ordinary opens and the session log listener active even while closed.
  const target = !open ? null : showLocalShell ? 'local-shell' : 'settings';
  const [loadedTarget, setLoadedTarget] = useState<typeof target>(null);
  if (target !== loadedTarget) {
    setLoadedTarget(target);
    if (open) {
      setTerminalAppearance(loadAppearanceSettings());
      setLocalShellPath(readLocalShellPath() ?? '');
      if (showLocalShell) setActiveSection('terminal');
      setEditorConfig(loadEditorConfig());
      setRemovedFonts([]);
      setShortcutOverrides(loadShortcutOverrides());
      setSearchQuery('');
      setSettings(loadSettings());
      setLanguagePref(getLanguagePreference());
    }
  }

  useEffect(() => {
    if (!target) return;
    fontRemovalHistory.current = [];
    if (!isTauri()) return;
    let active = true;
    autostartTouchedRef.current = false;

    invoke<UpdateContext>('get_update_context')
      .then(context => { if (active) setUpdateContext(context); })
      .catch(() => { if (active) setUpdateContext(null); });

    getVersion()
      .then(version => { if (active) setAppVersion(version); })
      .catch(() => { if (active) setAppVersion(null); });

    // The OS owns the launch-at-login setting. A manual toggle or a new
    // dialog opened while the query was in flight takes precedence.
    isAutostartEnabled()
      .then(enabled => {
        if (active && !autostartTouchedRef.current) {
          setSettings(prev => ({ ...prev, autostart: enabled }));
        }
      })
      .catch(() => {
        // Plugin unavailable — keep stored/default value
      });
    return () => { active = false; };
  }, [target]);

  const updateTerminalAppearance = <K extends keyof TerminalAppearanceSettings>(
    key: K,
    value: TerminalAppearanceSettings[K]
  ) => {
    setTerminalAppearance(prev => ({ ...prev, [key]: value }));
  };

  const updateSetting = <K extends keyof SettingsState>(key: K, value: SettingsState[K]) => {
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  /** Edit one sparse shortcut override; `null` resets the command to default. */
  const handleOverrideChange = (id: ShortcutCommandId, chord: string | null) => {
    setShortcutOverrides(prev => {
      if (chord === null) {
        const next = { ...prev };
        delete next[id];
        return next;
      }
      return { ...prev, [id]: chord };
    });
  };

  const beginFontUpload = () => {
    const start = fontRemovalHistory.current.length;
    return (font: CustomFont) => {
      // A re-import undoes an earlier removal. A later removal in either picker wins.
      if (fontRemovalHistory.current.includes(font.id, start)) return false;
      setRemovedFonts(prev => prev.filter(removed => removed.id !== font.id));
      return true;
    };
  };

  const stageFontRemoval = (font: CustomFont) => {
    fontRemovalHistory.current.push(font.id);
    setRemovedFonts(prev => [...prev, font]);
    const terminalValue = normalizeFontFamily(font.value, TERMINAL_FONT_FAMILIES);
    const editorValue = normalizeFontFamily(font.value, EDITOR_FONT_FAMILIES);
    setTerminalAppearance(prev => normalizeFontFamily(prev.fontFamily, TERMINAL_FONT_FAMILIES) === terminalValue
      ? { ...prev, fontFamily: defaultAppearanceSettings.fontFamily } : prev);
    setEditorConfig(prev => normalizeFontFamily(prev.fontFamily, EDITOR_FONT_FAMILIES) === editorValue
      ? { ...prev, fontFamily: DEFAULT_EDITOR_CONFIG.fontFamily } : prev);
  };

  const reloadImportedStores = () => {
    setRemovedFonts([]);
    setTerminalAppearance(loadAppearanceSettings());
    setEditorConfig(loadEditorConfig());
    setShortcutOverrides(loadShortcutOverrides());
    // Launch-at-login is owned by the OS. Importing a cached value must not
    // overwrite the queried state (or a deliberate unsaved toggle change).
    setSettings(prev => ({ ...loadSettings(), ...(isTauri() ? { autostart: prev.autostart } : {}) }));
    setLanguagePref(getLanguagePreference());
    void applyLanguageFromPreference();
  };

  const saveSettings = (updateProxy: string | undefined) => {
    // Apply the launch-at-login preference to the OS (best effort — revert
    // the toggle and warn if the plugin call fails so the UI stays truthful).
    // Skipped in browser dev mode where the Tauri backend is absent.
    void (async () => {
      if (!isTauri()) return;
      // Only touch the OS when the user moved the toggle (or Reset) this
      // session. An untouched toggle must not fire plugin calls on every
      // save: on Windows, auto-launch's disable() deletes the HKCU Run value
      // and surfaces ERROR_FILE_NOT_FOUND ("os error 2") when it doesn't
      // exist — an error toast on every single save for anyone who never
      // enabled autostart (#196).
      if (!autostartTouchedRef.current) return;
      try {
        const enabled = await isAutostartEnabled().catch(() => undefined);
        if (settings.autostart) {
          // Idempotent in both directions: skip when the OS already matches
          // the desired state.
          if (enabled !== true) {
            await enableAutostart();
          }
        } else if (enabled !== false) {
          await disableAutostart();
        }
        autostartTouchedRef.current = false;
      } catch (error) {
        const actual = await isAutostartEnabled().catch(() => undefined);
        const corrected = actual ?? !settings.autostart;
        setSettings(prev => ({ ...prev, autostart: corrected }));
        // Keep the persisted config truthful when the OS update failed
        try {
          const saved = JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY) ?? '{}') as Record<string, unknown>;
          stripRemovedSettingsKeys(saved);
          localStorage.setItem(
            APP_SETTINGS_STORAGE_KEY,
            JSON.stringify({ ...saved, autostart: corrected }),
          );
          window.dispatchEvent(new Event(APP_SETTINGS_CHANGED_EVENT));
        } catch {
          // Ignore storage errors — the toggle and toast already reflect reality
        }
        notify.error(t('settings.interface.autostartFailed'), {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    // Save terminal appearance settings
    if (!saveAppearanceSettings(terminalAppearance)) return false;
    saveLocalShellPath(localShellPath);

    // Save editor config and notify live editors
    saveEditorConfig(editorConfig);
    dispatchEditorConfigChanged();

    // Apply the theme immediately
    applyTheme(settings.theme);

    // Save other settings to localStorage. Shortcut bindings persist as the
    // sparse overrides map — commands at their default are absent.
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({
      ...settings,
      ...normalizeConnectionListAppearance(settings),
      updateProxy: updateProxy ?? '',
      shortcutBindings: shortcutOverrides,
      shortcutBindingsVersion: SHORTCUT_BINDINGS_VERSION,
    }));
    window.dispatchEvent(new Event(APP_SETTINGS_CHANGED_EVENT));
    return true;
  };

  const handleSave = async (afterSave?: () => void) => {
    // Conflicts are also surfaced by the disabled Save button; keep the
    // guard here so programmatic callers (Check Now) can't bypass it.
    if (hasShortcutConflicts || saving.current) {
      return;
    }

    let updateProxy: string | undefined;
    try {
      updateProxy = normalizeUpdateProxy(settings.updateProxy);
    } catch {
      notify.error(t('settings.advanced.updateProxyInvalid'));
      return;
    }

    saving.current = true;
    let errorMessage: 'settings.saveError' | 'fontFamilySelect.removeError' | 'sessionLogs.saveFailed' = 'settings.saveError';
    try {
      // A failure writing unrelated preferences or deleting fonts must not
      // leave capture running. Enabling waits for those saves.
      if (sessionLogs.pending && !sessionLogs.config?.enabled) {
        setIsSaving(true);
        errorMessage = 'sessionLogs.saveFailed';
        if (!(await sessionLogs.save())) return;
        errorMessage = 'settings.saveError';
      }
      // Drop saved references before deleting the underlying files.
      if (!saveSettings(updateProxy)) {
        notify.error(t('settings.saveError'));
        return;
      }
      if (removedFonts.length) {
        setIsSaving(true);
        errorMessage = 'fontFamilySelect.removeError';
        await removeCustomFonts(removedFonts.map(font => font.id));
        setRemovedFonts([]);
      }
      if (sessionLogs.pending && sessionLogs.config?.enabled) {
        setIsSaving(true);
        errorMessage = 'sessionLogs.saveFailed';
        if (!(await sessionLogs.save())) return;
      }
    } catch (error) {
      notify.error(t(errorMessage), { description: String(error) });
      return;
    } finally {
      saving.current = false;
      setIsSaving(false);
    }
    onOpenChange(false);
    afterSave?.();
  };

  const handleLanguageChange = async (value: string) => {
    setLanguagePref(value);
    const result = await changeLanguage(value);
    if (result === 'superseded') return;
    // Settings may have reopened and read the old preference while the pack loaded.
    setLanguagePref(result === 'applied' ? value : getLanguagePreference());
    if (result === 'failed') notify.error(t('settings.language.loadFailed'));
  };

  const handleReset = () => {
    if (confirm(t('settings.resetConfirm'))) {
      // Reset terminal appearance, editor config, and shortcut overrides
      setTerminalAppearance(defaultAppearanceSettings);
      setRemovedFonts([]);
      setLocalShellPath('');
      sessionLogs.reset();
      setEditorConfig(DEFAULT_EDITOR_CONFIG);
      setShortcutOverrides({});
      setSettings(DEFAULT_SETTINGS);
      void handleLanguageChange(AUTO);

      // Resetting is a deliberate change — don't let a pending OS query undo it
      if (settings.autostart) {
        autostartTouchedRef.current = true;
      }

      // Apply default theme
      applyTheme(DEFAULT_SETTINGS.theme);
    }
  };

  const previewTheme = (value: ThemeMode) => {
    updateSetting('theme', value);
    applyTheme(value);
  };

  const closeWithoutSaving = () => {
    if (saving.current) return;
    applyTheme(getSavedTheme());
    onOpenChange(false);
  };

  const preview = !searching && (activeSection === 'interface' || activeSection === 'terminal' || activeSection === 'editor')
    ? <AppearancePreview
        section={activeSection}
        appearance={terminalAppearance}
        config={editorConfig}
        onEditorTheme={theme => setEditorConfig(previous => ({ ...previous, theme }))}
      /> : null;

  const renderSection = (section: SettingsSectionId) => {
    switch (section) {
      case 'cloudSync':
        return <CloudSyncSection query={searchQuery} onSync={() => {
          void handleSave(() => {
            // Let the settings dialog unmount before opening a sync review.
            setTimeout(() => { if (getSyncView().preview) openSyncReview(); else void prepareSync(true); }, 100);
          });
        }} />;
      case 'terminal':
        return (
          <>
            <LocalShellSetting path={localShellPath} onChange={setLocalShellPath} query={searchQuery} />
            <TerminalMouseSettings settings={settings} onChange={updateSetting} query={searchQuery} />
            <SessionLogSection logs={sessionLogs} query={searchQuery} />
            <TerminalSection
              customFonts={customFonts}
              onRemoveFont={stageFontRemoval}
              beginFontUpload={beginFontUpload}
              appearance={terminalAppearance}
              onChange={updateTerminalAppearance}
              query={searchQuery}
            />
          </>
        );
      case 'editor':
        return (
          <EditorSection
            customFonts={customFonts}
            onRemoveFont={stageFontRemoval}
            beginFontUpload={beginFontUpload}
            config={editorConfig}
            onChange={setEditorConfig}
            query={searchQuery}
          />
        );
      case 'connection':
        return (
          <ConnectionSection
            defaultProtocol={settings.defaultProtocol}
            connectionTimeout={settings.connectionTimeout}
            keepAliveInterval={settings.keepAliveInterval}
            autoReconnect={settings.autoReconnect}
            restoreSessionsOnStartup={settings.restoreSessionsOnStartup}
            onChange={(key, value) => updateSetting(key, value as SettingsState[typeof key])}
            query={searchQuery}
          />
        );
      case 'security':
        return (
          <SecuritySection
            hostKeyVerification={settings.hostKeyVerification}
            allowPasswordSaving={settings.allowPasswordSaving}
            onChange={updateSetting}
            query={searchQuery}
          />
        );
      case 'interface':
        return (
          <>
            {!searching && <AppearanceGallery
              theme={settings.theme}
              onThemeChange={previewTheme}
              palette={terminalAppearance.theme}
              onPaletteChange={id => updateTerminalAppearance('theme', id)}
            />}
            <InterfaceSection
            theme={settings.theme}
            languagePref={languagePref}
            autostart={settings.autostart}
            connectionListFontSize={settings.connectionListFontSize}
            showConnectionHost={settings.showConnectionHost}
            onConnectionListFontSizeChange={(value) => updateSetting('connectionListFontSize', value)}
            onShowConnectionHostChange={(checked) => updateSetting('showConnectionHost', checked)}
            onThemeChange={value => previewTheme(value as ThemeMode)}
            onLanguageChange={(value) => { void handleLanguageChange(value); }}
            onAutostartChange={(checked) => {
              autostartTouchedRef.current = true;
              updateSetting('autostart', checked);
            }}
            query={searchQuery}
            />
          </>
        );
      case 'keyboard':
        return (
          <KeyboardSection
            overrides={shortcutOverrides}
            onOverrideChange={handleOverrideChange}
            onResetAll={() => setShortcutOverrides({})}
            query={searchQuery}
          />
        );
      case 'advanced':
        return (
          <AdvancedSection
            appVersion={appVersion}
            updateContext={updateContext}
            checkUpdates={settings.checkUpdates}
            updateChannel={settings.updateChannel}
            updateProxy={settings.updateProxy}
            onChange={(key, value) => updateSetting(key, value as SettingsState[typeof key])}
            onSaveAndCheckForUpdates={() => { void handleSave(onCheckForUpdates); }}
            onConfigImported={reloadImportedStores}
            query={searchQuery}
          />
        );
    }
  };

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) closeWithoutSaving(); }}>
      <DialogContent inert={isSaving} aria-busy={isSaving} className="settings-window inset-0! m-auto! translate-x-0! translate-y-0! w-[min(1140px,calc(100vw-2rem))] max-w-none h-[min(740px,calc(100dvh-2rem))] flex flex-col overflow-hidden rounded-lg p-0 gap-0">
        <DialogHeader className="min-h-12 flex-row items-center gap-3 border-b bg-sidebar px-4 py-2 pr-14">
          <Settings className="size-4 shrink-0 text-primary" />
          <DialogTitle className="min-w-0 flex-1 truncate text-sm" aria-label={t('settings.title')}>
            {t('settings.title')}{!searching && <span> · {t(`settings.tab.${activeSection}`)}</span>}
          </DialogTitle>
          <DialogDescription className="sr-only">{t('settings.description')}</DialogDescription>
          {!searching && preview && <span className="settings-current" dir="ltr">
            {activeSection === 'editor'
              ? <>{EDITOR_THEMES.find(theme => theme.id === editorConfig.theme)?.label} · {editorConfig.fontSize}px · {t('settings.editor.tabSize', { size: editorConfig.tabSize })}</>
              : t('settings.terminal.colorTheme') + ' · ' + TERMINAL_PALETTES.find(([value]) => value === terminalAppearance.theme)?.[1]}
          </span>}
        </DialogHeader>

        <div className="min-h-0 flex-1 flex flex-col sm:flex-row overflow-hidden">
          <div className="settings-navigation">
            <div className="settings-search relative shrink-0">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
              <Input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t('settings.search.placeholder')}
                aria-label={t('settings.search.placeholder')}
                className="h-7 rounded-md bg-canvas pl-8 pr-8 text-xs"
              />
              {searching && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={t('common.cancel')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <nav
              aria-label={t('settings.title')}
              className="flex sm:block sm:w-44 shrink-0 border-b sm:border-b-0 sm:border-r border-border overflow-auto p-2 gap-1 sm:space-y-1 bg-sidebar"
            >
              {SETTINGS_SECTION_IDS.map(section => {
                const Icon = SECTION_ICONS[section];
                const isActive = !searching && section === activeSection;
                return (
                  <button
                    key={section}
                    type="button"
                    onClick={() => { setSearchQuery(''); setActiveSection(section); }}
                    aria-current={isActive ? 'true' : undefined}
                    className={
                      'sm:w-full shrink-0 flex items-center gap-2 rounded-md border-s-2 px-2.5 py-2 text-sm text-left transition-colors ' +
                      (isActive
                        ? 'border-primary bg-muted text-foreground font-medium'
                        : 'border-transparent text-muted-foreground hover:text-foreground hover:bg-muted/60')
                    }
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="text-start break-words">{t(`settings.tab.${section}`)}</span>
                    {section === 'keyboard' && hasShortcutConflicts && <span aria-hidden className="size-2 rounded-full bg-destructive" />}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="settings-body min-w-0 min-h-0 flex-1" data-section={searching ? undefined : activeSection}>
            <div className={`settings-layout ${preview ? 'with-preview' : ''}`} key={searching ? 'results' : activeSection}>
              <div className="settings-content min-w-0 min-h-0 space-y-4 px-4 py-4">
            {searching
              ? SETTINGS_SECTION_IDS.map(section => (
                  <div key={section}>{renderSection(section)}</div>
                ))
              : renderSection(activeSection)}
            {searching && (
              <p className="text-sm text-muted-foreground text-center pt-2">
                {t('settings.search.showingResults', { query: searchQuery.trim() })}
              </p>
            )}
              </div>
              {preview}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap justify-between gap-2 px-4 py-2.5 border-t border-border bg-sidebar">
          <Button variant="ghost" onClick={handleReset}>
            {t('settings.button.resetToDefaults')}
          </Button>
          {hasShortcutConflicts && <button type="button" className="text-xs text-destructive underline"
            onClick={() => { setSearchQuery(''); setActiveSection('keyboard'); }}>
            {t('settings.shortcuts.conflictSaveBlocked')}
          </button>}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={closeWithoutSaving}>
              {t('common.cancel')}
            </Button>
            <Button
              onClick={() => { void handleSave(); }}
              disabled={hasShortcutConflicts || isSaving}
              title={hasShortcutConflicts ? t('settings.shortcuts.conflictSaveBlocked') : undefined}
              className="min-w-24"
            >
              {t('settings.button.save')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
