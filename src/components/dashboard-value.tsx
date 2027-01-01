import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowLeft, ArrowRight, CircleCheck, Pause, Pencil, RefreshCw } from 'lucide-react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { ConnectionData } from '@/lib/connection-storage';
import { DASHBOARD_EDIT_CONNECTION_EVENT, type CommandDataSource, type Dashboard, type DashboardCommandWidget } from '@/lib/dashboard-config';
import type { DashboardRuntime, DashboardWidgetReading } from '@/lib/dashboard-runtime';
import { monitorChartData } from '@/lib/monitor-data';
import { dashboardConnectionLabel } from '@/lib/dashboard-labels';
import { Button } from './ui/button';
import { MonitorError, MonitorValue } from './monitor-value';

export function DashboardConnectionStatus({ id, runtime, paused, reading, compact = false }: {
  id: string; runtime: DashboardRuntime; paused: boolean; reading?: DashboardWidgetReading; compact?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const connection = runtime.connectionState(id);
  const failed = !!reading?.error || connection.status === 'needsAuth' || connection.status === 'retrying' || connection.status === 'missing';
  if (compact && !paused && !failed && reading?.updatedAt !== undefined && connection.status === 'connected') return <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground" role="status"><CircleCheck className="size-3 text-emerald-600" /><time dateTime={new Date(reading.updatedAt).toISOString()} title={t('dashboard.lastSuccess', { time: new Date(reading.updatedAt).toLocaleTimeString(i18n.resolvedLanguage) })}>{new Date(reading.updatedAt).toLocaleTimeString(i18n.resolvedLanguage)}</time></span>;
  return <div className="space-y-1 text-xs mt-2" role="status">
    <div className={`flex items-center gap-1.5 flex-wrap ${failed ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
      {paused ? <Pause className="size-3 shrink-0" /> : failed ? <AlertTriangle className="size-3.5 shrink-0" /> : reading?.updatedAt ? <CircleCheck className="size-3.5 text-emerald-600 shrink-0" /> : null}
      <span>{paused ? t('dashboard.states.paused') : connection.status !== 'connected' ? t(`dashboard.connectionStates.${connection.status}`) : reading?.error ? t(reading.updatedAt !== undefined ? 'dashboard.stale' : 'dashboard.failed') : reading?.updatedAt ? t('dashboard.updated') : t('dashboard.waitingData')}</span>
      {reading?.updatedAt !== undefined && <span>{t('dashboard.lastSuccess', { time: new Date(reading.updatedAt).toLocaleTimeString(i18n.resolvedLanguage) })}</span>}
      {!paused && failed && connection.status !== 'missing' && <Button variant="ghost" size="sm" className="h-6 px-1 text-xs" onClick={() => runtime.retry(id)}><RefreshCw className="size-3" />{t('dashboard.retry')}</Button>}
      {connection.status === 'needsAuth' && <Button variant="ghost" size="sm" className="h-6 px-1 text-xs" onClick={() => window.dispatchEvent(new CustomEvent(DASHBOARD_EDIT_CONNECTION_EVENT, { detail: id }))}><Pencil className="size-3" />{t('dashboard.editConnection')}</Button>}
    </div>
    {connection.error && <p className="text-muted-foreground break-words">{connection.error}</p>}
    {!!reading?.error && <MonitorError error={reading.error} result={reading.result} />}
  </div>;
}

export function DashboardValue({ board, widget, source, runtime, connections, visible = true, fill = false }: {
  board: Dashboard; widget: DashboardCommandWidget; source: CommandDataSource; runtime: DashboardRuntime; connections: ConnectionData[]; visible?: boolean; fill?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(0);
  const [hiddenFields, setHiddenFields] = useState<Set<string>>(new Set());
  // Keep filter/page state, but release heavy table/chart DOM and derived arrays in hidden tabs.
  if (!visible) return null;
  const label = (id: string) => dashboardConnectionLabel(id, connections);
  const effectiveFilter = source.connectionIds.includes(filter) ? filter : 'all';
  const selected = effectiveFilter === 'all' ? source.connectionIds : [effectiveFilter];
  const reading = (id: string) => runtime.widgetReading(board.id, widget.id, id);
  const status = (id: string, compact = false) => <DashboardConnectionStatus id={id} runtime={runtime} paused={board.paused} reading={reading(id)} compact={compact} />;
  const containerClass = fill ? 'h-full min-h-0 flex flex-col gap-3' : 'space-y-3';
  const selector = source.connectionIds.length > 1 ? <select className="h-8 min-w-0 max-w-full self-start shrink-0 rounded-md border bg-background px-2 text-xs" aria-label={t('dashboard.filterConnections')} value={effectiveFilter} onChange={event => { setFilter(event.target.value); setPage(0); }}>
    <option value="all">{t('dashboard.allConnections')}</option>{source.connectionIds.map(id => <option key={id} value={id}>{label(id)}</option>)}
  </select> : <span className="text-xs text-muted-foreground truncate">{label(source.connectionIds[0])}</span>;
  if (widget.display === 'text') {
    const id = selected[0];
    return <div className={containerClass}><div className="flex gap-1 overflow-x-auto pb-1 shrink-0" role="group" aria-label={t('dashboard.filterConnections')}>
      {source.connectionIds.map(connectionId => <Button key={connectionId} size="sm" aria-pressed={id === connectionId} variant={id === connectionId ? 'secondary' : 'ghost'} className="text-xs max-w-56 shrink-0" title={label(connectionId)} onClick={() => setFilter(connectionId)}><span className="truncate">{label(connectionId)}</span></Button>)}
    </div><div className={`rounded-md bg-muted/40 p-3 min-h-32 ${fill ? 'flex-1 overflow-auto [&_pre]:max-h-none' : ''}`}><MonitorValue module={widget} data={reading(id)?.data} /></div><div className="shrink-0">{status(id)}</div></div>;
  }
  if (widget.display === 'number') return <div className={containerClass}>{source.connectionIds.length > 1 && selector}<div className={`grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-4 overflow-auto ${fill ? 'flex-1 min-h-0 content-start' : 'max-h-80'}`}>
    {selected.map(id => <div key={id} className="min-w-0 p-3 rounded-lg bg-muted/30"><p className="text-xs font-medium truncate mb-3" title={label(id)}>{label(id)}</p><div className={`mb-3 tabular-nums ${reading(id)?.error ? 'opacity-60' : ''}`}><MonitorValue module={widget} data={reading(id)?.data} /></div>{status(id, true)}</div>)}
  </div></div>;
  if (widget.display === 'table') {
    const tables = selected.map(id => {
      const data = reading(id)?.data;
      return { id, rows: data?.kind === 'table' ? data.rows : [] };
    });
    const totalRows = tables.reduce((total, table) => total + table.rows.length, 0);
    const pages = Math.max(1, Math.ceil(totalRows / 50));
    const currentPage = Math.min(page, pages - 1);
    let offset = 0;
    const rows: Array<{ id: string; cells: string[]; index: number }> = [];
    for (const table of tables) {
      const start = Math.max(0, currentPage * 50 - offset);
      const end = Math.max(0, (currentPage + 1) * 50 - offset);
      offset += table.rows.length;
      for (let index = start; index < Math.min(end, table.rows.length); index++) rows.push({ id: table.id, cells: table.rows[index], index });
    }
    return <div className={containerClass}>{selector}
      <div className={`${fill ? 'flex-1 min-h-24' : 'max-h-80'} overflow-auto rounded-md border`} tabIndex={0} role="region" aria-label={widget.name}><table className="w-full min-w-max text-xs text-left"><thead><tr>
        <th className="sticky top-0 left-0 z-20 bg-card p-2 border-b">{t('dashboard.connection')}</th>
        {widget.fields.map((field, index) => <th key={index} className="sticky top-0 z-10 bg-card p-2 border-b font-medium">{field.label || field.path || t('monitor.value')}</th>)}
      </tr></thead><tbody>{rows.map(row => <tr key={`${row.id}:${row.index}`}>
        <td className="sticky left-0 bg-card z-10 p-2 border-b"><span className={`block max-w-44 truncate ${reading(row.id)?.error ? 'text-amber-600' : ''}`} title={label(row.id)}>{!!reading(row.id)?.error && <AlertTriangle className="inline size-3 mr-1" />}{label(row.id)}</span></td>
        {row.cells.map((cell, index) => <td key={index} className="p-2 border-b"><span className="block max-w-64 truncate" title={cell}>{cell}</span></td>)}
      </tr>)}</tbody></table></div>
      {!rows.length && <p className="text-xs text-muted-foreground">{t(selected.some(id => reading(id)?.data?.kind === 'table') ? 'monitor.emptyTable' : 'monitor.noData')}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground shrink-0"><span>{t('dashboard.rows', { count: totalRows })}</span><div className="flex items-center gap-2"><Button variant="outline" size="icon" className="size-7" disabled={!currentPage} aria-label={t('dashboard.previousPage')} onClick={() => setPage(currentPage - 1)}><ArrowLeft className="size-3" /></Button><span>{t('dashboard.page', { page: currentPage + 1, pages })}</span><Button variant="outline" size="icon" className="size-7" disabled={currentPage + 1 >= pages} aria-label={t('dashboard.nextPage')} onClick={() => setPage(currentPage + 1)}><ArrowRight className="size-3" /></Button></div></div>
      {selected.map(id => {
        const data = reading(id)?.data;
        return data?.kind === 'table' && data.total > 200 ? <p key={id} className="text-xs text-amber-600 dark:text-amber-400">{label(id)} · {t('monitor.tableLimit', { total: data.total })}</p> : null;
      })}
      <details className="text-xs shrink-0"><summary className="cursor-pointer text-muted-foreground">{t('dashboard.connectionDetails')}</summary><div className="space-y-3 pt-2">{selected.map(id => <div key={id}><p className="font-medium">{label(id)}</p>{status(id)}</div>)}</div></details>
      {selected.filter(id => reading(id)?.error || runtime.connectionState(id).status !== 'connected').map(id => <div key={id}><p className="text-xs font-medium">{label(id)}</p>{status(id)}</div>)}
    </div>;
  }
  const colors = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)'];
  const fields = widget.fields.map((field, index) => ({ ...field, index })).filter(field => !hiddenFields.has(field.path));
  const now = runtime.getTime();
  const points = new Map(selected.map(id => [id, monitorChartData((reading(id)?.samples ?? []).filter(sample => now - sample.timestamp <= 300_000))]));
  const series = selected.flatMap(id => {
    const data = points.get(id)!;
    const latest = reading(id)?.error ? undefined : data[data.length - 1];
    return fields.map(field => ({
      id: `${id}:${field.index}`, label: `${label(id)} · ${field.label || field.path || t('monitor.value')}`,
      field, color: colors[(source.connectionIds.indexOf(id) * widget.fields.length + field.index) % colors.length],
      data, latest: latest?.[`v${field.index}`],
    }));
  });
  const precision = Number.isFinite(widget.decimals) ? Math.max(0, Math.min(10, Math.trunc(widget.decimals))) : 0;
  return <div className={containerClass}><div className="flex justify-between gap-2 flex-wrap shrink-0">{selector}<details className="text-xs"><summary className="cursor-pointer text-muted-foreground py-2">{t('dashboard.metrics')}</summary><div className="flex gap-3 flex-wrap py-2">{widget.fields.map((field, index) => <label key={index} className="flex items-center gap-1"><input type="checkbox" checked={!hiddenFields.has(field.path)} onChange={() => setHiddenFields(previous => { const next = new Set(previous); if (next.has(field.path)) next.delete(field.path); else next.add(field.path); return next; })} />{field.label || field.path || t('monitor.value')}</label>)}</div></details></div>
    <div className={`${fill ? 'flex-1 min-h-32' : 'h-48'} min-w-0`} role="img" aria-label={t('monitor.chartLabel', { name: widget.name })}>{visible && <ResponsiveContainer width="100%" height="100%"><LineChart margin={{ top: 4, right: 12, bottom: 4, left: 0 }}>
      <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
      <XAxis dataKey="timestamp" type="number" domain={[now - 300_000, now]} allowDataOverflow tickFormatter={value => new Date(Number(value)).toLocaleTimeString(i18n.resolvedLanguage)} tick={{ fontSize: 10, fill: 'var(--muted-foreground)' }} minTickGap={35} />
      <YAxis width={44} tick={{ fontSize: 10, fill: 'var(--muted-foreground)' }} />
      <Tooltip labelFormatter={value => new Date(Number(value)).toLocaleTimeString(i18n.resolvedLanguage)} formatter={value => value == null ? '—' : `${Number(value).toLocaleString(i18n.resolvedLanguage, { maximumFractionDigits: precision })} ${widget.unit}`} contentStyle={{ background: 'var(--popover)', borderColor: 'var(--border)', fontSize: 12 }} />
      {series.map(line => <Line key={line.id} data={line.data} dataKey={`v${line.field.index}`} name={line.label} stroke={line.color} strokeWidth={1.75} connectNulls={false} dot={line.data.length === 1 ? { r: 2.5 } : false} isAnimationActive={false} />)}
    </LineChart></ResponsiveContainer>}</div>
    <div className="flex gap-x-4 gap-y-1 flex-wrap text-xs shrink-0">
      {series.map(line => (
        <span key={line.id} className="flex min-w-0 items-center gap-1">
          <span className="inline-block h-0.5 w-3 shrink-0" style={{ background: line.color }} />
          <span className="truncate" title={line.label}>{line.label}</span>
          <span className="font-mono tabular-nums">
            {line.latest == null ? '—' : line.latest.toLocaleString(i18n.resolvedLanguage, { maximumFractionDigits: precision }) + widget.unit}
          </span>
        </span>
      ))}
    </div>
    {!fields.length && <p className="text-xs text-muted-foreground">{t('dashboard.noMetrics')}</p>}
    <div className="flex flex-wrap gap-x-4 gap-y-2 pt-2 border-t shrink-0">{selected.map(id => <div key={id} className="min-w-0 flex flex-wrap items-center gap-x-2"><span className="text-[11px] text-muted-foreground max-w-48 truncate" title={label(id)}>{label(id)}</span>{status(id, true)}</div>)}</div>
  </div>;
}
