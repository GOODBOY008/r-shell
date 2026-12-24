import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Activity, Box, ChartNoAxesCombined, Check, Cloud, Cpu, Database, FileText, Gauge, Globe,
  HardDrive, Layers, LayoutDashboard, Network, Server, Settings2, Shield, SquareTerminal, Star,
  type LucideIcon,
} from 'lucide-react';
import type { DashboardIconId } from '@/lib/dashboard-config';

const icons: Record<DashboardIconId, LucideIcon> = {
  dashboard: LayoutDashboard, server: Server, cpu: Cpu, activity: Activity, chart: ChartNoAxesCombined, gauge: Gauge,
  database: Database, storage: HardDrive, container: Box, layers: Layers, network: Network, cloud: Cloud,
  terminal: SquareTerminal, web: Globe, shield: Shield, settings: Settings2, notes: FileText, star: Star,
};
const choices = Object.keys(icons) as DashboardIconId[];

function resolveIcon(value?: string): DashboardIconId {
  return choices.find(key => key === value) ?? 'dashboard';
}

export function DashboardIcon({ icon, className }: { icon?: string; className?: string }) {
  const Icon = icons[resolveIcon(icon)];
  return <Icon aria-hidden="true" className={className} />;
}

export function DashboardIconPicker({ value, onChange }: {
  value?: string;
  onChange: (value: DashboardIconId) => void;
}) {
  const { t } = useTranslation();
  const group = useId();
  const selected = resolveIcon(value);
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span id={group} className="text-sm font-medium">{t('dashboard.icon')}</span>
        <span className="text-xs text-muted-foreground" aria-live="polite">{t(`dashboard.icons.${selected}`)}</span>
      </div>
      <div role="radiogroup" aria-labelledby={group} className="grid grid-cols-6 gap-1.5">
        {choices.map(key => {
          const label = t(`dashboard.icons.${key}`);
          const Icon = icons[key];
          return (
            <label key={key} title={label} className="relative">
              <input type="radio" name={group} value={key} aria-label={label} checked={key === selected}
                tabIndex={key === selected ? 0 : -1}
                onChange={() => onChange(key)} className="peer absolute inset-0 z-10 size-full cursor-pointer opacity-0" />
              <span className="grid h-10 place-items-center rounded-md border border-transparent bg-muted/50 text-muted-foreground peer-hover:bg-accent peer-hover:text-foreground peer-checked:border-primary/50 peer-checked:bg-primary/10 peer-checked:text-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                <Icon className="size-[18px]" aria-hidden="true" />
              </span>
              {key === selected && <Check aria-hidden="true" className="absolute -top-1 -end-1 size-3.5 rounded-full bg-primary p-0.5 text-primary-foreground" strokeWidth={3} />}
            </label>
          );
        })}
      </div>
    </div>
  );
}
