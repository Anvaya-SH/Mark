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
  File01Icon,
  Location01Icon,
  UserGroupIcon,
} from '@hugeicons/core-free-icons';
import {
  MarkCheckIcon,
  MarkDownloadIcon,
  MarkExtendIcon,
} from '../MarkIcons';
import { Button } from '../ui/Button';
import { ButtonGroup, ButtonGroupItem } from '../ui/Button';
import { MarkReaderOverlay } from './MarkReaderOverlay';
import { DUR, EASE_SCENE } from '../../lib/motion';

export const FlightListCard: React.FC<{ title?: string; flights: FlightLeg[] }> = ({ title, flights }) => {
  const [expanded, setExpanded] = useState(false);
  const items = (Array.isArray(flights) ? flights : []).filter(
    (f) => f && typeof f === 'object' && (f.from || f.to || f.airline || f.flightNumber),
  );
  const needsFold = items.length > 3;
  if (items.length === 0) return null;

  return (
    <div
      className="mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel"
      data-testid="flight-list-card"
    >
      {(title || needsFold) && (
        <div className="flex items-center justify-between gap-2 px-4 pt-3.5 pb-1">
          <div className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-secondary)]">
            <HugeiconsIcon icon={Airplane01Icon} className="size-3.5 shrink-0" />
            <span className="truncate" title={title || 'Flights'}>{title || 'Flights'}</span>
          </div>
          {needsFold && (
            <Button
              type="button"
              size="sm"
              material="clear"
              className="min-h-11 shrink-0"
              aria-expanded={expanded}
              aria-label={expanded ? 'Collapse flights' : `Show all ${items.length} flights`}
              onClick={() => setExpanded((e) => !e)}
            >
              {expanded ? 'Collapse' : `All ${items.length}`}
            </Button>
          )}
        </div>
      )}

      <motion.div
        data-testid="flight-list"
        initial={false}
        animate={{ height: !expanded && needsFold ? 245 : 'auto' }}
        transition={{ duration: DUR.scene, ease: EASE_SCENE }}
        className={`flex flex-col gap-1.5 overflow-hidden p-3 ${!expanded && needsFold ? '_19hvse2' : ''}`}
      >
        {items.map((f, idx) => (
          <div key={idx} className="_19hvse3 px-2 py-2" data-testid="flight-row">
            <div className="_19hvse4 text-[12px] font-semibold tracking-tight">
              <span className="max-w-[34px] truncate" title={f.carrierCode}>{f.carrierCode}</span>
            </div>
            <div className="_19hvse7 min-w-0">
              <div className="_19hvse6 flex min-w-0 items-center gap-2 text-[var(--text-primary)]">
                <span className="min-w-0 truncate" title={[f.departTime, f.from].filter(Boolean).join(' ') || undefined}>
                  {[f.departTime, f.from].filter(Boolean).join(' ')}
                </span>
                <span className="shrink-0 text-[var(--text-secondary)]">→</span>
                <span className="min-w-0 truncate" title={[f.arriveTime, f.to].filter(Boolean).join(' ') || undefined}>
                  {[f.arriveTime, f.to].filter(Boolean).join(' ')}
                </span>
              </div>
              <div className="mt-1 truncate text-[12px] text-[var(--text-secondary)]" title={[f.airline, f.flightNumber, f.stops, f.duration].filter(Boolean).join(' · ') || undefined}>
                {[f.airline, f.flightNumber, f.stops, f.duration].filter(Boolean).join(' · ')}
              </div>
            </div>
            {f.price && <div className="_19hvse9 shrink-0">{f.price}</div>}
          </div>
        ))}
      </motion.div>
    </div>
  );
};

