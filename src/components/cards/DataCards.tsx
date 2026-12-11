import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import type {
  CalendarEventData,
  FlightLeg,
  StructuredTablePresentation,
  TablePresentation,
} from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Airplane01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  ArrowUpDownIcon,
  Calendar01Icon,
  Copy01Icon,
  Download01Icon,
  File01Icon,
  Location01Icon,
  Maximize01Icon,
  Tick01Icon,
  UserGroupIcon,
} from '@hugeicons/core-free-icons';
import { GlassButton } from '../liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem } from '../liquid-glass/glass-button-group';
import { HarkReaderOverlay } from './HarkReaderOverlay';

export const FlightListCard: React.FC<{ title?: string; flights: FlightLeg[] }> = ({ title, flights }) => {
  const [expanded, setExpanded] = useState(false);
  const needsFold = flights.length > 3;

  return (
    <div
      className="mt-1.5 w-full max-w-[540px] rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] backdrop-blur-xl"
      data-testid="flight-list-card"
    >
      {(title || needsFold) && (
        <div className="flex items-center justify-between gap-2 px-4 pt-3.5 pb-1">
          <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-secondary)]">
            <HugeiconsIcon icon={Airplane01Icon} className="size-3.5" />
            <span>{title || 'Flights'}</span>
          </div>
          {needsFold && (
            <GlassButton
              type="button"
              size="sm"
              material="clear"
              onClick={() => setExpanded((e) => !e)}
            >
              {expanded ? 'Collapse' : `All ${flights.length}`}
            </GlassButton>
          )}
        </div>
      )}

      <div
        data-testid="flight-list"
        className={`flex flex-col gap-1.5 p-3 ${!expanded && needsFold ? 'max-h-[245px] overflow-hidden _19hvse2' : ''}`}
      >
        {flights.map((f, idx) => (
          <div key={idx} className="_19hvse3 px-2 py-2" data-testid="flight-row">
            <div className="_19hvse4 text-[12px] font-semibold tracking-tight">{f.carrierCode}</div>
            <div className="_19hvse7">
              <div className="_19hvse6 flex items-center gap-2 text-[var(--text-primary)]">
                <span>
                  {f.departTime} {f.from}
                </span>
                <span className="text-[var(--text-secondary)]">→</span>
                <span>
                  {f.arriveTime} {f.to}
                </span>
              </div>
              <div className="mt-1 text-[12px] text-[var(--text-secondary)]">
                {f.airline} · {f.flightNumber} · {f.stops} · {f.duration}
              </div>
            </div>
            {f.price && <div className="_19hvse9">{f.price}</div>}
          </div>
        ))}
      </div>
    </div>
  );
};

type TableCellValue = { text: string; url?: string; align?: 'left' | 'right' };

