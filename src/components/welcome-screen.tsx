import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, ArrowUpRight, FileDown, FolderTree, History, Plus, Server, Settings, Terminal } from 'lucide-react';
import { SshConfigImportDialog } from './ssh-config-import-dialog';
import { Button } from './ui/button';
import { currentPlatformIsMac } from '@/lib/keyboard-shortcut-model';
import { formatKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { useShortcutBindings } from '@/lib/shortcut-registry';
import { useRecentConnections } from '@/lib/use-recent-connections';
import { connectionProtocolLabel } from '@/lib/protocol-config';
import { ConnectionProtocolIcon } from './connection-protocol-icon';
import { quickConnectConnection } from '@/lib/app-events';
import { useLayout } from '@/lib/layout-context';
import { version as appVersion } from '../../package.json';

interface WelcomeScreenProps {
  workspaces?: ReactNode;
  onBrowseConnections?: () => void;
  onNewConnection: () => void;
  onNewLocalTerminal?: () => void;
  onOpenSettings: () => void;
}

export function WelcomeScreen({ workspaces, onBrowseConnections, onNewConnection, onNewLocalTerminal, onOpenSettings }: WelcomeScreenProps) {
  const { t } = useTranslation();
  const { layout, toggleLeftSidebar } = useLayout();
  const shortcuts = useShortcutBindings();
  const isMac = currentPlatformIsMac();
  const shortcut = (value: string) => formatKeyboardShortcut(value, isMac);
  const recentConnections = useRecentConnections(10);
  const [importing, setImporting] = useState(false);
  const [openedAt] = useState(() => Date.now());

  const openConnectionManager = () => {
    if (onBrowseConnections) return onBrowseConnections();
    if (!layout.leftSidebarVisible) toggleLeftSidebar();
  };

  const formatLastConnected = (iso: string | undefined) => {
    if (!iso) return null;
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return null;
    const minutes = Math.floor((openedAt - then) / 60_000);
    if (minutes < 1) return t('welcome.timeAgo.justNow');
    if (minutes < 60) return t('welcome.timeAgo.minutes', { count: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t('welcome.timeAgo.hours', { count: hours });
    return t('welcome.timeAgo.days', { count: Math.floor(hours / 24) });
  };

  return (
    <main className="workspace-home h-full overflow-auto bg-background">
      {importing && <SshConfigImportDialog onClose={() => setImporting(false)}
        onImported={() => window.dispatchEvent(new Event('rshell-connections-changed'))} />}
      <div className="workspace-bar">
        <FolderTree size={15} aria-hidden />
        <h1>{t('welcome.workspace')}</h1>
        <button type="button" aria-label={t('welcome.newConnection')} title={t('welcome.newConnection')} onClick={onNewConnection}>
          <Plus size={14} />
        </button>
        <span className="ms-auto font-mono text-muted-foreground">v{appVersion}</span>
      </div>
      <div className="workspace-home-inner">
        <header className="workspace-actions">
          <h2 className="me-auto">{t('welcome.quickAccess')}</h2>
          <Button onClick={onNewConnection} size="sm">
            <Plus />{t('welcome.newConnection')}
            <kbd aria-hidden>{shortcut(shortcuts.newSession)}</kbd>
          </Button>
          {onNewLocalTerminal && <Button size="sm" variant="outline" onClick={onNewLocalTerminal}>
            <Terminal />{t('localShell.open')}
          </Button>}
          <Button size="sm" variant="outline" onClick={() => setImporting(true)}>
            <FileDown />{t('openSsh.import.title')}
          </Button>
          <Button size="sm" variant="ghost" onClick={onOpenSettings}>
            <Settings />{t('welcome.preferences')}<kbd aria-hidden>{shortcut(shortcuts.openSettings)}</kbd>
          </Button>
        </header>
        {workspaces}
        <section aria-labelledby="recent-connections-heading" className="min-w-0">
          <div className="mb-2 flex items-center justify-between gap-3">
            <h2 id="recent-connections-heading" className="flex items-center gap-2 text-sm font-semibold">
              <History className="size-4 text-muted-foreground" aria-hidden="true" />
              {t('welcome.recentConnections')} <span className="text-muted-foreground">({recentConnections.length})</span>
            </h2>
            {recentConnections.length > 1 && <span className="workspace-order ms-auto text-xs text-muted-foreground">{t('nightShift.recentFirst')}</span>}
            <button className="text-xs text-muted-foreground hover:text-primary" onClick={openConnectionManager}>
              {t('welcome.browseConnections')} <kbd>{shortcut(shortcuts.toggleLeftSidebar)}</kbd>
            </button>
          </div>
          <div className="overflow-hidden rounded border border-border bg-card">
            {recentConnections.length > 0 && (
              <div className="workspace-recent workspace-columns gap-3 border-b bg-sidebar px-3 py-2 text-muted-foreground" aria-hidden>
                <span />
                <span className="workspace-endpoint">
                  <span>{t('connectionDetails.name')}</span>
                  <span>{t('connectionDetails.protocol')}</span>
                  <span>{t('connectionDetails.username')}@{t('connectionDetails.host')}</span>
                </span>
                <span>{t('connectionDetails.lastConnected')}</span>
                <span className="text-end">{t('nightShift.openAction')}</span>
              </div>
            )}
            {recentConnections.length > 0 ? recentConnections.map((connection) => (
              <button
                key={connection.id}
                type="button"
                onClick={(event) => {
                  if (event.detail <= 1) quickConnectConnection(connection.id);
                }}
                aria-label={t(connection.protocol === 'WEB' ? 'webConnection.tree.openNamed' : 'welcome.connectTo', { name: connection.name })}
                className="workspace-recent group w-full items-center gap-3 border-b border-border px-3 py-2 text-start transition-colors last:border-b-0 hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground transition-colors group-hover:border-primary/30 group-hover:text-primary">
                  <ConnectionProtocolIcon connection={connection} />
                </span>
                <span className="workspace-endpoint min-w-0">
                  <span className="truncate text-xs font-medium" title={connection.name}>{connection.name}</span>
                  <span className="workspace-protocol">{connectionProtocolLabel(connection)}</span>
                  <span className="block truncate font-mono text-[11px] text-muted-foreground" dir="ltr">
                    {connection.protocol === 'WEB' ? connection.webOrigin : (
                      <>{connection.username ? `${connection.username}@` : ''}{connection.host}{connection.port && connection.port !== 22 ? `:${connection.port}` : ''}</>
                    )}
                  </span>
                </span>
                <span className="workspace-recent-time shrink-0 text-[11px] text-muted-foreground">{formatLastConnected(connection.lastConnected)}</span>
                <span className="workspace-connect">
                  <span>{t(connection.protocol === 'WEB' ? 'fileBrowser.contextMenu.open' : 'connectionManager.connect')}</span>
                  <ArrowUpRight className="size-4 shrink-0" aria-hidden />
                </span>
              </button>
            )) : (
              <div className="flex min-h-56 flex-col items-center justify-center px-6 py-8 text-center">
                <span className="mb-4 flex size-12 items-center justify-center rounded-xl border border-dashed border-input bg-background">
                  <Server className="size-5 text-muted-foreground" aria-hidden="true" />
                </span>
                <h3 className="text-sm font-medium">{t('welcome.noRecentTitle')}</h3>
                <p className="mt-2 max-w-xs text-xs leading-relaxed text-muted-foreground">{t('welcome.noRecentDescription')}</p>
                <Button variant="link" size="sm" className="mt-3" onClick={onNewConnection}>
                  {t('welcome.newConnection')}<ArrowRight className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            )}
          </div>
          {recentConnections.length > 0 && <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{t('welcome.resumeHint')}</p>}
        </section>
      </div>
      <footer className="workspace-shortcuts">
        {(['newSession', 'toggleBottomPanel', 'toggleRightSidebar', 'nextTab'] as const).map(id => shortcuts[id] &&
          <span key={id}><kbd>{shortcut(shortcuts[id])}</kbd>{t(`settings.shortcuts.command.${id}`)}</span>)}
      </footer>
    </main>
  );
}