type TableCellValue = { text: string; url?: string; align?: 'left' | 'right' };
const tableCollator = new Intl.Collator(undefined, { numeric: true });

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

  const normalized = React.useMemo(() => {
    if (!table || typeof table !== 'object') return { headers: [] as { label: string; align: 'left' | 'right' }[], rows: [] as TableCellValue[][] };
    if ('columns' in table && Array.isArray((table as unknown as { columns?: unknown }).columns)) {
      const cols = (table as unknown as { columns: { label: string; key: string; align?: 'left' | 'right'; href?: string }[] }).columns
        .filter((c) => c && typeof c === 'object');
      const srcRows = Array.isArray((table as unknown as { rows?: unknown }).rows) ? (table as unknown as { rows: Record<string, unknown>[] }).rows : [];
      const headers = cols.map((c) => ({ label: String(c.label ?? ''), align: c.align || 'left' as const }));
      const rows: TableCellValue[][] = srcRows.map((row) => {
        const r = row && typeof row === 'object' ? row : {};
        return cols.map((col, ci) => ({
          text: String(r[col.key] ?? ''),
          url: ci === 0 && typeof r.href === 'string' ? r.href : undefined,
          align: col.align || 'left' as const,
        }));
      });
      return { headers, rows };
    }
    const headerLabels = Array.isArray((table as unknown as { headers?: unknown }).headers) ? (table as unknown as { headers: unknown[] }).headers.map((h) => String(h ?? '')) : [];
    const srcRows2 = Array.isArray((table as unknown as { rows?: unknown }).rows) ? (table as unknown as { rows: unknown[][] }).rows : [];
    const headers = headerLabels.map((label) => ({ label, align: 'left' as const }));
    const rows: TableCellValue[][] = srcRows2.map((row) => {
      const r = Array.isArray(row) ? row : [];
      return headerLabels.map((_, index) => {
        const cell = r[index];
        return typeof cell === 'string' || cell == null
          ? { text: cell == null ? '' : String(cell), align: 'left' as const }
          : { text: String((cell as { text?: unknown }).text ?? ''), url: typeof (cell as { url?: unknown }).url === 'string' ? (cell as { url: string }).url : undefined, align: 'left' as const };
      });
    });
    return { headers, rows };
  }, [table]);

  const sortedRows = React.useMemo(() => {
    if (sortCol === null) return normalized.rows;
    return [...normalized.rows].sort((a, b) => {
      const va = a[sortCol]?.text || '';
      const vb = b[sortCol]?.text || '';
      return sortAsc ? tableCollator.compare(va, vb) : tableCollator.compare(vb, va);
    });
  }, [normalized.rows, sortCol, sortAsc]);

  const updateEdgeFade = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const left = el.scrollLeft > 4 ? Math.min(72, el.scrollLeft * 1.5) : 0;
    const right = maxScroll - el.scrollLeft > 4 ? Math.min(72, (maxScroll - el.scrollLeft) * 1.5) : 0;
    el.style.setProperty('--fade-l', `${left}px`);
    el.style.setProperty('--fade-r', `${right}px`);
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

  if (normalized.headers.length === 0 || normalized.rows.length === 0) return null;

  const needsFold = sortedRows.length > 6;
  const isFolded = !expanded && needsFold;
  const colTemplate = normalized.headers.map((_, i) => (i === 0 ? 'minmax(112px, max-content)' : 'minmax(144px, max-content)')).join(' ');

  const renderCell = (cell: TableCellValue) => cell.url ? (
    <a href={cell.url} target="_blank" rel="noreferrer" className="underline decoration-dotted underline-offset-2 hover:text-[var(--text-primary)]">
      {cell.text}
    </a>
  ) : cell.text === '✓' ? (
    <span className="font-semibold text-[var(--system-green)]" aria-label="Yes">✓</span>
  ) : cell.text === '✗' ? (
    <span className="font-semibold text-[var(--text-tertiary)]" aria-label="No">✗</span>
  ) : cell.text;

  const renderSortButton = (label: string, column: number, wrap = false) => (
    <Button
      type="button"
      size="sm"
      material="clear"
      className={wrap ? '!h-auto min-h-11 !max-w-full !whitespace-normal !px-2 text-left' : 'min-h-11'}
      onClick={() => handleSort(column)}
      icon={<HugeiconsIcon icon={ArrowUpDownIcon} />}
      iconPosition="end"
    >
      <span className={wrap ? '[overflow-wrap:anywhere]' : undefined}>{label}</span>
    </Button>
  );

  const renderGridTable = () => (
    <div
      className="grid w-max min-w-full gap-x-6"
      style={{ gridTemplateColumns: colTemplate }}
      data-testid="table-grid"
    >
      {normalized.headers.map((h, i) => (
        <div
          key={`th-${i}`}
          className={`pt-[16px] pb-[8px] text-[12.5px] leading-[18px] font-normal tracking-[-0.01em] text-[var(--text-tertiary)] ${
            h.align === 'right' ? 'text-right' : 'text-left'
          }`}
          data-column={i}
        >
          {renderSortButton(h.label, i)}
        </div>
      ))}

      {(isFolded ? sortedRows.slice(0, 7) : sortedRows).map((row, ri) => (
        <React.Fragment key={`row-${ri}`}>
          {row.map((cell, ci) => (
            <div
              key={`cell-${ri}-${ci}`}
              data-column={ci}
              data-kind="text"
              className={`min-w-0 break-words py-[8px] text-[13.5px] leading-[18.2px] tracking-[-0.01em] ${
                cell.align === 'right' ? 'text-right tabular-nums' : 'text-left'
              } ${ci === 0 ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]'}`}
            >
              {renderCell(cell)}
            </div>
          ))}
        </React.Fragment>
      ))}
    </div>
  );

  const renderExpandedTable = () => (
    <table className="w-full table-auto border-collapse text-left" data-testid="table-grid-expanded">
      <thead>
        <tr>
          {normalized.headers.map((header, i) => (
            <th
              key={i}
              scope="col"
              aria-sort={sortCol === i ? (sortAsc ? 'ascending' : 'descending') : 'none'}
              className={`min-w-[96px] px-2 pt-4 pb-2 align-top text-[12.5px] font-normal text-[var(--text-tertiary)] ${header.align === 'right' ? 'text-right' : 'text-left'}`}
            >
              {renderSortButton(header.label, i, true)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {sortedRows.map((row, ri) => (
          <tr key={ri}>
            {row.map((cell, ci) => (
              <td
                key={ci}
                className={`min-w-[96px] px-2 py-2 align-top text-[13.5px] leading-[18.2px] tracking-[-0.01em] [overflow-wrap:anywhere] ${
                  cell.align === 'right' ? 'text-right tabular-nums' : 'text-left'
                } ${ci === 0 ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]'}`}
              >
                {renderCell(cell)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <>
      <div
        className="group/card relative mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel"
        data-testid="table-card"
        data-shape="scroll"
      >
        <div className="flex min-h-[51px] items-center justify-between gap-2 border-b border-[var(--stroke-primary)] px-4 py-1">
          <div className="flex min-w-0 items-baseline gap-2" data-testid="card-title-stack">
            <span className="truncate text-[14.5px] leading-[19px] font-medium tracking-[-0.014em] text-[var(--text-primary)]">
              {table.title || 'Comparison'}
            </span>
            {table.subtitle && (
              <span className="truncate text-[12px] text-[var(--text-secondary)]">{table.subtitle}</span>
            )}
          </div>
          <ButtonGroup size="sm" material="clear" aria-label="Table actions">
            {needsFold && (
              <ButtonGroupItem className="min-h-11 min-w-11" aria-expanded={expanded} aria-label={expanded ? 'Show fewer rows' : `Show all ${sortedRows.length} rows`} onClick={() => setExpanded((e) => !e)}>
                {expanded ? <HugeiconsIcon icon={ArrowUp01Icon} size={14} /> : <HugeiconsIcon icon={ArrowDown01Icon} size={14} />}
                <span>{expanded ? 'Less' : `${sortedRows.length} rows`}</span>
              </ButtonGroupItem>
            )}
            <ButtonGroupItem
              className="min-h-11 min-w-11"
              onClick={() => setReaderOpen(true)}
              aria-label="Expand table"
              data-testid="table-expand-btn"
            >
              <MarkExtendIcon size={15} />
            </ButtonGroupItem>
          </ButtonGroup>
        </div>

        <motion.div
          data-testid="table-clip"
          animate={{ height: isFolded ? 276 : 'auto' }}
          transition={{ duration: DUR.scene, ease: EASE_SCENE }}
          className="relative overflow-hidden"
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
            className={`mark-scroll mark-table-scroll overflow-x-auto px-4 ${
              hasOrnament ? 'pb-[36px]' : 'pb-[18px]'
            }`}
          >
            {renderGridTable()}
          </div>

          {isFolded && (
            <button
              type="button"
              data-feather-blur=""
              aria-label={`Expand table to show all ${sortedRows.length} rows`}
              onClick={() => setExpanded(true)}
              className="absolute inset-x-0 bottom-0 h-11 w-full cursor-pointer"
            />
          )}
        </motion.div>
      </div>

      <MarkReaderOverlay
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        topLabel={table.title || 'Comparison'}
        subtitle={table.subtitle || `${normalized.headers.length} columns · ${sortedRows.length} rows`}
        maxWidthClass="max-w-[960px]"
        testId="table-reader"
        actions={
          <ButtonGroup size="lg" material="clear" aria-label="Export table">
            <ButtonGroupItem onClick={() => handleCopy('md')} aria-label="Copy Markdown">
              {copiedFormat === 'md' ? <MarkCheckIcon size={15} /> : <HugeiconsIcon icon={Copy01Icon} size={15} />}
              <span>{copiedFormat === 'md' ? 'Copied' : 'Markdown'}</span>
            </ButtonGroupItem>
            <ButtonGroupItem onClick={() => handleCopy('csv')} aria-label="Copy CSV">
              {copiedFormat === 'csv' ? <MarkCheckIcon size={15} /> : <HugeiconsIcon icon={File01Icon} size={15} />}
              <span>{copiedFormat === 'csv' ? 'Copied' : 'CSV'}</span>
            </ButtonGroupItem>
          </ButtonGroup>
        }
      >
        <div className="mark-scroll min-w-0 overflow-x-auto px-6 pb-6 sm:px-7">
          {readerOpen ? renderExpandedTable() : null}
        </div>
      </MarkReaderOverlay>
    </>
  );
};

export const CalendarCard: React.FC<{ event: CalendarEventData }> = ({ event }) => {
  if (!event || typeof event !== 'object' || typeof event.title !== 'string' || !event.title.trim() || !event.startIso || Number.isNaN(new Date(event.startIso).getTime())) return null;
  const start = new Date(event.startIso);
  const end = event.endIso && !Number.isNaN(new Date(event.endIso).getTime()) ? new Date(event.endIso) : new Date(start.getTime() + 3600000);
  const month = start.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
  const day = start.getDate();
  const timeRange = `${start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} – ${end.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;

  const downloadIcs = () => {
    const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Mark OS//Calendar//EN',
      'BEGIN:VEVENT',
      `UID:${event.id || Date.now()}@mark.local`,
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
      className="mt-1.5 w-full max-w-[440px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4"
      data-testid="calendar-card"
    >
      <div className="flex items-start gap-3.5">
        <div className="flex size-12 shrink-0 flex-col items-center justify-center rounded-[12px] bg-[var(--fill-tertiary)] border border-[var(--stroke-primary)]">
          <span className="text-[10px] font-semibold tracking-wider text-[var(--system-red)]">{month}</span>
          <span className="text-[18px] font-semibold leading-none text-[var(--text-primary)] tabular-nums">{day}</span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14.5px] font-medium text-[var(--text-primary)]" title={event.title}>{event.title}</div>
          <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[12.5px] text-[var(--text-secondary)]">
            <HugeiconsIcon icon={Calendar01Icon} className="size-3.5 shrink-0" />
            <span className="truncate">{start.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })} · {timeRange}</span>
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
        <Button
          type="button"
          size="sm"
          material="tinted"
          className="min-h-11 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
          icon={<MarkDownloadIcon size={15} />}
          onClick={downloadIcs}
        >
          Add to Calendar (.ics)
        </Button>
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

  if (typeof source !== 'string' || !source.trim()) return null;

  return (
    <>
      <div
        className="group/card mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel"
        data-testid="code-card"
      >
        <div className="flex min-h-[51px] items-center justify-between gap-2 border-b border-[var(--stroke-secondary)] px-4 py-1">
          <div className="flex items-center gap-2 min-w-0">
            <span className="shrink-0 rounded-md bg-[var(--fill-tertiary)] px-2 py-0.5 text-[11px] font-mono font-medium uppercase text-[var(--text-secondary)]">
              {language}
            </span>
            {title && <span className="truncate text-[13.5px] font-medium tracking-[-0.012em] text-[var(--text-primary)]" title={title}>{title}</span>}
          </div>
          <ButtonGroup size="sm" material="clear" aria-label="Code actions">
            {source.split('\n').length > 14 && (
              <ButtonGroupItem className="min-h-11 min-w-11" aria-expanded={expanded} onClick={() => setExpanded((e) => !e)}>
                {expanded ? 'Collapse' : 'Inline'}
              </ButtonGroupItem>
            )}
            <ButtonGroupItem className="min-h-11 min-w-11" onClick={handleCopy}>
              {copied ? <MarkCheckIcon size={14} /> : <HugeiconsIcon icon={Copy01Icon} size={14} />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </ButtonGroupItem>
            <ButtonGroupItem className="min-h-11 min-w-11" onClick={() => setReaderOpen(true)} aria-label="Expand code">
              <MarkExtendIcon size={14} />
            </ButtonGroupItem>
          </ButtonGroup>
        </div>
        <div className="relative">
          <pre
            className={`mark-scroll overflow-x-auto p-4 text-[12.5px] leading-[1.58] text-[var(--text-primary)] motion-safe:transition-[max-height] motion-safe:duration-200 [transition-timing-function:var(--ease-scene)] ${
              !expanded ? 'max-h-[300px] overflow-y-auto' : ''
            }`}
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            <code>{source}</code>
          </pre>
        </div>
      </div>

      <MarkReaderOverlay
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        topLabel={title || `${language.toUpperCase()} Snippet`}
        maxWidthClass="max-w-[860px]"
        testId="code-reader"
        actions={
          <Button
            type="button"
            size="lg"
            material="clear"
            icon={copied ? <MarkCheckIcon size={15} /> : <HugeiconsIcon icon={Copy01Icon} size={15} />}
            onClick={handleCopy}
          >
            {copied ? 'Copied' : 'Copy'}
          </Button>
        }
      >
        <pre
          className="mark-scroll overflow-auto p-7 text-[13.5px] leading-[1.62] text-[var(--text-primary)]"
          style={{ fontFamily: 'var(--font-mono)' }}
        >
          <code>{source}</code>
        </pre>
      </MarkReaderOverlay>
    </>
  );
};
