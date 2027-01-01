import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { currentPlatformIsMac } from '@/lib/keyboard-shortcut-model';
import { Button } from './ui/button';
import { Separator } from './ui/separator';
import { 
  DropdownMenu, 
  DropdownMenuContent, 
  DropdownMenuItem, 
  DropdownMenuTrigger,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuLabel
} from './ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip';
import { useRecentConnections, type RecentConnection } from '@/lib/use-recent-connections';
import { ConnectionProtocolIcon } from './connection-protocol-icon';
import { formatKeyboardShortcut, focusedFindCommand, terminalShortcutBinding } from '@/lib/keyboard-shortcuts';
import { useShortcutBindings, type ShortcutCommandId } from '@/lib/shortcut-registry';
import type { UpdateAnnouncement } from './update-checker';
import rShellLogo from '@/assets/r-shell-logo.svg';
import rShellIcon from '@/assets/r-shell-icon.svg';
import { 
  Plus, 
  FolderOpen, 
  Save, 
  X, 
  Copy, 
  Clipboard, 
  Search, 
  Settings, 
  RefreshCw,
  RadioTower,
  Download,
  Scissors,
  ArrowRight,
  ArrowLeft,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PanelBottomClose,
  PanelBottomOpen,
  Maximize2,
  LayoutGrid,
  Info
} from 'lucide-react';

import { QuickConnect, type QuickConnectProps } from './quick-connect';

interface MenuBarProps {
  quickConnect?: QuickConnectProps;
  onBroadcast?: () => void;
  onNewConnection?: () => void;
  onOpenConnection?: () => void;
  onSaveConnection?: () => void;
  onCloseConnection?: () => void;
  onCopy?: () => void;
  onPaste?: () => void;
  onSelectAll?: () => void;
  onFind?: () => void;
  onFindNext?: () => void;
  onFindPrevious?: () => void;
  onClearScreen?: () => void;
  onToggleConnectionManager?: () => void;
  onToggleSystemMonitor?: () => void;
  onToggleFullscreen?: () => void;
  onOpenSettings?: () => void;
  onOpenSFTP?: () => void;
  onCheckForUpdates?: () => void;
  // Update pill (VS Code-style non-intrusive availability cue)
  updateAnnouncement?: UpdateAnnouncement | null;
  onOpenUpdateDialog?: () => void;
  onNewTab?: () => void;
  onCloneTab?: () => void;
  onReconnect?: () => void;
  hasActiveEditor?: boolean;
  findCommand?: ShortcutCommandId;
  onNextTab?: () => void;
  onPreviousTab?: () => void;
  onRecentConnectionSelect?: (connection: RecentConnection) => void;
  hasActiveConnection?: boolean;
  hasActiveTerminal?: boolean;
  hasActiveLocalShell?: boolean;
  canPaste?: boolean;
  // Layout controls (VS Code-style, right-aligned)
  onToggleLeftSidebar?: () => void;
  onToggleRightSidebar?: () => void;
  onToggleBottomPanel?: () => void;
  onToggleZenMode?: () => void;
  onApplyPreset?: (preset: string) => void;
  leftSidebarVisible?: boolean;
  rightSidebarVisible?: boolean;
  bottomPanelVisible?: boolean;
  zenMode?: boolean;
}

