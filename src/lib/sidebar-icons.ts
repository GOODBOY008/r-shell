import {
  Activity, Box, ChartNoAxesCombined, Cloud, Cpu, Database, FileText, Gauge, Globe,
  HardDrive, Layers, LayoutDashboard, Network, Server, Settings2, Shield, SquareTerminal, Star,
  type LucideIcon,
} from 'lucide-react';
import type english from '../locales/en.json';

export type SidebarIconId = keyof typeof english.sidebar.icons;
export const sidebarIcons: Record<SidebarIconId, LucideIcon> = {
  dashboard: LayoutDashboard, server: Server, cpu: Cpu, activity: Activity, chart: ChartNoAxesCombined, gauge: Gauge,
  database: Database, storage: HardDrive, container: Box, layers: Layers, network: Network, cloud: Cloud,
  terminal: SquareTerminal, web: Globe, shield: Shield, settings: Settings2, notes: FileText, star: Star,
};

const ids = Object.keys(sidebarIcons) as SidebarIconId[];
// Put each section's default first and keep the other symbols in the same cells.
export const sidebarIconChoices = {
  dashboard: ids,
  workspace: ids.map(id => id === 'dashboard' ? 'layers' : id === 'layers' ? 'dashboard' : id),
};
export type SidebarIconKind = keyof typeof sidebarIconChoices;
export const defaultSidebarIcon: Record<SidebarIconKind, SidebarIconId> = {
  dashboard: 'dashboard',
  workspace: 'layers',
};

export function resolveSidebarIcon(kind: SidebarIconKind, icon?: string): SidebarIconId {
  return ids.find(id => id === icon) ?? defaultSidebarIcon[kind];
}
