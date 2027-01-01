import { LayoutDashboard, Terminal } from 'lucide-react';
import { DashboardTabStatus } from './dashboard-tab-status';
import { useTranslation } from 'react-i18next';
import { useTransferQueue } from '@/lib/transfer-queue-service';
import { getActiveTransferCount } from '@/lib/transfer-queue-reducer';
import { Badge } from './ui/badge';
import { Separator } from './ui/separator';
import { NotificationCenter } from './notification-center';

interface StatusBarProps {
  dashboard?: { id: string; name: string };
  activeConnection?: {
    name: string;
    protocol: string;
    host?: string;
    status: 'connected' | 'connecting' | 'disconnected' | 'pending' | 'files-only';
  };
}

function FileQueueStatus() {
  const { t } = useTranslation();
  const { transfers } = useTransferQueue();
  const active = getActiveTransferCount(transfers);
  const failed = transfers.filter(item => item.status === 'failed').length;
  if (!active && !failed) return <>{t('statusBar.ready')}</>;
  return <span className="inline-flex gap-2">
    <span className="hidden md:inline">{t('transferQueue.title')}</span>
    {active > 0 && <span className="text-primary">{t('transferQueue.active', { count: active })}</span>}
    {failed > 0 && <span className="text-destructive">{t('transferQueue.failedCount', { count: failed })}</span>}
  </span>;
}

export function StatusBar({ activeConnection, dashboard }: StatusBarProps) {
  const { t } = useTranslation();
  return (
    <div className="relative z-10 bg-sidebar border-t border-border workbench-status px-3 h-6 flex shrink-0 items-center justify-between gap-3 text-[11px]">
      <div className="flex min-w-0 items-center gap-3">
        {dashboard && (
          <span className="flex min-w-0 items-center gap-2">
            <LayoutDashboard className="size-3.5 shrink-0" aria-hidden />
            <DashboardTabStatus id={dashboard.id} showLabel />
            <span className="truncate text-muted-foreground">{dashboard.name}</span>
          </span>
        )}
        {!activeConnection && !dashboard && (
          <span className="flex items-center gap-2 text-muted-foreground"><Terminal className="size-3.5" aria-hidden="true" />{t('statusBar.workspace')}</span>
        )}
        {activeConnection && (
          <>
            <div className="flex min-w-0 items-center gap-2">
              <div className={`w-1.5 h-1.5 shrink-0 rounded-full ${
                activeConnection.status === 'files-only' ? 'bg-info' :
                activeConnection.status === 'connected' ? 'bg-success' :
                activeConnection.status === 'connecting' ? 'bg-warning' :
                activeConnection.status === 'pending' ? 'bg-primary' :
                'bg-destructive'
              }`} />
              <span className={activeConnection.status === 'disconnected' ? 'text-muted-foreground' : ''}>
                {activeConnection.status === 'files-only' ? t('workbench.filesOnly') :
                 activeConnection.status === 'connected' ? t('statusBar.connected') :
                 activeConnection.status === 'connecting' ? t('statusBar.connecting') :
                 activeConnection.status === 'pending' ? t('statusBar.pending') :
                 t('statusBar.disconnected')}
              </span>
              <span className="text-muted-foreground ml-1 truncate">{activeConnection.name}</span>
            </div>

            <Separator orientation="vertical" className="h-4" />

            <Badge variant="outline" className="text-xs">
              {activeConnection.protocol}
            </Badge>

            {activeConnection.host && (
              <>
                <Separator orientation="vertical" className="h-4" />
                <span className="hidden min-w-0 truncate font-mono text-muted-foreground sm:inline">{activeConnection.host}</span>
              </>
            )}
          </>
        )}
      </div>
      
      <div className="flex shrink-0 items-center gap-3">
        <div className="text-muted-foreground">
          {activeConnection && ['SFTP', 'FTP', 'FTPS'].includes(activeConnection.protocol)
            ? <FileQueueStatus /> : t('statusBar.ready')}
        </div>
        <NotificationCenter />
      </div>
    </div>
  );
}