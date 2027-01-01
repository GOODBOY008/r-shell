import i18n, { applyLanguageFromPreference, ensureInitialLanguage } from "./lib/i18n";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
import "./styles/globals.css";
import "./styles/workbench.css";
import { initializeTheme } from "./lib/utils";
import { ConfigSyncRuntime } from './components/config-sync-review';
import { isTauri } from '@tauri-apps/api/core';
import { recoverManagedBackup } from './lib/config-export-import';
import { recoverConfigSync } from './lib/config-sync/controller';
import { watchLoginRevisions } from './lib/login-revision';
import { ConnectionStorageManager } from './lib/connection-storage';
import { loadCustomFonts } from './lib/custom-fonts';
import { loadAppearanceSettings } from './lib/terminal-config';
import { loadEditorConfig } from './lib/editor-config';

const mode = new URLSearchParams(window.location.search).get("mode");
async function bootstrap() {
  const target = document.getElementById('root')!;
  // Fetch a restored non-English bundle while the recovery loaders run so the
  // first paint is already translated and the extra chunk adds no latency.
  const initialLanguage = ensureInitialLanguage();
  try {
    if (mode !== 'file-viewer') {
      if (isTauri()) await recoverManagedBackup();
      await recoverConfigSync();
    }
    // Load the selected faces before xterm and CodeMirror measure text.
    const selectedFonts = [loadEditorConfig().fontFamily];
    if (mode !== 'file-viewer') selectedFonts.push(loadAppearanceSettings().fontFamily);
    await loadCustomFonts(selectedFonts).catch(() => {});
    initializeTheme();
    await initialLanguage;
    // Apply the OS preference last so a slow WebView locale cannot override it.
    void applyLanguageFromPreference();
    const root = createRoot(target);
    if (mode === 'file-viewer') {
      // The detached file viewer owns CodeMirror and its language packages.
      // Importing it lazily keeps that ~1 MB out of the main window's initial
      // bundle; this window is only created when the user opens a file.
      const { FileViewerWindow } = await import("./FileViewerWindow.tsx");
      root.render(<FileViewerWindow />);
    } else {
      if (isTauri()) watchLoginRevisions(() => ConnectionStorageManager.getConnections());
      root.render(<><App /><ConfigSyncRuntime /></>);
    }
  } catch {
    // Never let loaders observe a partially restored configuration.
    await initialLanguage;
    const message = document.createElement('p'); message.textContent = i18n.t('cloudSync.errors.SYNC_RECOVERY_REQUIRED');
    const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = i18n.t('cloudSync.retry');
    retry.onclick = () => { void bootstrap(); };
    target.replaceChildren(message, retry);
  }
}
void bootstrap();