export const TableCard: React.FC<{
  table: TablePresentation | StructuredTablePresentation;
  hasOrnament?: boolean;
}> = ({ table, hasOrnament = false }) => {
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);
  const [copiedFormat, setCopiedFormat] = useState<'csv' | 'md' | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [fadeMask, setFadeMask] = useState({ left: 0, right: 0 });

  const normalized = React.useMemo(() => {
    if ('columns' in table) {
      const headers = table.columns.map((c) => ({ label: c.label, align: c.align || 'left' }));
      const rows: TableCellValue[][] = table.rows.map((row) =>
        table.columns.map((col, ci) => ({
          text: String(row[col.key] ?? ''),
          url: ci === 0 ? row.href : undefined,
          align: col.align || 'left',
        }))
      );
      return { headers, rows };
    }
    const headers = table.headers.map((label) => ({ label, align: 'left' as const }));
    const rows: TableCellValue[][] = table.rows.map((row) =>
      row.map((cell) =>
        typeof cell === 'string'
          ? { text: cell, align: 'left' as const }
          : { text: cell.text, url: cell.url, align: 'left' as const }
      )
    );
    return { headers, rows };
  }, [table]);

  const sortedRows = React.useMemo(() => {
    if (sortCol === null) return normalized.rows;
    return [...normalized.rows].sort((a, b) => {
      const va = a[sortCol]?.text || '';
      const vb = b[sortCol]?.text || '';
      return sortAsc
        ? va.localeCompare(vb, undefined, { numeric: true })
        : vb.localeCompare(va, undefined, { numeric: true });
    });
  }, [normalized.rows, sortCol, sortAsc]);

  const updateEdgeFade = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const left = el.scrollLeft > 4 ? Math.min(72, el.scrollLeft * 1.5) : 0;
    const right = maxScroll - el.scrollLeft > 4 ? Math.min(72, (maxScroll - el.scrollLeft) * 1.5) : 0;
    setFadeMask((prev) =>
      Math.abs(prev.left - left) < 1 && Math.abs(prev.right - right) < 1 ? prev : { left, right }
    );
  }, []);

  useEffect(() => {
    updateEdgeFade();
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateEdgeFade);
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateEdgeFade, normalized.headers.length, sortedRows.length]);

  const handleSort = (colIdx: number) => {
    if (sortCol === colIdx) setSortAsc((a) => !a);
    else {
      setSortCol(colIdx);
      setSortAsc(true);
    }
  };

  const handleCopy = (format: 'csv' | 'md') => {
    const headerLine = normalized.headers.map((h) => h.label);
    let out = '';
    if (format === 'csv') {
      const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
      out = [headerLine.map(esc).join(','), ...sortedRows.map((r) => r.map((c) => esc(c.text)).join(','))].join('\n');
    } else {
      out = [
        `| ${headerLine.join(' | ')} |`,
        `| ${headerLine.map(() => '---').join(' | ')} |`,
        ...sortedRows.map((r) => `| ${r.map((c) => c.text.replace(/\|/g, '\\|')).join(' | ')} |`),
      ].join('\n');
    }
    navigator.clipboard.writeText(out);
    setCopiedFormat(format);
    setTimeout(() => setCopiedFormat(null), 1600);
  };

  const needsFold = sortedRows.length > 6;
  const isFolded = !expanded && needsFold;
  const colTemplate = normalized.headers.map((_, i) => (i === 0 ? 'minmax(112px, max-content)' : 'minmax(144px, max-content)')).join(' ');

  const renderGridTable = (compact: boolean) => (
    <div
      className={compact ? 'grid w-max min-w-full gap-x-6' : 'grid w-full gap-x-6'}
      style={{ gridTemplateColumns: compact ? colTemplate : `repeat(${Math.max(1, normalized.headers.length)}, minmax(120px, 1fr))` }}
      data-testid={compact ? 'table-grid' : 'table-grid-expanded'}
    >
      {normalized.headers.map((h, i) => (
        <div
          key={`th-${i}`}
          className={`pt-[16px] pb-[8px] text-[12.5px] leading-[18px] font-normal tracking-[-0.01em] text-[var(--text-tertiary)] ${
            h.align === 'right' ? 'text-right' : 'text-left'
          }`}
          data-column={i}
        >
          <GlassButton
            type="button"
            size="sm"
            material="clear"
            onClick={() => handleSort(i)}
            icon={<HugeiconsIcon icon={ArrowUpDownIcon} />}
            iconPosition="end"
          >
            {h.label}
          </GlassButton>
        </div>
      ))}

      {sortedRows.map((row, ri) => (
        <React.Fragment key={`row-${ri}`}>
          {row.map((cell, ci) => (
            <div
              key={`cell-${ri}-${ci}`}
              data-column={ci}
              data-kind="text"
              className={`py-[8px] text-[13.5px] leading-[18.2px] tracking-[-0.01em] ${
                cell.align === 'right' ? 'text-right tabular-nums' : 'text-left'
              } ${ci === 0 ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]'}`}
            >
              {cell.url ? (
                <a
                  href={cell.url}
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-dotted underline-offset-2 hover:text-[var(--text-primary)]"
                >
                  {cell.text}
                </a>
              ) : cell.text === '✓' ? (
                <span className="font-semibold text-[var(--system-green)]" aria-label="Yes">✓</span>
              ) : cell.text === '✗' ? (
                <span className="font-semibold text-[var(--text-tertiary)]" aria-label="No">✗</span>
              ) : (
                cell.text
              )}
            </div>
          ))}
        </React.Fragment>
      ))}
    </div>
  );

  return (
    <>
      <div
        className="group/card relative mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] backdrop-blur-xl"
        data-testid="table-card"
        data-shape="scroll"
      >
        <div className="flex h-[51px] items-center justify-between gap-2 border-b border-[var(--stroke-primary)] px-4">
          <div className="flex min-w-0 items-baseline gap-2" data-testid="card-title-stack">
            <span className="truncate text-[14.5px] leading-[19px] font-medium tracking-[-0.014em] text-[var(--text-primary)]">
              {table.title || 'Comparison'}
            </span>
            {table.subtitle && (
              <span className="truncate text-[12px] text-[var(--text-secondary)]">{table.subtitle}</span>
            )}
          </div>
          <GlassButtonGroup size="sm" material="clear" aria-label="Table actions">
            {needsFold && (
              <GlassButtonGroupItem onClick={() => setExpanded((e) => !e)}>
                <HugeiconsIcon icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} />
                <span>{expanded ? 'Less' : `${sortedRows.length} rows`}</span>
              </GlassButtonGroupItem>
            )}
            <GlassButtonGroupItem
              onClick={() => setReaderOpen(true)}
              aria-label="Expand table"
              data-testid="table-expand-btn"
            >
              <HugeiconsIcon icon={Maximize01Icon} />
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        </div>

        <motion.div
          data-testid="table-clip"
          animate={{ maxHeight: isFolded ? 276 : 2200 }}
          transition={{ type: 'spring', stiffness: 168, damping: 23 }}
          className={`relative ${isFolded ? 'overflow-hidden' : ''}`}
          style={
            isFolded
              ? {
                  maskImage: 'linear-gradient(to bottom, black 0, black calc(100% - 36px), rgba(0,0,0,0) 100%)',
                  WebkitMaskImage: 'linear-gradient(to bottom, black 0, black calc(100% - 36px), rgba(0,0,0,0) 100%)',
                }
              : undefined
          }
        >
          <div
            ref={scrollRef}
            onScroll={updateEdgeFade}
            data-testid="table-scroll"
            className={`hark-scroll hark-table-scroll overflow-x-auto px-4 ${
              hasOrnament ? 'pb-[36px]' : 'pb-[18px]'
            }`}
            style={
              {
                '--fade-l': `${fadeMask.left}px`,
                '--fade-r': `${fadeMask.right}px`,
              } as React.CSSProperties
            }
          >
            {renderGridTable(true)}
          </div>

          {isFolded && (
            <div
              data-feather-blur=""
              aria-hidden="true"
              onClick={() => setExpanded(true)}
              className="pointer-events-auto absolute inset-x-0 bottom-0 h-[36px] cursor-pointer"
            />
          )}
        </motion.div>
      </div>

      <HarkReaderOverlay
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        topLabel={table.title || 'Comparison'}
        subtitle={table.subtitle || `${normalized.headers.length} columns · ${sortedRows.length} rows`}
        maxWidthClass="max-w-[960px]"
        testId="table-reader"
        actions={
          <GlassButtonGroup size="lg" material="clear" aria-label="Export table">
            <GlassButtonGroupItem onClick={() => handleCopy('md')} aria-label="Copy Markdown">
              <HugeiconsIcon icon={copiedFormat === 'md' ? Tick01Icon : Copy01Icon} />
              <span>{copiedFormat === 'md' ? 'Copied' : 'Markdown'}</span>
            </GlassButtonGroupItem>
            <GlassButtonGroupItem onClick={() => handleCopy('csv')} aria-label="Copy CSV">
              <HugeiconsIcon icon={copiedFormat === 'csv' ? Tick01Icon : File01Icon} />
              <span>{copiedFormat === 'csv' ? 'Copied' : 'CSV'}</span>
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        }
      >
        <div className="lark-scroll overflow-auto px-7 py-6">
          {renderGridTable(false)}
        </div>
      </HarkReaderOverlay>
    </>
  );
};

