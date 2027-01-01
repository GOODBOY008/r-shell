import { useEffect, useState } from 'react';
import { MoreHorizontal, Pencil, Save, Shapes, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConnectionStorageManager, type ConnectionData } from '@/lib/connection-storage';
import { useDashboards } from '@/lib/use-dashboards';
import { useTerminalGroups } from '@/lib/terminal-group-context';
import { notify } from '@/lib/notifications';
import {
  captureWorkspace, MAX_WORKSPACE_NAME, readWorkspaces, resolveWorkspace, saveWorkspaces,
  WORKSPACES_KEY, workspaceTabs, type NamedWorkspace,
} from '@/lib/named-workspaces';
import { SidebarIcon, SidebarIconButton, SidebarIconDialog } from './sidebar-icon';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu';
import { Input } from './ui/input';
import { Label } from './ui/label';

function load() {
  try { return readWorkspaces(); } catch { return null; }
}

type Action = { mode: 'create' } | { mode: 'rename' | 'changeIcon' | 'update' | 'delete'; item: NamedWorkspace };

function LayoutPreview({ node }: { node: NamedWorkspace['layout'] }) {
  const { t } = useTranslation();
  if (node.type === 'leaf') return (
    <span className="workspace-pane" data-focused={node.focused}>
      {node.tabs.map((tab, index) => (
        <i key={index} data-active={node.active === index}>
          {tab.kind === 'connection' ? tab.protocol : t(tab.kind === 'local' ? 'localShell.title' : 'dashboard.title')}
        </i>
      ))}
    </span>
  );
  return (
    <span className="workspace-split" style={{ flexDirection: node.direction === 'horizontal' ? 'row' : 'column' }}>
      {node.children.map((child, i) => (
        <span key={i} style={{ flex: node.sizes[i] }}><LayoutPreview node={child} /></span>
      ))}
    </span>
  );
}

