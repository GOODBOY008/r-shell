import {
  Cable, EthernetPort, FileLock2, FolderLock, FolderSync, Globe, HardDrive, Monitor,
  MonitorUp, ScreenShare, Server, Shell, SquareChevronRight, SquareTerminal, Terminal, type LucideIcon,
} from 'lucide-react';
import { connectionProtocolHint, connectionProtocolLabel, type ConnectionProtocolInfo } from '@/lib/protocol-config';
import { cn } from '@/lib/utils';

const icons = new Map<string, [LucideIcon, string]>([
  ['SSH', [Server, 'text-primary']],
  ['SFTP', [FolderLock, 'text-emerald-700 dark:text-emerald-400']],
  ['FTP', [FolderSync, 'text-amber-700 dark:text-amber-400']],
  ['FTPS', [FileLock2, 'text-cyan-700 dark:text-cyan-400']],
  ['RDP', [MonitorUp, 'text-sky-700 dark:text-sky-400']],
  ['VNC', [ScreenShare, 'text-violet-600 dark:text-violet-400']],
  ['Telnet', [SquareTerminal, 'text-orange-700 dark:text-orange-400']],
  ['Raw', [EthernetPort, 'text-indigo-600 dark:text-indigo-400']],
  ['Serial', [Cable, 'text-rose-600 dark:text-rose-400']],
  ['WEB', [Globe, 'text-blue-600 dark:text-blue-400']],
  ['CMD', [Terminal, 'text-blue-600 dark:text-blue-400']],
  ['PowerShell', [SquareChevronRight, 'text-blue-600 dark:text-blue-400']],
  ['Shell', [Shell, 'text-primary']],
  ['WSL', [HardDrive, 'text-orange-700 dark:text-orange-400']],
]);

export function ConnectionProtocolIcon({ connection, className }: {
  connection: ConnectionProtocolInfo;
  className?: string;
}) {
  const label = connectionProtocolLabel(connection);
  const [Icon, color] = icons.get(label ?? '') ?? [Monitor, 'text-muted-foreground'];
  return (
    <span title={connectionProtocolHint(connection)} aria-hidden="true" className={cn('inline-flex size-4 shrink-0', className)}>
      <Icon className={cn('size-full', color)} />
    </span>
  );
}