export const CalendarCard: React.FC<{ event: CalendarEventData }> = ({ event }) => {
  const start = new Date(event.startIso);
  const end = event.endIso ? new Date(event.endIso) : new Date(start.getTime() + 3600000);
  const month = start.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
  const day = start.getDate();
  const timeRange = `${start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} – ${end.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;

  const downloadIcs = () => {
    const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Lark OS//Calendar//EN',
      'BEGIN:VEVENT',
      `UID:${event.id || Date.now()}@lark.local`,
      `DTSTAMP:${fmt(new Date())}`,
      `DTSTART:${fmt(start)}`,
      `DTEND:${fmt(end)}`,
      `SUMMARY:${event.title}`,
      event.location ? `LOCATION:${event.location}` : '',
      event.description ? `DESCRIPTION:${event.description.replace(/\n/g, '\\n')}` : '',
      'END:VEVENT',
      'END:VCALENDAR',
    ]
      .filter(Boolean)
      .join('\r\n');
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${event.title.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.ics`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="mt-1.5 w-full max-w-[440px] rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-4 backdrop-blur-xl"
      data-testid="calendar-card"
    >
      <div className="flex items-start gap-3.5">
        <div className="flex size-12 shrink-0 flex-col items-center justify-center rounded-[12px] bg-[var(--fill-tertiary)] border border-[var(--stroke-primary)]">
          <span className="text-[10px] font-semibold tracking-wider text-rose-400">{month}</span>
          <span className="text-[18px] font-semibold leading-none text-[var(--text-primary)] tabular-nums">{day}</span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14.5px] font-medium text-[var(--text-primary)]">{event.title}</div>
          <div className="mt-1 flex items-center gap-1.5 text-[12.5px] text-[var(--text-secondary)]">
            <HugeiconsIcon icon={Calendar01Icon} className="size-3.5" />
            <span>{start.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })} · {timeRange}</span>
          </div>
          {event.location && (
            <div className="mt-1 flex items-center gap-1.5 text-[12.5px] text-[var(--text-secondary)]">
              <HugeiconsIcon icon={Location01Icon} className="size-3.5 shrink-0" />
              <span className="truncate">{event.location}</span>
            </div>
          )}
          {event.attendees && event.attendees.length > 0 && (
            <div className="mt-1 flex items-center gap-1.5 text-[12px] text-[var(--text-tertiary)]">
              <HugeiconsIcon icon={UserGroupIcon} className="size-3.5 shrink-0" />
              <span className="truncate">{event.attendees.join(', ')}</span>
            </div>
          )}
        </div>
      </div>

      <div className="mt-3.5 flex justify-end border-t border-[var(--stroke-secondary)] pt-2.5">
        <GlassButton
          type="button"
          size="sm"
          material="tinted"
          className="bg-[#3291FF] text-white"
          icon={<HugeiconsIcon icon={Download01Icon} />}
          onClick={downloadIcs}
        >
          Add to Calendar (.ics)
        </GlassButton>
      </div>
    </div>
  );
};