export function MenuBar({
  quickConnect,
  onBroadcast,
  onNewConnection,
  onOpenConnection,
  onSaveConnection,
  onCloseConnection,
  onCopy,
  onPaste,
  onSelectAll,
  onFind,
  onFindNext,
  onFindPrevious,
  onClearScreen,
  onToggleConnectionManager: _onToggleConnectionManager,
  onToggleSystemMonitor: _onToggleSystemMonitor,
  onToggleFullscreen: _onToggleFullscreen,
  onOpenSettings,
  onOpenSFTP: _onOpenSFTP,
  onCheckForUpdates,
  updateAnnouncement,
  onOpenUpdateDialog,
  onNewTab,
  onCloneTab,
  onReconnect,
  hasActiveEditor = false,
  findCommand = 'findInTerminal',
  onNextTab,
  onPreviousTab,
  onRecentConnectionSelect,
  hasActiveConnection = false,
  hasActiveTerminal,
  hasActiveLocalShell = false,
  canPaste = true,
  onToggleLeftSidebar,
  onToggleRightSidebar,
  onToggleBottomPanel,
  onToggleZenMode,
  onApplyPreset,
  leftSidebarVisible,
  rightSidebarVisible,
  bottomPanelVisible,
  zenMode,
}: MenuBarProps) {
  const { t } = useTranslation();
  const isMac = useMemo(() => currentPlatformIsMac(), []);
  const formatShortcut = (shortcut: string) => formatKeyboardShortcut(shortcut, isMac);
  // Menu shortcut hints follow the customizable bindings (shortcut registry)
  // so they can never drift from what the engine registers.
  const shortcutBindings = useShortcutBindings();
  const bindingHint = (id: ShortcutCommandId) => formatShortcut(hasActiveTerminal ? terminalShortcutBinding(id, shortcutBindings, isMac) : shortcutBindings[id]);
  const [menuFindCommand, setMenuFindCommand] = useState(findCommand);
  const terminalActionsAvailable = hasActiveTerminal ?? hasActiveConnection;

  const recentConnections = useRecentConnections(5);

  const handleDragRegionDoubleClick = useCallback(() => {
    // On non-macOS, data-tauri-drag-region doesn't zoom on double-click, so we do it manually
    if (!isMac) {
      void getCurrentWindow().toggleMaximize();
    }
  }, [isMac]);

  // About dialog: show the running app version. Falls back to a dash when
  // getVersion is unavailable (browser dev mode without the Tauri backend).
  const [aboutOpen, setAboutOpen] = useState(false);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    getVersion()
      .then(setAppVersion)
      .catch(() => setAppVersion(null));
  }, []);

  return (
    <div
      className="workbench-titlebar relative z-30 shrink-0 border-b border-border bg-sidebar h-10 py-1 flex items-center gap-1"
      data-shortcut-menu
      style={{ paddingLeft: isMac ? '80px' : '8px' }}
    >
      <div className="mr-3 flex shrink-0 items-center gap-2 px-2" data-tauri-drag-region>
        <img src={rShellIcon} alt="" aria-hidden="true" className="size-6 shrink-0" draggable={false} data-tauri-drag-region />
        <span className="text-xs font-semibold tracking-tight" data-tauri-drag-region>{t('app.title')}</span>
      </div>
      {/* Menu dropdowns — hidden on macOS because native system menu bar handles these */}
      {!isMac && (
        <>
      {/* File Menu */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm">{t('menuBar.file')}</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onClick={onNewConnection}>
            <Plus className="mr-2 h-4 w-4" />
            {t('menuBar.newConnection')}
            <DropdownMenuShortcut>{bindingHint('newSession')}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onOpenConnection} disabled={!onOpenConnection}>
            <FolderOpen className="mr-2 h-4 w-4" />
            {t('menuBar.openConnection')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Download className="mr-2 h-4 w-4" />
              {t('menuBar.recentConnections')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {recentConnections.length > 0 ? (
                recentConnections.map(connection => (
                  <DropdownMenuItem
                    key={connection.id}
                    onClick={() => onRecentConnectionSelect?.(connection)}
                  >
                    <span className="flex items-center gap-2">
                      <ConnectionProtocolIcon connection={connection} />
                      <span className="font-medium">{connection.name}</span>
                      <span className="text-xs text-muted-foreground" dir="ltr">
                        ({connection.protocol === 'WEB' ? connection.webOrigin : connection.username ? `${connection.username}@${connection.host}` : connection.host})
                      </span>
                    </span>
                  </DropdownMenuItem>
                ))
              ) : (
                <DropdownMenuItem disabled>
                  <span className="text-muted-foreground">{t('menuBar.noRecentConnections')}</span>
                </DropdownMenuItem>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onSaveConnection} disabled={!hasActiveEditor}>
            <Save className="mr-2 h-4 w-4" />
            {t('menuBar.saveFile')}
            <DropdownMenuShortcut>{formatShortcut(shortcutBindings.saveFile)}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onCloseConnection} disabled={!hasActiveConnection}>
            <X className="mr-2 h-4 w-4" />
            {t('menuBar.closeConnection')}
            <DropdownMenuShortcut>{bindingHint('closeSession')}</DropdownMenuShortcut>
          </DropdownMenuItem>
          {/* Route Exit through the backend quit guard so dirty file-editor
              windows are prompted before the app quits (quit_guard.rs). */}
          <DropdownMenuItem onClick={() => { void invoke('request_app_quit').catch(() => {}); }}>
            <X className="mr-2 h-4 w-4" />
            {t('menuBar.exit')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Edit Menu */}
      <DropdownMenu onOpenChange={open => { if (open) setMenuFindCommand(focusedFindCommand(findCommand)); }}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm">{t('menuBar.edit')}</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onClick={onCopy} disabled={!terminalActionsAvailable || !onCopy}>
            <Copy className="mr-2 h-4 w-4" />
            {t('menuBar.copy')}
            <DropdownMenuShortcut>{formatShortcut('Mod+C')}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onPaste} disabled={!terminalActionsAvailable || !canPaste || !onPaste}>
            <Clipboard className="mr-2 h-4 w-4" />
            {t('menuBar.paste')}
            <DropdownMenuShortcut>{formatShortcut('Mod+V')}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem disabled>
            <Scissors className="mr-2 h-4 w-4" />
            {t('menuBar.cut')}
            <DropdownMenuShortcut>{formatShortcut('Mod+X')}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onSelectAll} disabled={!terminalActionsAvailable || !onSelectAll}>
            {t('menuBar.selectAll')}
            <DropdownMenuShortcut>{formatShortcut('Mod+A')}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onFind} disabled={!(menuFindCommand === 'findInTerminal' ? terminalActionsAvailable : hasActiveConnection) || !onFind}>
            <Search className="mr-2 h-4 w-4" />
            {t('menuBar.find')}
            <DropdownMenuShortcut>{formatShortcut(shortcutBindings[menuFindCommand])}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onFindNext} disabled={!terminalActionsAvailable || !onFindNext}>
            <Search className="mr-2 h-4 w-4" />
            {t('menuBar.findNext')}
            <DropdownMenuShortcut>F3</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onFindPrevious} disabled={!terminalActionsAvailable || !onFindPrevious}>
            <Search className="mr-2 h-4 w-4" />
            {t('menuBar.findPrevious')}
            <DropdownMenuShortcut>{formatShortcut('Shift+F3')}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onClearScreen} disabled={!terminalActionsAvailable || !onClearScreen}>
            <RefreshCw className="mr-2 h-4 w-4" />
            {t('menuBar.clearScreen')}
            <DropdownMenuShortcut>{formatShortcut(shortcutBindings.clearTerminal)}</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* View Menu */}
      {/* <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm">View</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onClick={onToggleConnectionManager}>
            <FolderTree className="mr-2 h-4 w-4" />
            Connection Manager
            <DropdownMenuShortcut>F9</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onToggleSystemMonitor}>
            <Grid className="mr-2 h-4 w-4" />
            System Monitor
            <DropdownMenuShortcut>F10</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Eye className="mr-2 h-4 w-4" />
              Toolbars
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Standard Toolbar</DropdownMenuItem>
              <DropdownMenuItem>Connection Toolbar</DropdownMenuItem>
              <DropdownMenuItem>Status Bar</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onToggleFullscreen}>
            <Maximize className="mr-2 h-4 w-4" />
            Full Screen
            <DropdownMenuShortcut>F11</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Settings className="mr-2 h-4 w-4" />
              Zoom
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Zoom In</DropdownMenuItem>
              <DropdownMenuItem>Zoom Out</DropdownMenuItem>
              <DropdownMenuItem>Reset Zoom</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu> */}

      {/* Tools Menu */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm">{t('menuBar.tools')}</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {/* <DropdownMenuItem onClick={onOpenSFTP} disabled={!hasActiveSession}>
            <Upload className="mr-2 h-4 w-4" />
            SFTP File Transfer
            <DropdownMenuShortcut>F4</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!hasActiveSession}>
            <TerminalIcon className="mr-2 h-4 w-4" />
            SSH Tunnel Manager
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem>
            <Key className="mr-2 h-4 w-4" />
            SSH Key Manager
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!hasActiveSession}>
            <Download className="mr-2 h-4 w-4" />
            Send File (ASCII)
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!hasActiveSession}>
            <Upload className="mr-2 h-4 w-4" />
            Receive File
          </DropdownMenuItem> */}
          {/* <DropdownMenuSeparator /> */}
          <DropdownMenuItem onClick={onOpenSettings}>
            <Settings className="mr-2 h-4 w-4" />
            {t('menuBar.options')}
            <DropdownMenuShortcut>{formatShortcut(shortcutBindings.openSettings)}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onCheckForUpdates}>
            <RefreshCw className="mr-2 h-4 w-4" />
            {t('menuBar.checkForUpdates')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Connection Menu (renamed from Tab for clarity) */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm">{t('menuBar.connection')}</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onClick={onNewTab}>
            <Plus className="mr-2 h-4 w-4" />
            {t('menuBar.newTab')}
            <DropdownMenuShortcut>{bindingHint('newSession')}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onCloneTab} disabled={!hasActiveConnection}>
            <Copy className="mr-2 h-4 w-4" />
            {t('menuBar.duplicateTab')}
            <DropdownMenuShortcut>{formatShortcut(shortcutBindings.duplicateSession)}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onNextTab} disabled={!hasActiveConnection}>
            <ArrowRight className="mr-2 h-4 w-4" />
            {t('menuBar.nextTab')}
            <DropdownMenuShortcut>{formatShortcut(shortcutBindings.nextTab)}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onPreviousTab} disabled={!hasActiveConnection}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            {t('menuBar.previousTab')}
            <DropdownMenuShortcut>{formatShortcut(shortcutBindings.previousTab)}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onReconnect} disabled={!hasActiveConnection || hasActiveEditor || !onReconnect}>
            <RefreshCw className="mr-2 h-4 w-4" />
            {hasActiveLocalShell ? t('localShell.restart') : t('menuBar.reconnect')}
            <DropdownMenuShortcut>{formatShortcut(shortcutBindings.reconnect)}</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Help Menu — Windows/Linux only (macOS has the native About item) */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm">{t('menuBar.help')}</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onClick={() => setAboutOpen(true)}>
            <Info className="mr-2 h-4 w-4" />
            {t('menuBar.about')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
        </> /* end !isMac menu dropdowns */
      )}

      {quickConnect && <QuickConnect {...quickConnect} />}
      {/* Drag region spacer — fills all empty horizontal space so the user can drag the window */}
      <div
        className="flex-1 h-full min-h-[28px] min-w-0 cursor-default"
        data-tauri-drag-region
        onDoubleClick={handleDragRegionDoubleClick}
      />

      <Button variant="ghost" size="sm" onClick={onNewConnection} aria-label={t('menuBar.newConnection')} title={t('menuBar.newConnection')} className="mr-2 h-7 gap-1.5 text-xs text-primary">
        <Plus className="size-3.5" aria-hidden="true" />
        <span className="hidden sm:inline">{t('menuBar.newConnection')}</span>
        <span className="sr-only sm:hidden">{t('menuBar.newConnection')}</span>
      </Button>
      {/* Layout controls */}
      <div className="flex items-center gap-0.5 pr-1">
        <TooltipProvider>
          {/* Update pill: non-intrusive persistent cue for a discovered
              update. Hidden when idle; variant switches to the green-dot
              "restart to update" state once download+install completed. */}
          {updateAnnouncement && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-7 px-2.5 gap-1.5"
                  onClick={onOpenUpdateDialog}
                >
                  <span
                    aria-hidden="true"
                    className={`h-2 w-2 rounded-full ${
                      updateAnnouncement.ready ? 'bg-emerald-500' : 'bg-blue-500'
                    }`}
                  />
                  {updateAnnouncement.ready
                    ? t('menuBar.restartToUpdatePill')
                    : t('menuBar.updateAvailablePill', { version: updateAnnouncement.version })}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {updateAnnouncement.ready
                  ? t('updateChecker.restartToFinish')
                  : t('updateChecker.updateAvailable')}
              </TooltipContent>
            </Tooltip>
          )}

          {onBroadcast && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={onBroadcast} aria-label={t('terminalBroadcast.title')}>
                  <RadioTower className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('terminalBroadcast.title')}</TooltipContent>
            </Tooltip>
          )}
          <Separator orientation="vertical" className="h-4 mx-1" />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={onToggleLeftSidebar} aria-label={t('menuBar.toggleConnectionManager')} aria-pressed={leftSidebarVisible}>
                {leftSidebarVisible
                  ? <PanelLeftClose className="w-4 h-4" />
                  : <PanelLeftOpen className="w-4 h-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent className="flex items-center gap-2">
              <span>{t(leftSidebarVisible ? 'common.hide' : 'common.show')} {t('menuBar.toggleConnectionManager')}</span>
              <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                {bindingHint('toggleLeftSidebar')}
              </kbd>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={onToggleBottomPanel} aria-label={t('menuBar.toggleFileBrowser')} aria-pressed={bottomPanelVisible}>
                {bottomPanelVisible
                  ? <PanelBottomClose className="w-4 h-4" />
                  : <PanelBottomOpen className="w-4 h-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent className="flex items-center gap-2">
              <span>{t(bottomPanelVisible ? 'common.hide' : 'common.show')} {t('menuBar.toggleFileBrowser')}</span>
              <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                {bindingHint('toggleBottomPanel')}
              </kbd>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={onToggleRightSidebar} aria-label={t('menuBar.toggleMonitorPanel')} aria-pressed={rightSidebarVisible}>
                {rightSidebarVisible
                  ? <PanelRightClose className="w-4 h-4" />
                  : <PanelRightOpen className="w-4 h-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent className="flex items-center gap-2">
              <span>{t(rightSidebarVisible ? 'common.hide' : 'common.show')} {t('menuBar.toggleMonitorPanel')}</span>
              <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                {bindingHint('toggleRightSidebar')}
              </kbd>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className={`h-7 w-7 p-0 ${zenMode ? 'bg-accent' : ''}`}
                onClick={onToggleZenMode}
                aria-label={t('menuBar.toggleZenMode')}
                aria-pressed={zenMode}
              >
                <Maximize2 className="w-4 h-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="flex items-center gap-2">
              <span>{t('menuBar.toggleZenMode')}</span>
              <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                {bindingHint('toggleZenMode')}
              </kbd>
            </TooltipContent>
          </Tooltip>

          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label={t('menuBar.layoutPresets')}>
                    <LayoutGrid className="w-4 h-4" />
                  </Button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>{t('menuBar.layoutPresets')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>{t('menuBar.layoutPresets')}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => onApplyPreset?.('Default')}>{t('menuBar.defaultLayout')}</DropdownMenuItem>
              <DropdownMenuItem onClick={() => onApplyPreset?.('Minimal')}>{t('menuBar.minimalTerminalOnly')}</DropdownMenuItem>
              <DropdownMenuItem onClick={() => onApplyPreset?.('Focus Mode')}>{t('menuBar.focusMode')}</DropdownMenuItem>
              <DropdownMenuItem onClick={() => onApplyPreset?.('Full Stack')}>{t('menuBar.fullStackAllPanels')}</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => onApplyPreset?.('Zen Mode')}>{t('menuBar.zenMode')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={onOpenSettings} aria-label={t('common.options')}>
                <Settings className="w-4 h-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('common.options')}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>

      {/* About dialog (opened from Help → About R-Shell) */}
      <Dialog open={aboutOpen} onOpenChange={setAboutOpen}>
        <DialogContent className="sm:max-w-[320px]">
          <DialogHeader>
            <img src={rShellLogo} alt="" aria-hidden="true" className="mb-2 size-16" />
            <DialogTitle>{t('menuBar.about')}</DialogTitle>
            <DialogDescription>{t('app.title')}</DialogDescription>
          </DialogHeader>
          <div className="text-sm">
            {t('aboutDialog.version')}: <span className="font-mono">{appVersion ?? '—'}</span>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAboutOpen(false)}>
              {t('common.close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
