import { terminalDisplayFont } from '@/lib/font-families';
import { lazy, Suspense, useId, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, FileCode2, Terminal } from 'lucide-react';
import { EDITOR_THEMES, type EditorConfig } from '@/lib/editor-config';
import {
  getThemeAwareTerminalTheme,
  resolvedTerminalPalette,
  TERMINAL_PALETTES,
  terminalThemes,
  type TerminalAppearanceSettings,
} from '@/lib/terminal-config';
import type { ThemeMode } from '@/lib/utils';

const SampleEditor = lazy(() => import('../code-editor').then(({ CodeEditor }) => ({ default: CodeEditor })));
const ANSI_COLORS = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan'] as const;
const EDITOR_SAMPLE = [
  'service: gateway',
  'listen: "0.0.0.0:8443"',
  'upstream:',
  '\thost: api.internal',
  '\tport: 8080',
  '\ttls_verify: true',
  'routes:',
  '\t- path: /status',
  '\t  methods: [GET, HEAD]',
  '\t  timeout: 2s',
  '\t- path: /api',
  '\t  retries: 3',
  'logging:',
  '\tlevel: info',
  '\tformat: json',
].join('\n');

function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}

function paletteName(id: string) {
  return id === 'vs-code-light' ? 'VS Code Light' : TERMINAL_PALETTES.find(([key]) => key === id)?.[1] ?? id;
}

function AppThumbnail({ mode }: { mode: 'dark' | 'light' }) {
  return (
    <div className="theme-thumbnail" data-mode={mode} aria-hidden="true">
      <div><i /><i /><i /></div>
      <aside><i /><i /><i /></aside>
      <main><i /><i /><i /></main>
    </div>
  );
}

