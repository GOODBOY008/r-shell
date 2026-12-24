import { useTranslation } from 'react-i18next';
import { useDashboardRuntime, useDashboards } from '@/lib/use-dashboards';
import { SidebarIcon } from './sidebar-icon';

export function DashboardTabIcon({ id }: { id?: string }) {
  const { boards } = useDashboards();
  const board = boards.find(item => item.id === id);
  return <SidebarIcon kind="dashboard" icon={board?.icon} className="size-3.5 shrink-0 text-primary" />;
}

export function DashboardTabStatus({ id }: { id: string }) {
  const { t } = useTranslation();
  const runtime = useDashboardRuntime({ statusOnly: true });
  const running = runtime.isRunning(id);
  const label = t(`dashboard.states.${runtime.collectionState(id)}`);
  return <span role="img" aria-label={label} title={label} className={`size-2 rounded-full shrink-0 ${running ? 'bg-emerald-500' : 'bg-muted-foreground/50'}`} />;
}