export function NamedWorkspacesSidebar({ onPending, overview = false }: {
  overview?: boolean;
  onPending: (id: string, endpoint: string, source: ConnectionData) => void;
}) {
  const { t } = useTranslation();
  const { state, dispatch } = useTerminalGroups();
  const catalog = useDashboards();
  const [items, setItems] = useState(load);
  const [action, setAction] = useState<Action>();
  const [name, setName] = useState('');
  const [icon, setIcon] = useState<string>();
  const [error, setError] = useState(false);

  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key !== null && event.key !== WORKSPACES_KEY) return;
      setItems(load());
      if (action) {
        setAction(undefined);
        notify.error(t('namedWorkspaces.changed'));
      }
    };
    window.addEventListener('storage', refresh);
    return () => window.removeEventListener('storage', refresh);
  }, [action, t]);

  useEffect(() => {
    if (!overview) return;
    const refresh = () => setItems(load());
    window.addEventListener(WORKSPACES_KEY, refresh);
    return () => window.removeEventListener(WORKSPACES_KEY, refresh);
  }, [overview]);

  const capture = overview ? undefined : captureWorkspace(state, catalog);
  const tabs = capture ? workspaceTabs(capture).length : 0;
  const omitted = Object.keys(state.tabToGroupMap).length - tabs;
  const hint = items?.length ? t('namedWorkspaces.openHint')
    : capture ? t('namedWorkspaces.firstSaveHint') : t('namedWorkspaces.emptyHint');
  const editing = action?.mode === 'create' || action?.mode === 'rename';
  const saving = action?.mode === 'create' || action?.mode === 'update';
  const trimmed = name.trim();
  const duplicate = editing && items?.some(item =>
    (action.mode === 'create' || item.id !== action.item.id) && item.name.toLowerCase() === trimmed.toLowerCase());

  function edit(next: Action) {
    setName(next.mode === 'create' ? '' : next.item.name);
    setIcon(next.mode === 'create' ? undefined : next.item.icon);
    setError(false);
    setAction(next);
  }

  function commit() {
    if (!action || !items || duplicate || !trimmed || (saving && !capture)) return;
    try {
      const current = readWorkspaces();
      // Another window may have changed or removed a workspace during editing.
      if (JSON.stringify(current) !== JSON.stringify(items)) {
        setItems(current);
        setAction(undefined);
        notify.error(t('namedWorkspaces.changed'));
        return;
      }
      let next: NamedWorkspace[];
      if (action.mode === 'create') {
        if (!capture) return;
        next = [...items, { id: crypto.randomUUID(), name: trimmed, icon, layout: capture }];
      } else if (action.mode === 'delete') {
        next = items.filter(item => item.id !== action.item.id);
      } else {
        next = items.map(item => {
          if (item.id !== action.item.id) return item;
          if (action.mode === 'changeIcon') return { ...item, icon };
          if (action.mode === 'update' && capture) return { ...item, layout: capture };
          return { ...item, name: trimmed };
        });
      }
      saveWorkspaces(next);
      setItems(next);
      setAction(undefined);
    } catch { setError(true); }
  }

  function open(item: NamedWorkspace) {
    const connections = ConnectionStorageManager.getConnections();
    const { layout, existingBoard, skipped, pending } = resolveWorkspace(item, {
      connections, boards: catalog.boards,
    }, state);
    if (layout) {
      dispatch({ type: 'OPEN_WORKSPACE', layout });
      const profiles = new Map(connections.map(row => [row.id, row]));
      for (const tab of workspaceTabs(layout)) {
        const source = tab.originalConnectionId && profiles.get(tab.originalConnectionId);
        const endpoint = pending.get(tab.id);
        if (source && endpoint) onPending(tab.id, endpoint, source);
      }
    } else if (existingBoard) {
      const groupId = state.tabToGroupMap[existingBoard];
      dispatch({ type: 'ACTIVATE_GROUP', groupId });
      dispatch({ type: 'ACTIVATE_TAB', groupId, tabId: existingBoard });
    }
    if (skipped) notify.error(t('namedWorkspaces.skipped', { skipped }));
  }

  if (overview) {
    // Only display current names. The snapshot stores references, so a
    // renamed profile is reflected here without copying any account data.
    const connections = new Map(catalog.connections.map(row => [row.id, row.name]));
    const boards = new Map(catalog.boards.map(row => [row.id, row.name]));
    return (
      <section className="workspace-presets">
        <div className="flex items-baseline justify-between gap-2">
          <h2>{t('namedWorkspaces.title')} {items && <span className="text-muted-foreground">({items.length})</span>}</h2>
          {!!items?.length && <span className="workspace-order text-xs text-muted-foreground">{t('nightShift.workspaceOpenHint')}</span>}
        </div>
        {!items?.length ? <p className="text-xs text-muted-foreground">{t(items ? 'namedWorkspaces.emptyHint' : 'namedWorkspaces.readError')}</p> :
          <div className="workspace-grid">
            {items.map(item => {
              const tabs = workspaceTabs(item.layout);
              const names = new Set(tabs.map(tab => {
                if (tab.kind === 'local') return t('localShell.title');
                if (tab.kind === 'dashboard') return boards.get(tab.id);
                return connections.get(tab.id);
              }).filter(Boolean));
              const summary = [...names].join(' · ');
              return (
                <button key={item.id} aria-label={t('namedWorkspaces.open', { name: item.name })}
                  onClick={event => { if (event.detail < 2) open(item); }}>
                  <span className="workspace-preview" aria-hidden><LayoutPreview node={item.layout} /></span>
                  <span className="flex items-center gap-2 px-2 py-2 text-start">
                    <SidebarIcon kind="workspace" icon={item.icon} className="size-4 shrink-0 text-info" />
                    <span className="min-w-0 flex-1">
                      <strong className="block truncate">{item.name}</strong>
                      <span className="block truncate text-xs text-muted-foreground" title={summary}>
                        {t('namedWorkspaces.tabs', { count: tabs.length })}{summary && ' · ' + summary}
                      </span>
                    </span>
                    <span className="workspace-open">{t('fileBrowser.contextMenu.open')}</span>
                  </span>
                </button>
              );
            })}
          </div>}
      </section>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <div className="shrink-0 space-y-2 p-3">
        <Button className="h-auto min-h-9 w-full whitespace-normal text-xs"
          onClick={() => edit({ mode: 'create' })} disabled={!items || !capture}>
          <Save className="size-4" aria-hidden="true" />
          <span className="min-w-0 text-balance">{t('namedWorkspaces.create')}</span>
        </Button>
        {items ? (
          <p className="text-xs leading-relaxed text-balance text-muted-foreground">{hint}</p>
        ) : (
          <p role="alert" className="text-xs text-destructive">{t('namedWorkspaces.readError')}</p>
        )}
      </div>
      <div className="min-h-0 flex-1 space-y-1 overflow-auto px-2">
        {items?.map(item => (
          <div key={item.id} className="flex items-center rounded-lg border border-transparent hover:bg-accent">
            <button className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md p-2.5 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={item.name} aria-label={t('namedWorkspaces.open', { name: item.name })}
              onClick={event => { if (event.detail < 2) open(item); }}>
              <SidebarIcon kind="workspace" icon={item.icon} className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">{item.name}</span>
                <span className="block text-xs text-muted-foreground">{t('namedWorkspaces.tabs', { count: workspaceTabs(item.layout).length })}</span>
              </span>
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon" variant="ghost" className="me-1 size-7 shrink-0" aria-label={t('namedWorkspaces.actions', { name: item.name })}>
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => edit({ mode: 'update', item })} disabled={!capture}><Save />{t('namedWorkspaces.update')}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => edit({ mode: 'rename', item })}><Pencil />{t('common.rename')}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => edit({ mode: 'changeIcon', item })}><Shapes />{t('sidebar.changeIcon')}</DropdownMenuItem>
                <DropdownMenuItem className="text-destructive" onSelect={() => edit({ mode: 'delete', item })}><Trash2 />{t('common.delete')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ))}
      </div>
      {action?.mode === 'changeIcon' ? (
        <SidebarIconDialog kind="workspace" name={action.item.name} value={icon}
          onChange={value => { setIcon(value); setError(false); }}
          onSave={commit} onCancel={() => setAction(undefined)}
          error={error ? t('namedWorkspaces.saveError') : undefined} />
      ) : action && <Dialog open onOpenChange={show => { if (!show) setAction(undefined); }}>
        <DialogContent className="inset-0! m-auto! h-fit max-h-[calc(100dvh-2rem)] translate-x-0! translate-y-0! overflow-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t(`namedWorkspaces.${action.mode}`)}</DialogTitle>
            <DialogDescription className="break-words">
              {saving ? t('namedWorkspaces.saveHint', { tabs: t('namedWorkspaces.tabs', { count: tabs }), omitted }) :
                action.mode === 'delete' ? t('namedWorkspaces.deleteHint', { name }) : t('namedWorkspaces.renameHint')}
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={event => { event.preventDefault(); commit(); }}>
            {editing && <div className="space-y-2">
              <Label htmlFor="workspace-name">{t('namedWorkspaces.name')}</Label>
              <div className="flex gap-2">
                {action.mode === 'create' && <SidebarIconButton kind="workspace" value={icon} onChange={setIcon} />}
                <Input id="workspace-name" value={name} onChange={event => setName(event.target.value)}
                  autoFocus required maxLength={MAX_WORKSPACE_NAME} />
              </div>
            </div>}
            {action.mode === 'update' && <p className="break-words text-sm">{t('namedWorkspaces.replaceHint', { name })}</p>}
            {(duplicate || error) && <p role="alert" className="text-sm text-destructive">
              {t(duplicate ? 'namedWorkspaces.duplicate' : 'namedWorkspaces.saveError')}
            </p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setAction(undefined)}>{t('common.cancel')}</Button>
              <Button type="submit" variant={action.mode === 'delete' ? 'destructive' : 'default'}
                disabled={!trimmed || duplicate || (saving && !capture)}>
                {t(action.mode === 'delete' ? 'common.delete' : 'common.save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>}
    </div>
  );
}
