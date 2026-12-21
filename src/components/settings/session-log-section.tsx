import { invoke } from '@tauri-apps/api/core';
import { FolderOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { notify } from '@/lib/notifications';
import type { useSessionLogs } from '@/lib/use-session-logs';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Label } from '../ui/label';
import { Slider } from '../ui/slider';
import { Switch } from '../ui/switch';
import { englishText, settingMatchesQuery } from './shared';

export function SessionLogSection({ logs, query }: {
  logs: ReturnType<typeof useSessionLogs>;
  query: string;
}) {
  const { t } = useTranslation();
  const { config, status, change } = logs;
  if (status === undefined || !settingMatchesQuery(query, [
    'SSH session logs', 'record', 'rotation', 'retention', 'log folder',
    t('sessionLogs.title'), t('sessionLogs.enable'), t('sessionLogs.retention'),
    t('sessionLogs.open'), englishText('sessionLogs.enable'),
  ])) return null;

  const size = t('sessionLogs.size', { size: config?.maxFileMib });
  const count = t('sessionLogs.files', { files: config?.maxFiles });

  return (
    <Card className="gap-4 rounded-lg shadow-none">
      <CardHeader className="px-4 pt-4">
        <CardTitle>{t('sessionLogs.title')}</CardTitle>
        {!status && <CardDescription role="alert">{t('sessionLogs.unavailable')}</CardDescription>}
        {status?.problem && (
          <CardDescription role="alert" className="text-destructive">
            {t(`sessionLogs.${status.problem}`)}
          </CardDescription>
        )}
      </CardHeader>
      {config && status && (
        <CardContent className="space-y-4 px-4 last:pb-4">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <Label htmlFor="ssh-log-enable">{t('sessionLogs.enable')}</Label>
              <p className="text-sm text-muted-foreground" id="ssh-log-hint">{t('sessionLogs.privacy')}</p>
            </div>
            <Switch id="ssh-log-enable" aria-describedby="ssh-log-hint" checked={config.enabled}
              onCheckedChange={enabled => change({ ...config, enabled })} />
          </div>
          <div className="grid settings-fields gap-4">
            <div className="space-y-2">
              <Label>{size}</Label>
              <Slider aria-label={size} value={[config.maxFileMib]} min={1} max={100} step={1}
                onValueChange={([maxFileMib]) => change({ ...config, maxFileMib })} />
            </div>
            <div className="space-y-2">
              <Label>{count}</Label>
              <Slider aria-label={count} value={[config.maxFiles]} min={1} max={50} step={1}
                onValueChange={([maxFiles]) => change({ ...config, maxFiles })} />
            </div>
          </div>
          <p className="text-sm text-muted-foreground">{t('sessionLogs.retention')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <code dir="ltr" className="flex-1 min-w-32 break-all text-xs">{status.directory}</code>
            <Button variant="outline" size="sm" onClick={() => {
              void invoke('open_ssh_session_logs').catch(() => notify.error(t('sessionLogs.openFailed')));
            }}>
              <FolderOpen className="size-4" aria-hidden="true" />
              {t('sessionLogs.open')}
            </Button>
          </div>
        </CardContent>
      )}
    </Card>
  );
}
