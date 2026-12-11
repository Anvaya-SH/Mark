import React, { useState } from 'react';
import { motion } from 'framer-motion';
import type { ChartSeriesPoint, MetricTileItem, TimelineEntry } from '@shared/types';
import { BarChart3, Check, Clock, Copy, Maximize2, TrendingDown, TrendingUp } from 'lucide-react';
import { Squircle } from '../Squircle';
import { HarkReaderOverlay } from './HarkReaderOverlay';

export const MetricsGridCard: React.FC<{
  title?: string;
  subtitle?: string;
  metrics: MetricTileItem[];
}> = ({ title, subtitle, metrics }) => {
  const cols = metrics.length === 2 ? 'grid-cols-2' : metrics.length >= 4 ? 'grid-cols-2' : 'grid-cols-3';
  return (
    <Squircle radius={22} className="glass-solid modeT mt-1.5 w-full max-w-[512px] p-4" data-testid="metrics-card">
      {(title || subtitle) && (
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <span className="truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]">
            {title || 'Metrics'}
          </span>
          {subtitle && <span className="truncate text-[12px] text-[var(--text-secondary)]">{subtitle}</span>}
        </div>
      )}
      <div className={`grid gap-[8px] ${cols}`}>
        {metrics.map((m, idx) => (
          <motion.div
            key={`${m.label}-${idx}`}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22, delay: idx * 0.04 }}
            className="rounded-[14px] bg-[var(--cell-bg)] border border-[var(--stroke-secondary)] px-3 py-2.5 flex flex-col justify-between gap-1 hover:bg-[var(--hover-wash)] transition-colors"
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="truncate text-[12px] text-[var(--text-secondary)]">{m.label}</span>
              {m.delta && (
                <span
                  className={`inline-flex items-center gap-0.5 text-[11px] font-medium tabular-nums ${
                    m.trend === 'down'
                      ? 'text-[var(--system-red)]'
                      : m.trend === 'up'
                        ? 'text-[var(--system-green)]'
                        : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {m.trend === 'up' && <TrendingUp className="h-3 w-3" />}
                  {m.trend === 'down' && <TrendingDown className="h-3 w-3" />}
                  {m.delta}
                </span>
              )}
            </div>
            <div className="text-[20px] font-medium tracking-tight text-[var(--text-primary)] tabular-nums leading-tight">
              {m.value}
            </div>
            {m.detail && <div className="truncate text-[11px] text-[var(--text-tertiary)]">{m.detail}</div>}
          </motion.div>
        ))}
      </div>
    </Squircle>
  );
};

export const TimelineCard: React.FC<{
  title?: string;
  subtitle?: string;
  timeline: TimelineEntry[];
}> = ({ title, subtitle, timeline }) => (
  <Squircle radius={22} className="glass-solid modeT mt-1.5 w-full max-w-[512px] p-4" data-testid="timeline-card">
    <div className="mb-3 flex items-center justify-between gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <Clock className="h-3.5 w-3.5 text-[var(--text-secondary)] shrink-0" />
        <span className="truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]">
          {title || 'Timeline'}
        </span>
      </div>
      {subtitle && <span className="truncate text-[12px] text-[var(--text-secondary)]">{subtitle}</span>}
    </div>
    <div className="space-y-2.5">
      {timeline.map((item, idx) => (
        <div key={`${item.time}-${idx}`} className="relative flex gap-3">
          <div className="flex flex-col items-center pt-1.5">
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                item.status === 'done'
                  ? 'bg-[var(--system-green)]'
                  : item.status === 'active'
                    ? 'bg-[var(--color-info)] ring-4 ring-[var(--fill-tertiary)]'
                    : 'bg-[var(--text-30)]'
              }`}
            />
            {idx < timeline.length - 1 && (
              <span className="mt-1 w-px flex-1 bg-[var(--stroke-secondary)]" aria-hidden="true" />
            )}
          </div>
          <div className="min-w-0 flex-1 rounded-[12px] bg-[var(--cell-bg)] border border-[var(--stroke-secondary)] px-3 py-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[13.5px] font-medium text-[var(--text-primary)]">{item.title}</span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">{item.time}</span>
            </div>
            {item.detail && <div className="mt-0.5 text-[12px] text-[var(--text-secondary)]">{item.detail}</div>}
          </div>
        </div>
      ))}
    </div>
  </Squircle>
);

export const ChartCard: React.FC<{
  title?: string;
  subtitle?: string;
  chart: { kind?: 'bar' | 'line'; unit?: string; points: ChartSeriesPoint[] };
}> = ({ title, subtitle, chart }) => {
  const [readerOpen, setReaderOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const maxVal = Math.max(1, ...chart.points.map((p) => Number(p.value) || 0));

  const handleCopyCsv = () => {
    const csv = ['Label,Value', ...chart.points.map((p) => `"${p.label.replace(/"/g, '""')}",${p.value}`)].join('\n');
    navigator.clipboard.writeText(csv);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const renderBars = (compact: boolean) => (
    <div className={compact ? 'space-y-2.5 p-4' : 'space-y-3 p-6'}>
      {chart.points.map((pt, idx) => {
        const pct = Math.max(4, Math.min(100, Math.round(((Number(pt.value) || 0) / maxVal) * 100)));
        return (
          <div key={`${pt.label}-${idx}`} className="space-y-1">
            <div className="flex items-baseline justify-between gap-2 text-[13px]">
              <span className="truncate font-medium text-[var(--text-primary)]">{pt.label}</span>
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
            {pt.hint && <div className="text-[11px] text-[var(--text-tertiary)]">{pt.hint}</div>}
          </div>
        );
      })}
    </div>
  );

  return (
    <>
      <Squircle radius={22} className="glass-solid modeT group/card mt-1.5 w-full max-w-[512px]" data-testid="chart-card">
        <div className="flex h-[51px] items-center justify-between border-b border-[var(--stroke-secondary)] px-4">
          <div className="flex items-center gap-2 min-w-0">
            <BarChart3 className="h-3.5 w-3.5 text-[var(--text-secondary)] shrink-0" />
            <span className="truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]">
              {title || 'Breakdown'}
            </span>
            {subtitle && <span className="truncate text-[12px] text-[var(--text-secondary)]">{subtitle}</span>}
          </div>
          <button
            type="button"
            onClick={() => setReaderOpen(true)}
            aria-label="Expand chart"
            className="inline-flex h-[28px] w-[28px] items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] opacity-75 group-hover/card:opacity-100 hover:text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </div>
        {renderBars(true)}
      </Squircle>

      <HarkReaderOverlay
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        topLabel={title || 'Chart'}
        subtitle={subtitle}
        maxWidthClass="max-w-[760px]"
        testId="chart-reader"
        actions={
          <button
            type="button"
            onClick={handleCopyCsv}
            className="glass-regular modeT press-scale hover-wash flex h-[48px] items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-4 text-[12.5px] font-medium text-[var(--text-primary)] cursor-pointer"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-[var(--system-green)]" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? 'Copied' : 'CSV'}</span>
          </button>
        }
      >
        {renderBars(false)}
      </HarkReaderOverlay>
    </>
  );
};
