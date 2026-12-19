import { useId, useMemo, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Line, LineChart, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { MONITOR_CHART_COLORS, PERCENT_DOMAIN, PERCENT_TICKS } from '@/lib/monitor-history';
import { MonitorHistoryChart } from './monitor-history-chart';
import { Card, CardContent } from './ui/card';
import {
  formatMemoryMiB,
  CPU_CORE_KINDS,
  overviewChartData,
  OVERVIEW_POLL_MS,
  OVERVIEW_WINDOW_MS,
  type OverviewSample,
  type OverviewState,
  type OverviewReading,
  type CpuCoreKind,
} from '@/lib/system-overview';
import './system-overview.css';

const [CPU_COLOR, MEMORY_COLOR] = MONITOR_CHART_COLORS;
const CPU_PREVIEW_LIMIT = 16;
const CPU_HISTORY_COLUMNS = OVERVIEW_WINDOW_MS / OVERVIEW_POLL_MS;
const LOAD_AVERAGE_WINDOWS = [1, 5, 15] as const;
const CPU_KIND_COLOR: Record<CpuCoreKind, string> = {
  performance: CPU_COLOR,
  efficiency: MEMORY_COLOR,
  intermediate: 'var(--chart-3)',
  super: 'var(--chart-4)',
  low_power_efficiency: 'var(--chart-5)',
};

function usageSeverity(value: number | null) {
  if (value === null) return undefined;
  return value >= 90 ? 'critical' : value >= 75 ? 'warning' : undefined;
}

function CpuHistory({ history, end, timeFormat, formatPercent }: {
  history: OverviewSample[];
  end: number;
  timeFormat: Intl.DateTimeFormat;
  formatPercent: (value: number) => string;
}) {
  // Use elapsed time so a pause leaves a gap. Keep the latest reading in a
  // column if two requests finish close together after a reconnect.
  const columns = new Map<number, OverviewSample>();
  for (const sample of history) {
    const age = Math.round((end - sample.timestamp) / OVERVIEW_POLL_MS);
    if (age >= 0 && age < CPU_HISTORY_COLUMNS) columns.set(CPU_HISTORY_COLUMNS - 1 - age, sample);
  }
  return (
    <svg className="overview-cpu-history" viewBox={`0 0 ${CPU_HISTORY_COLUMNS * 4} 100`} preserveAspectRatio="none" aria-hidden="true">
      {[25, 50, 75].map(y => <line key={y} x2="100%" y1={y} y2={y} />)}
      {Array.from(columns, ([column, { cpu, timestamp }]) => {
        if (cpu === null) return null;
        // A baseline tick marks a genuine zero, distinct from an absent sample.
        const height = Math.max(2, cpu);
        return (
          <rect key={timestamp} x={column * 4 + 0.5} y={100 - height} width="3" height={height} rx="0.6"
            data-idle={cpu === 0 || undefined}>
            <title>{timeFormat.format(timestamp)} · {formatPercent(cpu)}</title>
          </rect>
        );
      })}
    </svg>
  );
}

function CpuCoreGrid({ reading, formatPercent }: {
  reading: OverviewReading;
  formatPercent: (value: number | null) => string;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [focusedId, setFocusedId] = useState<number>();
  const [hoveredId, setHoveredId] = useState<number>();
  const gridId = useId();
  const helpId = useId();
  const locale = i18n.resolvedLanguage || i18n.language;
  const idFormat = new Intl.NumberFormat(locale, { useGrouping: false });
  const cores = reading.cpuCores;
  const summary = reading.cpuCount
    ? t('systemMonitor.overview.cpuSummary', { count: reading.cpuCount, formattedCount: reading.cpuCount.toLocaleString(locale) })
    : t('systemMonitor.overview.cpuOverall');
  if (!cores.length) return (
    <>
      <div className="overview-capacity">{summary}</div>
      {reading.cpuCount && <p className="overview-cpu-unavailable">{t('systemMonitor.overview.perCpuUnavailable')}</p>}
    </>
  );
  const hasMore = cores.length > CPU_PREVIEW_LIMIT;
  // Surface a saturated CPU even when its ID is outside the preview.
  const busiest = hasMore && !expanded
    ? [...cores].sort((a, b) => (b.percent ?? -1) - (a.percent ?? -1) || a.id - b.id)
      .slice(0, CPU_PREVIEW_LIMIT)
    : cores;
  const kindOrder = (kind?: CpuCoreKind) => kind ? CPU_CORE_KINDS.indexOf(kind) : CPU_CORE_KINDS.length;
  const visibleCores = [...busiest].sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || a.id - b.id);
  const selected = visibleCores.find(core => core.id === (hoveredId ?? focusedId));
  const heading = t(hasMore && !expanded ? 'systemMonitor.overview.busiestCpus' : 'systemMonitor.overview.perCpuUsage');
  return (
    <div className="overview-cpu-cores">
      <div className="overview-core-detail">
        {selected ? <>
          <span>{t('systemMonitor.overview.cpuIndex', { index: idFormat.format(selected.id) })}</span>
          {selected.kind && <span className="overview-core-kind">{t(`systemMonitor.overview.cpuKind.${selected.kind}`)}</span>}
          <strong>{selected.percent === null ? t('systemMonitor.overview.unavailable') : formatPercent(selected.percent)}</strong>
        </> : summary}
      </div>
      <div className={hasMore ? 'overview-core-heading' : 'sr-only'}>
        <span>{heading}</span>
        {hasMore && <button type="button" className="overview-cpu-toggle" aria-expanded={expanded} aria-controls={gridId} onClick={() => setExpanded(value => !value)}>
          {expanded ? t('systemMonitor.overview.showFewerCpus') : t('systemMonitor.overview.showAllCpus', { count: cores.length, formattedCount: cores.length.toLocaleString(locale) })}
        </button>}
      </div>
      <p id={helpId} className="sr-only">{t('systemMonitor.overview.cpuHelp')}</p>
      <div id={gridId} className="overview-cpu-grid" role="group" aria-label={heading} aria-describedby={helpId} tabIndex={expanded ? 0 : undefined}
        style={{ '--core-count': visibleCores.length } as CSSProperties}>
        {visibleCores.map(core => {
          const kind = core.kind ? t(`systemMonitor.overview.cpuKind.${core.kind}`) : undefined;
          const valueText = core.percent === null ? t('systemMonitor.overview.unavailable') : formatPercent(core.percent);
          const color = core.kind ? CPU_KIND_COLOR[core.kind] : CPU_COLOR;
          return (
            <div key={core.id} className="overview-core" data-unavailable={core.percent === null || undefined}
              onMouseEnter={() => setHoveredId(core.id)} onMouseLeave={() => setHoveredId(undefined)}
              onFocus={() => { setHoveredId(undefined); setFocusedId(core.id); }} onBlur={() => setFocusedId(undefined)}
              tabIndex={0} role={core.percent === null ? 'img' : 'meter'}
              aria-label={t(kind ? 'systemMonitor.overview.typedLogicalCpuLabel' : 'systemMonitor.overview.logicalCpuLabel', { index: core.id, kind, value: valueText })}
              aria-valuemin={core.percent === null ? undefined : 0} aria-valuemax={core.percent === null ? undefined : 100}
              aria-valuenow={core.percent ?? undefined} aria-valuetext={core.percent === null ? undefined : valueText}>
              <svg viewBox="0 0 32 32" aria-hidden="true">
                <GaugeFace value={core.percent} color={color} />
              </svg>
              <span aria-hidden="true">{core.percent === null ? '—' : idFormat.format(core.id)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CpuTopology({ groups, formatCount }: { groups: OverviewReading['cpuCoreGroups']; formatCount: (count: number) => string }) {
  const { t } = useTranslation();
  if (!groups.length) return null;
  return <ul className="overview-cpu-topology" aria-label={t('systemMonitor.overview.cpuTopology')}>
    {groups.map(({ kind, count }) => <li key={kind}>
      <span className="overview-cpu-kind-dot" style={{ background: CPU_KIND_COLOR[kind] }} aria-hidden="true" />
      {t('systemMonitor.overview.cpuGroupCount', { kind: t(`systemMonitor.overview.cpuKind.${kind}`), count, formattedCount: formatCount(count) })}
    </li>)}
  </ul>;
}

function LoadAverageMeters({ reading }: { reading: OverviewReading | null }) {
  const { t, i18n } = useTranslation();
  const labelId = useId();
  const locale = i18n.resolvedLanguage || i18n.language;
  const loadFormat = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const scale = reading?.loadAverage ? reading.cpuCount : null;
  return (
    <div className="overview-load" role="group" aria-labelledby={labelId}>
      <div className="overview-load-heading">
        <span id={labelId} className="overview-metric-label">{t('systemMonitor.overview.loadAverage')}</span>
        {scale !== null && <span className="overview-load-scale">{t('systemMonitor.overview.loadAverageScale', { value: scale.toLocaleString(locale) })}</span>}
      </div>
      <dl className="overview-load-values">
        {LOAD_AVERAGE_WINDOWS.map((minutes, index) => {
          const value = reading?.loadAverage?.[index];
          const text = value === undefined ? '—' : loadFormat.format(value);
          const windowId = `${labelId}-${minutes}`;
          return (
            <div key={minutes}>
              <dt id={windowId}>{t('systemMonitor.overview.loadAverageWindow', { minutes: minutes.toLocaleString(locale) })}</dt>
              <dd className={value === undefined ? 'overview-placeholder' : undefined}>
                {text}
                {value !== undefined && scale !== null && (
                  <span className="overview-load-meter" role="meter" aria-labelledby={`${labelId} ${windowId}`}
                    aria-valuemin={0} aria-valuemax={scale} aria-valuenow={Math.min(value, scale)} aria-valuetext={text}
                    data-severity={value >= scale ? 'critical' : value >= 0.75 * scale ? 'warning' : undefined}>
                    <span style={{ width: `${Math.min(value / scale, 1) * 100}%` }} />
                  </span>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

function GaugeFace({ value, color }: {
  value: number | null;
  color: string;
}) {
  const severity = usageSeverity(value);
  const accent = severity === 'critical' ? 'var(--destructive)' : severity === 'warning' ? 'var(--warning)' : color;
  return (
    <>
      <circle cx="16" cy="16" r="13" fill="none" stroke="var(--muted)" strokeWidth="3" />
      {value !== null && value > 0 && (
        <circle
          className="overview-gauge-value" cx="16" cy="16" r="13" pathLength="100"
          fill="none" stroke={accent} strokeWidth="3" strokeLinecap="round"
          strokeDasharray={`${value} 100`} transform="rotate(-90 16 16)"
        />
      )}
    </>
  );
}

function MemorySparkline({ data, domain }: {
  data: OverviewSample[];
  domain: [number, number];
}) {
  return (
    <div className="overview-sparkline" aria-hidden="true">
      {data.some(point => point.memory !== null) && (
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          <LineChart data={data} accessibilityLayer={false} margin={{ top: 3, bottom: 3, left: 1, right: 1 }}>
            <XAxis dataKey="timestamp" type="number" domain={domain} hide />
            <YAxis domain={PERCENT_DOMAIN} hide />
            <Line dataKey="memory" type="linear" stroke={MEMORY_COLOR} strokeWidth={1.5}
              dot={({ cx, cy, index, value }) => value != null && cx != null && cy != null && index === data.length - 1
                ? <circle cx={cx} cy={cy} r={1.5} fill={MEMORY_COLOR} /> : null}
              activeDot={false} connectNulls={false} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}

function MetricRow({ label, value, detail, color, loading, children, formatPercent }: {
  label: string;
  value: number | null;
  detail?: string;
  color: string;
  loading: boolean;
  children?: React.ReactNode;
  formatPercent: (value: number | null) => string;
}) {
  const { t } = useTranslation();
  const valueText = value === null ? t('systemMonitor.overview.unavailable') : formatPercent(value);
  const percentage = (
    <span className={`overview-value${loading ? ' overview-placeholder' : ''}`} data-severity={usageSeverity(value)}>
      {formatPercent(value)}
    </span>
  );
  return (
    <div className={`overview-metric${children ? ' overview-metric-primary' : ''}`}>
      <svg className="overview-gauge" width="28" height="28" viewBox="0 0 32 32"
        role={value === null ? 'img' : 'meter'} aria-label={value === null ? `${label}: ${valueText}` : label}
        aria-valuemin={value === null ? undefined : 0} aria-valuemax={value === null ? undefined : 100}
        aria-valuenow={value ?? undefined} aria-valuetext={valueText}>
        <title>{`${label}: ${valueText}`}</title>
        <GaugeFace value={value} color={color} />
      </svg>
      <div className="overview-metric-heading">
        <span className="overview-metric-label">{label}</span>
        {children && percentage}
      </div>
      {children || percentage}
      {detail && <div className="overview-capacity">{detail}</div>}
    </div>
  );
}

export function SystemOverview({ state, emptyMessage }: { state: OverviewState; emptyMessage?: string }) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const locale = i18n.resolvedLanguage || i18n.language;
  const { reading, history, status, updatedAt } = state;
  const chartData = useMemo(() => overviewChartData(history), [history]);
  const end = updatedAt ?? 0;
  const domain: [number, number] = [end - OVERVIEW_WINDOW_MS, end];
  const numberFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const timeFormat = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const formatPercent = (value: number | null) => value === null ? '—' : `${numberFormat.format(value)}%`;
  const unavailable = t('systemMonitor.overview.unavailable');
  const cpu = reading?.cpu ?? null;
  const capacity = (memory: NonNullable<OverviewState['reading']>['memory'] | undefined) =>
    memory && memory.total !== null && memory.total > 0 && memory.used !== null
      ? t('systemMonitor.overview.capacity', { used: formatMemoryMiB(memory.used, locale), total: formatMemoryMiB(memory.total, locale) })
      : reading ? unavailable : '—';
  const updatedText = updatedAt === null ? '' : t('systemMonitor.overview.updatedAt', { time: timeFormat.format(updatedAt) });
  const diskCapacity = reading?.disk.percent !== null && reading?.disk.used && reading.disk.total
    ? t('systemMonitor.overview.capacity', { used: reading.disk.used, total: reading.disk.total })
    : reading ? unavailable : '—';
  return (
    <section className="system-overview" aria-labelledby={headingId}>
      <header className="overview-heading">
        <h3 id={headingId}>{t('systemMonitor.systemOverview')}</h3>
        <span className="overview-status" data-status={status} role="status" aria-live={status === 'ready' ? 'off' : 'polite'} title={updatedText || undefined}>
          <span className="overview-status-dot" aria-hidden="true" />
          {status === 'error' ? t('systemMonitor.overview.refreshFailed')
            : updatedAt !== null ? <time dateTime={new Date(updatedAt).toISOString()} aria-label={updatedText}>{timeFormat.format(updatedAt)}</time>
              : emptyMessage ?? t('systemMonitor.overview.loading')}
        </span>
      </header>
      <Card className="overflow-hidden rounded-lg shadow-none">
        <CardContent className="px-3 py-0 last:pb-3">
          <div className="overview-metrics" aria-busy={status === 'loading'}>
            <div className="overview-cpu">
              <div className="overview-cpu-heading">
                <span className="overview-metric-label">{t('systemMonitor.cpu')}</span>
                <span className="overview-cpu-window">{t('systemMonitor.overview.lastFiveMinutes')}</span>
                <span className="overview-value" role={cpu === null ? 'img' : 'meter'}
                  aria-label={cpu === null ? `${t('systemMonitor.cpu')}: ${unavailable}` : t('systemMonitor.cpu')}
                  aria-valuemin={cpu === null ? undefined : 0} aria-valuemax={cpu === null ? undefined : 100}
                  aria-valuenow={cpu ?? undefined} aria-valuetext={cpu === null ? undefined : formatPercent(cpu)}
                  data-severity={usageSeverity(cpu)}>
                  {formatPercent(cpu)}
                </span>
              </div>
              <CpuHistory history={history} end={end} timeFormat={timeFormat} formatPercent={formatPercent} />
              {reading && <CpuCoreGrid key={state.connectionId} reading={reading} formatPercent={formatPercent} />}
              {reading && <CpuTopology groups={reading.cpuCoreGroups} formatCount={count => numberFormat.format(count)} />}
              <LoadAverageMeters reading={reading} />
            </div>
            <MetricRow label={t('systemMonitor.memory')} value={reading?.memory.percent ?? null} detail={capacity(reading?.memory)} color={MEMORY_COLOR} loading={!reading} formatPercent={formatPercent}>
              <MemorySparkline data={chartData} domain={domain} />
            </MetricRow>
            <MetricRow label={t('systemMonitor.disk')} value={reading?.disk.percent ?? null} detail={diskCapacity} color={MEMORY_COLOR} loading={!reading} formatPercent={formatPercent} />
            {reading?.swap.total !== null && reading?.swap.total !== undefined && reading.swap.total > 0 && (
              <MetricRow label={t('systemMonitor.swap')} value={reading.swap.percent} detail={capacity(reading.swap)} color="var(--chart-5)" loading={false} formatPercent={formatPercent} />
            )}
          </div>
          <div className="overview-history">
            <MonitorHistoryChart data={chartData}
              series={[
                { key: 'cpu', label: t('systemMonitor.cpu'), color: CPU_COLOR },
                { key: 'memory', label: t('systemMonitor.memory'), color: MEMORY_COLOR },
              ]}
              heading={t('systemMonitor.overview.lastFiveMinutes')} label={t('systemMonitor.overview.chartLabel')}
              emptyMessage={emptyMessage ?? (status === 'error' ? unavailable : undefined)}
              yDomain={PERCENT_DOMAIN} yTicks={PERCENT_TICKS} formatValue={formatPercent} formatTick={formatPercent} />
          </div>
        </CardContent>
      </Card>
    </section>
  );
}