export const CodeCard: React.FC<{ title?: string; language?: string; source: string }> = ({
  title,
  language = 'text',
  source,
}) => {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(source);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <>
      <div
        className="group/card mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] backdrop-blur-xl"
        data-testid="code-card"
      >
        <div className="flex h-[51px] items-center justify-between gap-2 border-b border-[var(--stroke-secondary)] px-4">
          <div className="flex items-center gap-2 min-w-0">
            <span className="rounded-md bg-[var(--fill-tertiary)] px-2 py-0.5 text-[11px] font-mono font-medium uppercase text-[var(--text-secondary)]">
              {language}
            </span>
            {title && <span className="truncate text-[13.5px] font-medium tracking-[-0.012em] text-[var(--text-primary)]">{title}</span>}
          </div>
          <GlassButtonGroup size="sm" material="clear" aria-label="Code actions">
            {source.split('\n').length > 14 && (
              <GlassButtonGroupItem onClick={() => setExpanded((e) => !e)}>
                {expanded ? 'Collapse' : 'Inline'}
              </GlassButtonGroupItem>
            )}
            <GlassButtonGroupItem onClick={handleCopy}>
              <HugeiconsIcon icon={copied ? Tick01Icon : Copy01Icon} />
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </GlassButtonGroupItem>
            <GlassButtonGroupItem onClick={() => setReaderOpen(true)} aria-label="Expand code">
              <HugeiconsIcon icon={Maximize01Icon} />
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        </div>
        <div className="relative">
          <pre
            className={`lark-scroll overflow-x-auto p-4 text-[12.5px] leading-[1.58] text-[var(--text-primary)] ${
              !expanded ? 'max-h-[300px] overflow-y-auto' : ''
            }`}
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            <code>{source}</code>
          </pre>
        </div>
      </div>

      <HarkReaderOverlay
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        topLabel={title || `${language.toUpperCase()} Snippet`}
        maxWidthClass="max-w-[860px]"
        testId="code-reader"
        actions={
          <GlassButton
            type="button"
            size="lg"
            material="clear"
            icon={<HugeiconsIcon icon={copied ? Tick01Icon : Copy01Icon} />}
            onClick={handleCopy}
          >
            {copied ? 'Copied' : 'Copy'}
          </GlassButton>
        }
      >
        <pre
          className="lark-scroll overflow-auto p-7 text-[13.5px] leading-[1.62] text-[var(--text-primary)]"
          style={{ fontFamily: 'var(--font-mono)' }}
        >
          <code>{source}</code>
        </pre>
      </HarkReaderOverlay>
    </>
  );
};
