import { useTranslation } from 'react-i18next';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Switch } from '../ui/switch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Separator } from '../ui/separator';
import { Palette } from 'lucide-react';
import { AUTO } from '@/lib/i18n';
import type { ThemeMode } from '@/lib/utils';
import { MAX_CONNECTION_LIST_FONT_SIZE, MIN_CONNECTION_LIST_FONT_SIZE } from '@/lib/connection-list-appearance';
import { englishText, settingMatchesQuery } from './shared';

const LANGUAGE_OPTIONS = [
  { value: 'en', label: 'settings.language.en', nativeName: 'English' },
  { value: 'zh-CN', label: 'settings.language.zhCN', nativeName: '简体中文' },
  { value: 'pl', label: 'settings.language.pl', nativeName: 'Polski' },
  { value: 'pt-BR', label: 'settings.language.ptBR', nativeName: 'Português (Brasil)' },
  { value: 'ar-EG', label: 'settings.language.arEG', nativeName: 'العربية' },
] as const;

interface InterfaceSectionProps {
  theme: ThemeMode;
  languagePref: string;
  autostart: boolean;
  connectionListFontSize: number;
  showConnectionHost: boolean;
  onConnectionListFontSizeChange: (value: number) => void;
  onShowConnectionHostChange: (checked: boolean) => void;
  onThemeChange: (value: string) => void;
  onLanguageChange: (value: string) => void;
  onAutostartChange: (checked: boolean) => void;
  query: string;
}

export function InterfaceSection({
  theme,
  languagePref,
  autostart,
  connectionListFontSize,
  showConnectionHost,
  onConnectionListFontSizeChange,
  onShowConnectionHostChange,
  onThemeChange,
  onLanguageChange,
  onAutostartChange,
  query,
}: InterfaceSectionProps) {
  const { t } = useTranslation();

  // t() is strictly keyed off en.json; the search helper takes dynamic keys,
  // so widen it once at this boundary.
  const tt = t as unknown as (key: string) => string;
  const show = (labelKey: string, ...aliases: string[]) =>
    settingMatchesQuery(query, [tt(labelKey), englishText(labelKey), ...aliases]);
  const showListFont = show('settings.interface.connectionListFontSize', 'sidebar saved hosts font size');
  const showListHost = show('settings.interface.showConnectionHost', 'sidebar saved hosts address hostname ip compact');
  const showLanguage = show(
    'settings.language.label',
    'locale',
    ...LANGUAGE_OPTIONS.flatMap(({ value, label, nativeName }) => [value, t(label), englishText(label), nativeName]),
  );

  // In search mode, hide the section entirely when nothing in it matches.
  const searching = query.trim().length > 0;

  if (searching) {
    const anyVisible = [
      'settings.interface.appTheme', 'settings.interface.autostart',
    ].some(key => settingMatchesQuery(query, [tt(key), englishText(key)])) || showListFont || showListHost || showLanguage;
    if (!anyVisible) {
      return null;
    }
  }

  return (
    <Card className="gap-4 rounded-lg shadow-none">
      <CardHeader className="px-4 pt-4">
        <CardTitle className="flex items-center gap-2">
          <Palette className="h-4 w-4" />
          {t('settings.interface.title')}
        </CardTitle>
        <CardDescription>
          {t('settings.interface.desc')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 px-4 last:pb-4">
        {searching && show('settings.interface.appTheme', 'theme dark light auto appearance') && (
          <div className="space-y-2">
            <Label>{t('settings.interface.appTheme')}</Label>
            <Select value={theme} onValueChange={onThemeChange}>
              <SelectTrigger aria-label={t('settings.interface.appTheme')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="dark">{t('settings.theme.dark')}</SelectItem>
                <SelectItem value="light">{t('settings.theme.light')}</SelectItem>
                <SelectItem value="auto">{t('settings.theme.auto')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        )}

        {searching && <Separator />}

        {showListFont && (
          <div className="space-y-2">
            <Label htmlFor="connection-list-font-size">{t('settings.interface.connectionListFontSize')}</Label>
            <p id="connection-list-font-description" className="text-sm text-muted-foreground">
              {t('settings.interface.connectionListFontSizeDesc')}
            </p>
            <Select value={String(connectionListFontSize)} onValueChange={(value) => onConnectionListFontSizeChange(Number(value))}>
              <SelectTrigger id="connection-list-font-size" aria-label={t('settings.interface.connectionListFontSize')} aria-describedby="connection-list-font-description">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Array.from({ length: MAX_CONNECTION_LIST_FONT_SIZE - MIN_CONNECTION_LIST_FONT_SIZE + 1 }, (_, index) => index + MIN_CONNECTION_LIST_FONT_SIZE).map(size => (
                  <SelectItem key={size} value={String(size)}>{t('settings.interface.fontSizeValue', { size })}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {showListHost && (
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="show-connection-host">{t('settings.interface.showConnectionHost')}</Label>
              <p id="connection-list-host-description" className="text-sm text-muted-foreground">
                {t('settings.interface.showConnectionHostDesc')}
              </p>
            </div>
            <Switch id="show-connection-host" className="shrink-0" aria-label={t('settings.interface.showConnectionHost')} aria-describedby="connection-list-host-description" checked={showConnectionHost} onCheckedChange={onShowConnectionHostChange} />
          </div>
        )}

        {(showListFont || showListHost) && <Separator />}

        {showLanguage && (
          <div className="space-y-2">
            <Label>{t('settings.language.label')}</Label>
            <Select value={languagePref} onValueChange={onLanguageChange}>
              <SelectTrigger aria-label={t('settings.language.label')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={AUTO}>{t('settings.language.auto')}</SelectItem>
                {LANGUAGE_OPTIONS.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>{t(label)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        <Separator />

        {show('settings.interface.autostart', 'launch login startup autostart') && (
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label>{t('settings.interface.autostart')}</Label>
              <p className="text-sm text-muted-foreground">
                {t('settings.interface.autostartDesc')}
              </p>
            </div>
            <Switch aria-label={t('settings.interface.autostart')} checked={autostart} onCheckedChange={onAutostartChange} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