export function AppearanceGallery({ theme, onThemeChange, palette, onPaletteChange }: {
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  palette: string;
  onPaletteChange: (id: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="appearance-gallery">
      <fieldset>
        <legend>{t('settings.interface.appTheme')}</legend>
        <p>{t('settings.appearance.mapping')}</p>
        <div className="app-themes">
          {(['dark', 'light', 'auto'] as const).map(mode => (
            <label className="theme-choice" key={mode}>
              <input type="radio" className="sr-only" name={id + '-app'} checked={theme === mode} onChange={() => onThemeChange(mode)} />
              <div className="theme-miniatures">
                {mode !== 'light' && <AppThumbnail mode="dark" />}
                {mode !== 'dark' && <AppThumbnail mode="light" />}
              </div>
              <span className="flex items-center justify-between gap-1">
                <span className="truncate" title={t(`settings.theme.${mode}`)}>{t(`settings.theme.${mode}`)}</span>
                {theme === mode && <CheckCircle2 className="size-3.5 shrink-0 text-primary" />}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>{t('settings.terminal.colorTheme')}</legend>
        <p>{t('settings.appearance.independent')}</p>
        <div className="terminal-palettes">
          {TERMINAL_PALETTES.map(([key, name]) => {
            const colors = terminalThemes[key];
            return (
              <label key={key} className="theme-choice palette" title={name}>
                <input type="radio" className="sr-only" name={id + '-palette'} checked={palette === key} onChange={() => onPaletteChange(key)} />
                <span aria-hidden="true" className="palette-prompt" style={{ background: colors.background, color: colors.foreground }}>&gt;_</span>
                <span className="grid min-w-0 gap-1">
                  <span className="truncate">{name}</span>
                  <span aria-hidden="true" className="flex gap-1">
                    {ANSI_COLORS.map(color => <i key={color} style={{ background: colors[color] }} />)}
                  </span>
                </span>
                {key === palette && <CheckCircle2 className="ms-auto size-3.5 shrink-0 text-primary" />}
              </label>
            );
          })}
        </div>
      </fieldset>
    </div>
  );
}

export function TerminalPreview({ appearance }: { appearance: TerminalAppearanceSettings }) {
  const isDark = useSyncExternalStore(subscribeTheme, () => document.documentElement.classList.contains('dark'));
  const colors = getThemeAwareTerminalTheme(appearance);
  const resolved = resolvedTerminalPalette(appearance.theme, isDark);
  const image = appearance.backgroundImage;
  const position = appearance.backgroundImagePosition;
  return (
    <div className="appearance-sample">
      <div className="sample-heading">
        <Terminal className="size-3.5" /><span className="flex-1 truncate">user@host</span>
        <span className="truncate text-muted-foreground">{paletteName(resolved)}</span>
      </div>
      <div dir="ltr" className="relative overflow-hidden bg-background">
        {image && <div
          aria-hidden="true" className="pointer-events-none absolute inset-0"
          style={{
            backgroundImage: `url(${image})`,
            backgroundSize: position === 'tile' || position === 'center' ? 'auto' : position,
            backgroundPosition: 'center',
            backgroundRepeat: position === 'tile' ? 'repeat' : 'no-repeat',
            opacity: appearance.backgroundImageOpacity / 100,
            filter: `blur(${appearance.backgroundImageBlur}px)`,
          }}
        />}
        <div className="relative overflow-x-auto p-3" style={{
          opacity: appearance.allowTransparency ? appearance.opacity / 100 : 1,
          backgroundColor: image ? 'transparent' : colors.background,
          color: colors.foreground,
          fontFamily: terminalDisplayFont(appearance.fontFamily),
          fontSize: appearance.fontSize,
          letterSpacing: appearance.letterSpacing,
          lineHeight: appearance.lineHeight,
        }}>
          {image && <div aria-hidden="true" className="pointer-events-none absolute inset-0"
            style={{ backgroundColor: colors.background, opacity: 0.85 }} />}
          <div className="relative whitespace-pre-wrap break-all">
            <div><span style={{ color: colors.green }}>user@host</span><span style={{ color: colors.blue }}> ~/srv</span> <span>$ ls -la</span></div>
            <div><span style={{ color: colors.yellow }}>drwxr-xr-x</span>  conf.d/</div>
            <div><span style={{ color: colors.cyan }}>-rw-r--r--</span>  gateway.yaml</div>
            <div><span style={{ color: colors.green }}>user@host</span> $ <span
              className="sample-cursor" data-style={appearance.cursorStyle} data-blink={appearance.cursorBlink}
              style={{ background: colors.cursor ?? colors.foreground }}
            /></div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function AppearancePreview({ section, appearance, config, onEditorTheme }: {
  section: 'interface' | 'terminal' | 'editor';
  appearance: TerminalAppearanceSettings;
  config: EditorConfig;
  onEditorTheme: (theme: string) => void;
}) {
  const { t } = useTranslation();
  const dark = useSyncExternalStore(subscribeTheme, () => document.documentElement.classList.contains('dark'));
  const editorTheme = EDITOR_THEMES.find(theme => theme.id === config.theme)?.label;
  return (
    <aside aria-label={t('settings.appearance.preview')} className="settings-preview space-y-3">
      <h3 className="flex flex-wrap justify-between gap-1 text-xs font-medium">
        {t('settings.appearance.preview')}
        <span className="font-mono text-muted-foreground">{section === 'editor' ? editorTheme : t(dark ? 'settings.theme.dark' : 'settings.theme.light')}</span>
      </h3>
      {section !== 'editor' && <TerminalPreview appearance={appearance} />}
      {section !== 'terminal' && (
        <div className="appearance-sample">
          <div className="sample-heading">
            <FileCode2 className="size-3.5" /><span className="min-w-0 flex-1 truncate">gateway.yaml</span>
            {section !== 'editor' && EDITOR_THEMES.map(({ id, label }) => <button type="button" key={id} onClick={() => onEditorTheme(id)}
              aria-pressed={config.theme === id} className="shrink-0 rounded-sm px-1.5 py-0.5 text-muted-foreground hover:bg-muted aria-pressed:bg-accent aria-pressed:text-primary">{label}</button>)}
          </div>
          <div dir="ltr" className={section === 'editor' ? 'editor-preview-content' : 'h-48'}>
            <Suspense fallback={<p className="p-3 text-muted-foreground">{t('common.loading')}</p>}>
              <SampleEditor value={EDITOR_SAMPLE.replace(/\t/g, ' '.repeat(config.tabSize))} filename="gateway.yaml"
                readOnly isActive={false} previewConfig={config} />
            </Suspense>
          </div>
        </div>
      )}
      <div className="settings-spec text-xs text-muted-foreground" dir="ltr">
        <bdi>{(section === 'editor' ? config.fontFamily : terminalDisplayFont(appearance.fontFamily)).split(',')[0].replace(/["']/g, '')}</bdi>
        {' · '}{section === 'editor' ? config.fontSize : appearance.fontSize} px
        {section === 'editor' ? <> · {t('settings.editor.tabSize', { size: config.tabSize })}</> : ` · ${appearance.lineHeight}×`}
        {section === 'interface' && <p>{t('settings.editor.title')} · {editorTheme}</p>}
      </div>
    </aside>
  );
}
