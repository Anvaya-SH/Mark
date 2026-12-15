import React, { useState } from 'react';
import { motion } from 'framer-motion';
import type { ChartSeriesPoint, MetricTileItem, TimelineEntry } from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Analytics01Icon,
  Clock01Icon,
  Copy01Icon,
  Maximize01Icon,
  Tick01Icon,
  TrendingDownIcon,
  TrendingUpIcon,
} from '@hugeicons/core-free-icons';
import { Button } from '../ui/Button';
import { Card } from '../ui/overlays';
import { MarkReaderOverlay } from './MarkReaderOverlay';

export const MetricsGridCard: React.FC<{
  title?: string;
  subtitle?: string;
  metrics: MetricTileItem[];
}> = ({ title, subtitle, metrics }) => {
  const rawItems = Array.isArray(metrics) ? metrics : ((metrics as unknown as { items?: MetricTileItem[] })?.items ?? []);
  const items = (Array.isArray(rawItems) ? rawItems : []).filter(
    (m) => m && typeof m === 'object' && (m.label || m.value !== undefined),
  );
  if (items.length === 0) return null;
  const cols = items.length === 1 ? 'grid-cols-1' : items.length === 2 ? 'grid-cols-2' : items.length >= 4 ? 'grid-cols-2' : 'grid-cols-3';
  return (
    <div
      className="mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4"
      data-testid="metrics-card"
    >
      {(title || subtitle) && (
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <span className="min-w-0 flex-1 truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]" title={title || 'Metrics'}>
            {title || 'Metrics'}
          </span>
          {subtitle && <span className="min-w-0 truncate text-[12px] text-[var(--text-secondary)]" title={subtitle}>{subtitle}</span>}
        </div>
      )}
      <div className={`grid gap-2 ${cols}`}>
        {items.map((m, idx) => (
          <Card key={`${m.label}-${idx}`} className="min-w-0 rounded-[16px] px-3 py-2.5 flex flex-col justify-between gap-1">
            <div className="flex items-center justify-between gap-1.5">
              <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text-secondary)]" title={m.label}>{m.label}</span>
              {m.delta && (
                <span
                  className={`inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium tabular-nums ${
                    m.trend === 'down'
                      ? 'text-[var(--system-red)]'
                      : m.trend === 'up'
                        ? 'text-[var(--system-green)]'
                        : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {m.trend === 'up' && <HugeiconsIcon icon={TrendingUpIcon} className="size-3" />}
                  {m.trend === 'down' && <HugeiconsIcon icon={TrendingDownIcon} className="size-3" />}
                  {m.delta}
                </span>
              )}
            </div>
            <div className="truncate text-[20px] font-medium tracking-tight text-[var(--text-primary)] tabular-nums leading-tight" title={String(m.value)}>
              {m.value}
            </div>
            {m.detail && <div className="truncate text-[11px] text-[var(--text-tertiary)]" title={m.detail}>{m.detail}</div>}
          </Card>
        ))}
      </div>
    </div>
  );
};

export const TimelineCard: React.FC<{
  title?: string;
  subtitle?: string;
  timeline: TimelineEntry[];
}> = ({ title, subtitle, timeline }) => {
  const rawEntries = Array.isArray(timeline) ? timeline : ((timeline as unknown as { entries?: TimelineEntry[]; items?: TimelineEntry[] })?.entries ?? (timeline as unknown as { items?: TimelineEntry[] })?.items ?? []);
  const entries = (Array.isArray(rawEntries) ? rawEntries : []).filter(
    (e) => e && typeof e === 'object' && (e.title || e.time),
  );
  if (entries.length === 0) return null;
  return (
  <div
    className="mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4"
    data-testid="timeline-card"
  >
    <div className="mb-3 flex items-center justify-between gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <HugeiconsIcon icon={Clock01Icon} className="size-3.5 text-[var(--text-secondary)] shrink-0" />
        <span className="min-w-0 truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]" title={title || 'Timeline'}>
          {title || 'Timeline'}
        </span>
      </div>
      {subtitle && <span className="min-w-0 truncate text-[12px] text-[var(--text-secondary)]" title={subtitle}>{subtitle}</span>}
    </div>
    <div className="space-y-2.5">
      {entries.map((item, idx) => (
        <div key={`${item.time}-${idx}`} className="relative flex gap-3">
          <div className="flex flex-col items-center pt-1.5">
            <span
              className={`size-2 rounded-full shrink-0 ${
                item.status === 'done'
                  ? 'bg-[var(--system-green)]'
                  : item.status === 'active'
                    ? 'bg-[var(--color-info)] ring-4 ring-[var(--fill-tertiary)]'
                    : 'bg-[var(--text-30)]'
              }`}
            />
            {idx < entries.length - 1 && (
              <span className="mt-1 w-px flex-1 bg-[var(--stroke-secondary)]" aria-hidden="true" />
            )}
          </div>
          <div className="min-w-0 flex-1 rounded-[12px] bg-[var(--cell-bg)] border border-[var(--stroke-secondary)] px-3 py-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-[var(--text-primary)]" title={item.title}>{item.title}</span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">{item.time}</span>
            </div>
            {item.detail && <div className="mt-0.5 [overflow-wrap:anywhere] text-[12px] text-[var(--text-secondary)]">{item.detail}</div>}
          </div>
        </div>
      ))}
    </div>
  </div>
  );
};

export const ChartCard: React.FC<{
  title?: string;
  subtitle?: string;
  chart: { kind?: 'bar' | 'line'; unit?: string; points: ChartSeriesPoint[] };
}> = ({ title, subtitle, chart }) => {
  const [readerOpen, setReaderOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const points = (Array.isArray(chart?.points) ? chart.points : []).filter(
    (pt) => pt && typeof pt === 'object' && (pt.label || Number.isFinite(Number(pt.value))),
  );
  if (points.length === 0) return null;
  const maxVal = Math.max(1, ...points.map((p) => Number(p.value) || 0));

  const handleCopyCsv = () => {
    const csv = ['Label,Value', ...points.map((p) => `"${String(p.label ?? '').replace(/"/g, '""')}",${p.value}`)].join('\n');
    navigator.clipboard.writeText(csv);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const renderBars = (compact: boolean) => (
    <div className={compact ? 'space-y-2.5 p-4' : 'space-y-3 p-6'}>
      {points.map((pt, idx) => {
        const pct = Math.max(4, Math.min(100, Math.round(((Number(pt.value) || 0) / maxVal) * 100)));
        return (
          <div key={`${pt.label}-${idx}`} className="space-y-1">
            <div className="flex items-baseline justify-between gap-2 text-[13px]">
              <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]" title={pt.label}>{pt.label}</span>
              <span className="shrink-0 font-mono text-[12.5px] tabular-nums text-[var(--text-secondary)]">
                {pt.displayValue || `${pt.value}${chart.unit ? ` ${chart.unit}` : ''}`}
              </span>
            </div>
            <div className="h-[8px] w-full overflow-hidden rounded-full bg-[var(--fill-tertiary)]">
              <motion.div
                initial={{ width: 0 }}
                animate={{ width: `${pct}%` }}
                transition={{ duration: 0.45, delay: idx * 0.05, ease: [0.22, 1, 0.36, 1] }}
                className="h-full rounded-full bg-[var(--fill-primary)]"
              />
            </div>
            {pt.hint && <div className="text-[11px] [overflow-wrap:anywhere] text-[var(--text-tertiary)]">{pt.hint}</div>}
          </div>
        );
      })}
    </div>
  );

  return (
    <>
      <div
        className="group/card mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel"
        data-testid="chart-card"
      >
        <div className="flex min-h-[51px] items-center justify-between gap-2 border-b border-[var(--stroke-secondary)] px-4 py-1">
          <div className="flex items-center gap-2 min-w-0">
            <HugeiconsIcon icon={Analytics01Icon} className="size-3.5 text-[var(--text-secondary)] shrink-0" />
            <span className="min-w-0 truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]" title={title || 'Breakdown'}>
              {title || 'Breakdown'}
            </span>
            {subtitle && <span className="min-w-0 truncate text-[12px] text-[var(--text-secondary)]" title={subtitle}>{subtitle}</span>}
          </div>
          <Button
            type="button"
            size="sm"
            material="clear"
            className="!size-11 !px-0"
            onClick={() => setReaderOpen(true)}
            aria-label="Expand chart"
            icon={<HugeiconsIcon icon={Maximize01Icon} />}
          />
        </div>
        {renderBars(true)}
      </div>

      <MarkReaderOverlay
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        topLabel={title || 'Chart'}
        subtitle={subtitle}
        maxWidthClass="max-w-[760px]"
        testId="chart-reader"
        actions={
          <Button
            type="button"
            size="lg"
            material="clear"
            icon={<HugeiconsIcon icon={copied ? Tick01Icon : Copy01Icon} />}
            onClick={handleCopyCsv}
          >
            {copied ? 'Copied' : 'CSV'}
          </Button>
        }
      >
        {renderBars(false)}
      </MarkReaderOverlay>
    </>
  );
};
