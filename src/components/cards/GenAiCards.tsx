import React, { useEffect, useMemo, useState } from 'react';
import type {
  GenAiFormFieldData,
  ItineraryDayData,
  KanbanColumnData,
  OutlineNodeData,
  QuizQuestionData,
} from '@shared/types';
import { motion } from 'framer-motion';
import { MarkCheckIcon, MarkClockIcon, MarkForwardChevronIcon, MarkGlobeIcon, MarkInfoIcon } from '../MarkIcons';
import { DUR, EASE_SCENE } from '../../lib/motion';

/**
 * Generative-AI card family (16 kinds): quiz, itinerary, pros_cons, faq,
 * kanban, steps, countdown, poll, rating, form, places, playlist, video,
 * diff, quote, outline. LLM-authored via mark-card JSON (see guidance in
 * server/agent.ts + backend/mark_api.py); interactive kinds keep local state
 * only, except Form which submits through onSendMessage.
 */

const Shell: React.FC<{
  title?: string;
  subtitle?: string;
  testId: string;
  children: React.ReactNode;
}> = ({ title, subtitle, testId, children }) => (
  <div className="mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4" data-testid={testId}>
    {(title || subtitle) && (
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]" title={title || undefined}>
          {title || 'Details'}
        </span>
        {subtitle && <span className="min-w-0 max-w-[50%] truncate text-[12px] text-[var(--text-secondary)]" title={subtitle}>{subtitle}</span>}
      </div>
    )}
    {children}
  </div>
);

const cellCls =
  'rounded-[14px] bg-[var(--cell-bg)] border border-[var(--stroke-secondary)] px-3 py-2.5';

const validHttpUrl = (u: unknown): string | null => {
  if (typeof u !== 'string' || !u.trim()) return null;
  try {
    const parsed = new URL(u);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
};

/* ---------------- Quiz ---------------- */
export const QuizCard: React.FC<{ title?: string; questions: QuizQuestionData[] }> = ({ title, questions }) => {
  const qs = (Array.isArray(questions) ? questions : []).filter(
    (q) => q && typeof q === 'object' && typeof q.question === 'string' && q.question.trim()
      && Array.isArray(q.options) && q.options.length > 0 && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < q.options.length,
  );
  const sig = JSON.stringify(qs);
  const [picked, setPicked] = useState<Record<number, number>>({});
  useEffect(() => { setPicked({}); }, [sig]);
  const answered = Object.keys(picked).length;
  const score = qs.reduce((acc, q, i) => acc + (picked[i] === q.answer ? 1 : 0), 0);
  if (qs.length === 0) return null;
  return (
    <Shell title={title || 'Quiz'} subtitle={qs.length ? `${score}/${qs.length} correct` : undefined} testId="quiz-card">
      <div className="space-y-3">
        {qs.map((q, qi) => (
          <div key={qi} className={cellCls}>
            <div className="text-[13.5px] font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
              {qi + 1}. {q.question}
            </div>
            <div className="mt-2 space-y-1.5">
              {(q.options || []).map((opt, oi) => {
                const isPicked = picked[qi] === oi;
                const revealed = picked[qi] !== undefined;
                const cls = revealed && oi === q.answer
                  ? 'border-[var(--system-green)] bg-[var(--cell-bg)] text-[var(--text-primary)]'
                  : revealed && isPicked
                    ? 'border-[var(--system-red)] bg-[var(--cell-bg)] text-[var(--text-primary)]'
                    : 'border-[var(--stroke-secondary)] text-[var(--text-secondary)] hover:bg-[var(--hover-wash)]';
                return (
                  <button
                    key={oi}
                    type="button"
                    disabled={revealed}
                    aria-pressed={isPicked}
                    onClick={() => setPicked((prev) => ({ ...prev, [qi]: oi }))}
                    className={`flex min-h-11 w-full items-center gap-2 rounded-[10px] border px-2.5 py-1.5 text-left text-[13px] transition-colors duration-[120ms] motion-safe:active:scale-[0.99] disabled:cursor-default ${cls}`}
                  >
                    <span className="w-4 shrink-0 text-[11px] font-medium opacity-70">{String.fromCharCode(65 + oi)}</span>
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{opt}</span>
                    {revealed && oi === q.answer && <MarkCheckIcon size={13} className="shrink-0 text-[var(--system-green)]" />}
                  </button>
                );
              })}
            </div>
            {picked[qi] !== undefined && q.explanation && (
              <div className="mt-2 text-[12px] leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]">{q.explanation}</div>
            )}
          </div>
        ))}
        {qs.length > 0 && answered === qs.length && (
          <div className="text-center text-[13px] font-medium text-[var(--text-primary)]">
            {score === qs.length ? 'Perfect — ' : ''}You scored {score} / {qs.length}
          </div>
        )}
      </div>
    </Shell>
  );
};

/* ---------------- Itinerary ---------------- */
export const ItineraryCard: React.FC<{ title?: string; destination?: string; days: ItineraryDayData[] }> = ({
  title,
  destination,
  days,
}) => {
  const daysList = (Array.isArray(days) ? days : []).filter(
    (d) => d && typeof d === 'object' && (d.title || d.day || (Array.isArray(d.items) && d.items.length > 0)),
  );
  if (daysList.length === 0) return null;
  return (
  <Shell title={title || 'Itinerary'} subtitle={destination} testId="itinerary-card">
    <div className="space-y-3">
      {daysList.map((d, di) => (
        <div key={di} className={cellCls}>
          <div className="flex items-baseline gap-2">
            <span className="text-[13px] font-semibold text-[var(--text-primary)]">{d.day}</span>
            {d.date && <span className="text-[11.5px] text-[var(--text-secondary)]">{d.date}</span>}
            {d.title && <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--text-secondary)]">{d.title}</span>}
          </div>
          <div className="mt-2 space-y-1.5">
            {(Array.isArray(d.items) ? d.items : []).filter((it) => it && typeof it === 'object' && it.title).map((it, ii) => (
              <div key={ii} className="flex gap-2 text-[12.5px]">
                {it.time && <span className="w-[52px] shrink-0 tabular-nums text-[var(--text-tertiary)]">{it.time}</span>}
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-[var(--text-primary)]">
                  {it.title}
                  {it.detail && <span className="text-[var(--text-secondary)]"> — {it.detail}</span>}
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  </Shell>
  );
};

/* ---------------- Pros & Cons ---------------- */
export const ProsConsCard: React.FC<{ title?: string; pros: string[]; cons: string[]; verdict?: string }> = ({
  title,
  pros,
  cons,
  verdict,
}) => {
  const prosList = (Array.isArray(pros) ? pros : []).filter((x) => typeof x === 'string' && x.trim());
  const consList = (Array.isArray(cons) ? cons : []).filter((x) => typeof x === 'string' && x.trim());
  if (prosList.length === 0 && consList.length === 0) return null;
  return (
  <Shell title={title || 'Pros & Cons'} testId="pros-cons-card">
    <div className="grid grid-cols-2 gap-2">
      <div className="min-w-0 rounded-[14px] border border-[var(--system-green)] bg-[var(--cell-bg)] px-3 py-2.5">
        <div className="mb-1.5 text-[11px] font-semibold tracking-wide text-[var(--system-green)]">PROS</div>
        <ul className="space-y-1">
          {prosList.map((x, i) => (
            <li key={i} className="flex gap-1.5 text-[12.5px] leading-snug text-[var(--text-primary)]">
              <span className="text-[var(--system-green)]">+</span><span className="min-w-0 [overflow-wrap:anywhere]">{x}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="min-w-0 rounded-[14px] border border-[var(--system-red)] bg-[var(--cell-bg)] px-3 py-2.5">
        <div className="mb-1.5 text-[11px] font-semibold tracking-wide text-[var(--system-red)]">CONS</div>
        <ul className="space-y-1">
          {consList.map((x, i) => (
            <li key={i} className="flex gap-1.5 text-[12.5px] leading-snug text-[var(--text-primary)]">
              <span className="text-[var(--system-red)]">−</span><span className="min-w-0 [overflow-wrap:anywhere]">{x}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
    {verdict && <div className="mt-2.5 text-[12.5px] leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]"><span className="font-medium text-[var(--text-primary)]">Verdict: </span>{verdict}</div>}
  </Shell>
  );
};

/* ---------------- FAQ ---------------- */
export const FaqCard: React.FC<{ title?: string; items: { q: string; a: string }[] }> = ({ title, items }) => {
  const [openIdx, setOpenIdx] = useState<number | null>(0);
  const list = (Array.isArray(items) ? items : []).filter((it) => it && typeof it === 'object' && typeof it.q === 'string' && it.q.trim());
  const sig = JSON.stringify(list);
  useEffect(() => { setOpenIdx(0); }, [sig]);
  if (list.length === 0) return null;
  return (
    <Shell title={title || 'FAQ'} subtitle={list.length ? `${list.length} questions` : undefined} testId="faq-card">
      <div className="space-y-1.5">
        {list.map((item, i) => {
          const open = openIdx === i;
          return (
            <div key={i} className={cellCls}>
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpenIdx(open ? null : i)}
                className="flex min-h-11 w-full cursor-pointer items-center gap-2 text-left transition-transform duration-[120ms] motion-safe:active:scale-[0.99]"
              >
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-[13px] font-medium text-[var(--text-primary)]">{item.q}</span>
                <MarkForwardChevronIcon size={14} className={`shrink-0 text-[var(--text-tertiary)] transition-transform duration-200 [transition-timing-function:var(--ease-scene)] ${open ? 'rotate-90' : ''}`} />
              </button>
              <motion.div
                initial={false}
                animate={{ height: open ? 'auto' : 0, opacity: open ? 1 : 0 }}
                transition={{ duration: DUR.scene, ease: EASE_SCENE }}
                className="overflow-hidden"
              >
                <div aria-hidden={!open} className="mt-1.5 text-[12.5px] leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]">{typeof item.a === 'string' ? item.a : ''}</div>
              </motion.div>
            </div>
          );
        })}
      </div>
    </Shell>
  );
};

/* ---------------- Kanban ---------------- */
export const KanbanCard: React.FC<{ title?: string; columns: KanbanColumnData[] }> = ({ title, columns }) => {
  const cols = (Array.isArray(columns) ? columns : []).filter(
    (col) => col && typeof col === 'object' && (col.id || col.title),
  );
  if (cols.length === 0) return null;
  return (
  <Shell title={title || 'Board'} testId="kanban-card">
    <div className="flex min-w-0 max-w-full gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {cols.map((col) => {
        const cards = (Array.isArray(col.cards) ? col.cards : []).filter((c) => c && typeof c === 'object' && c.title);
        return (
        <div key={col.id || col.title} className="min-w-[150px] max-w-[220px] flex-1 rounded-[14px] border border-[var(--stroke-secondary)] bg-[var(--thin-bg)] px-2.5 py-2">
          <div className="mb-2 flex min-w-0 items-center justify-between gap-1">
            <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--text-primary)]" title={col.title || undefined}>{col.title}</span>
            <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-tertiary)]">{cards.length}</span>
          </div>
          <div className="space-y-1.5">
            {cards.map((c, ci) => (
              <div key={ci} className="min-w-0 rounded-[10px] bg-[var(--cell-bg)] border border-[var(--stroke-secondary)] px-2.5 py-2">
                <div className="text-[12.5px] leading-snug [overflow-wrap:anywhere] text-[var(--text-primary)]">{c.title}</div>
                {c.tag && <div className="mt-1 inline-block max-w-full truncate rounded-full bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]" title={c.tag}>{c.tag}</div>}
              </div>
            ))}
          </div>
        </div>
        );
      })}
    </div>
  </Shell>
  );
};

/* ---------------- Steps ---------------- */
export const StepsCard: React.FC<{ title?: string; steps: { title: string; detail?: string; minutes?: number }[] }> = ({
  title,
  steps,
}) => {
  const list = (Array.isArray(steps) ? steps : []).filter((st) => st && typeof st === 'object' && typeof st.title === 'string' && st.title.trim());
  const sig = JSON.stringify(list);
  const [done, setDone] = useState<Record<number, boolean>>({});
  useEffect(() => { setDone({}); }, [sig]);
  if (list.length === 0) return null;
  const doneCount = list.filter((_, i) => done[i]).length;
  const pct = list.length ? Math.round((doneCount / list.length) * 100) : 0;
  return (
    <Shell title={title || 'Steps'} subtitle={list.length ? `${doneCount}/${list.length} done` : undefined} testId="steps-card">
      <div className="mb-3 h-[6px] overflow-hidden rounded-full bg-[var(--fill-tertiary)]">
        <div className="h-full rounded-full bg-[var(--system-green)] motion-safe:transition-[width] motion-safe:duration-200 [transition-timing-function:var(--ease-scene)]" style={{ width: `${pct}%` }} />
      </div>
      <div className="space-y-1.5">
        {list.map((s, i) => {
          const isDone = !!done[i];
          return (
            <button
              key={i}
              type="button"
              aria-pressed={isDone}
              onClick={() => setDone((prev) => ({ ...prev, [i]: !prev[i] }))}
              className={`flex min-h-11 w-full items-start gap-2.5 rounded-[12px] border px-3 py-2.5 text-left transition-colors duration-[120ms] motion-safe:active:scale-[0.99] ${cellCls}`}
            >
              <span className={`mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold ${isDone ? 'border-[var(--system-green)] bg-[var(--system-green)] text-[var(--fill-primary-on)]' : 'border-[var(--stroke-primary)] text-[var(--text-tertiary)]'}`}>
                {isDone ? '✓' : i + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className={`block text-[13px] font-medium [overflow-wrap:anywhere] ${isDone ? 'text-[var(--text-secondary)] line-through' : 'text-[var(--text-primary)]'}`}>{s.title}</span>
                {s.detail && <span className="mt-0.5 block text-[12px] [overflow-wrap:anywhere] text-[var(--text-secondary)]">{s.detail}</span>}
              </span>
              {s.minutes != null && (
                <span className="inline-flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-[var(--text-tertiary)]">
                  <MarkClockIcon size={12} />{s.minutes}m
                </span>
              )}
            </button>
          );
        })}
      </div>
    </Shell>
  );
};

/* ---------------- Countdown ---------------- */
export const CountdownCard: React.FC<{ title?: string; targetAt: string; note?: string }> = ({ title, targetAt, note }) => {
  const target = useMemo(() => new Date(targetAt).getTime(), [targetAt]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const start = Date.now();
    setNow(start);
    if (start >= target) return;
    const id = window.setInterval(() => {
      const n = Date.now();
      setNow(n);
      // Once the moment passes the card is static text; stop ticking (and
      // re-rendering) every second forever.
      if (n >= target) window.clearInterval(id);
    }, 1000);
    return () => window.clearInterval(id);
  }, [targetAt, target]);
  if (!Number.isFinite(target)) {
    return (
      <Shell title={title || 'Countdown'} testId="countdown-card">
        {note && <div className="mb-3 text-[12.5px] text-[var(--text-secondary)]">{note}</div>}
        <div className="text-center text-[13.5px] leading-relaxed text-[var(--text-secondary)]">
          Countdown unavailable — this date could not be parsed.
          {typeof targetAt === 'string' && targetAt.trim() && (
            <span className="mt-1 block text-[11.5px] [overflow-wrap:anywhere] text-[var(--text-tertiary)]">{targetAt}</span>
          )}
        </div>
      </Shell>
    );
  }
  const diff = target - now;
  const past = diff <= 0;
  const secs = Math.abs(Math.floor(diff / 1000));
  const parts = [
    { v: Math.floor(secs / 86400), label: 'days' },
    { v: Math.floor(secs / 3600) % 24, label: 'hrs' },
    { v: Math.floor(secs / 60) % 60, label: 'min' },
    { v: secs % 60, label: 'sec' },
  ];
  return (
    <Shell title={title || 'Countdown'} testId="countdown-card">
      {note && <div className="mb-3 text-[12.5px] text-[var(--text-secondary)]">{note}</div>}
      {past ? (
        <div className="text-center text-[15px] font-medium text-[var(--text-primary)]">It’s time.</div>
      ) : (
        <div className="grid grid-cols-4 gap-2">
          {parts.map((p) => (
            <div key={p.label} className={`${cellCls} text-center`}>
              <div className="text-[22px] font-medium tabular-nums leading-none text-[var(--text-primary)]">{p.v}</div>
              <div className="mt-1 text-[10px] uppercase tracking-wide text-[var(--text-tertiary)]">{p.label}</div>
            </div>
          ))}
        </div>
      )}
      <div className="mt-2 text-center text-[11.5px] text-[var(--text-tertiary)]">{new Date(targetAt).toLocaleString()}</div>
    </Shell>
  );
};

/* ---------------- Poll ---------------- */
export const PollCard: React.FC<{ title?: string; question: string; options: { label: string; votes?: number }[] }> = ({ title, question, options }) => {
  const [voted, setVoted] = useState<number | null>(null);
  const opts = (Array.isArray(options) ? options : []).filter((o) => o && typeof o === 'object' && typeof o.label === 'string' && o.label.trim());
  const sig = JSON.stringify({ question, opts });
  useEffect(() => { setVoted(null); }, [sig]);
  if (typeof question !== 'string' || !question.trim() || opts.length === 0) return null;
  const total = opts.reduce((a, o) => a + Math.max(0, Number(o.votes) || 0), 0) + (voted !== null ? 1 : 0);
  return (
    <Shell title={title || 'Poll'} subtitle={total ? `${total} votes` : undefined} testId="poll-card">
      <div className="mb-2.5 text-[14px] font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">{question}</div>
      <div className="space-y-1.5">
        {opts.map((o, i) => {
          const votes = Math.max(0, Number(o.votes) || 0) + (voted === i ? 1 : 0);
          const pct = total ? Math.round((votes / total) * 100) : 0;
          return (
            <button
              key={i}
              type="button"
              disabled={voted !== null}
              aria-pressed={voted === i}
              onClick={() => setVoted(i)}
              className="relative min-h-11 w-full overflow-hidden rounded-[12px] border border-[var(--stroke-secondary)] px-3 py-2 text-left transition-colors duration-[120ms] motion-safe:active:scale-[0.99] hover:bg-[var(--hover-wash)] disabled:cursor-default"
            >
              {voted !== null && (
                <span className="absolute inset-y-0 left-0 bg-[var(--fill-primary)] opacity-15" style={{ width: `${pct}%` }} />
              )}
              <span className="relative flex items-center justify-between gap-2 text-[13px]">
                <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]" title={o.label}>{o.label}</span>
                {voted !== null && <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">{pct}%</span>}
              </span>
            </button>
          );
        })}
      </div>
      {voted !== null && <div className="mt-2 text-[11.5px] text-[var(--text-tertiary)]">Vote counted locally — thanks.</div>}
    </Shell>
  );
};

/* ---------------- Rating ---------------- */
export const RatingCard: React.FC<{ title?: string; question: string; max?: number }> = ({ title, question, max }) => {
  const top = typeof max === 'number' && max >= 2 && max <= 10 ? max : 5;
  const [value, setValue] = useState(0);
  const [hover, setHover] = useState(0);
  const sig = JSON.stringify({ question, top });
  useEffect(() => { setValue(0); setHover(0); }, [sig]);
  if (typeof question !== 'string' || !question.trim()) return null;
  const shown = hover || value;
  return (
    <Shell title={title || 'Your rating'} testId="rating-card">
      <div className="mb-2 text-[13.5px] [overflow-wrap:anywhere] text-[var(--text-primary)]">{question}</div>
      <div className="flex flex-wrap items-center gap-1" onMouseLeave={() => setHover(0)}>
        {Array.from({ length: top }, (_, i) => i + 1).map((n) => (
          <button
            key={n}
            type="button"
            aria-label={`Rate ${n} of ${top}`}
            aria-pressed={value === n}
            onMouseEnter={() => setHover(n)}
            onClick={() => setValue(n)}
            className={`flex size-11 cursor-pointer items-center justify-center text-[26px] leading-none transition-transform duration-[120ms] motion-safe:hover:scale-110 ${n <= shown ? 'text-[var(--system-orange)]' : 'text-[var(--text-tertiary)]'}`}
          >
            ★
          </button>
        ))}
        <span className="ml-2 text-[12.5px] tabular-nums text-[var(--text-secondary)]">{value ? `${value}/${top} — thanks!` : `of ${top}`}</span>
      </div>
    </Shell>
  );
};

/* ---------------- Form ---------------- */
export const FormCard: React.FC<{
  title?: string;
  fields: GenAiFormFieldData[];
  submitLabel?: string;
  onSend: (text: string) => void;
}> = ({ title, fields, submitLabel, onSend }) => {
  const [values, setValues] = useState<Record<string, string>>({});
  const seenNames = new Set<string>();
  const list = (Array.isArray(fields) ? fields : []).filter((f) => {
    if (!f || typeof f !== 'object' || typeof f.name !== 'string' || !f.name || typeof f.label !== 'string' || !f.label || seenNames.has(f.name)) return false;
    seenNames.add(f.name);
    return true;
  });
  const sig = JSON.stringify(list);
  useEffect(() => { setValues({}); }, [sig]);
  if (list.length === 0) return null;
  const canSubmit = list.every((f) => !f.required || (values[f.name] || '').trim());
  const inputCls =
    'h-11 w-full rounded-[10px] border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-2.5 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none focus:border-[var(--stroke-primary)]';
  return (
    <Shell title={title || 'Details needed'} testId="form-card">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const parts = list
            .filter((f) => (values[f.name] || '').trim())
            .map((f) => `${f.label}: ${(values[f.name] || '').trim()}`);
          if (parts.length && typeof onSend === 'function') onSend(`${title || 'Form'} — ${parts.join(' · ')}`);
        }}
        className="space-y-2.5"
      >
        {list.map((f) => (
          <label key={f.name} className="block">
            <span className="mb-1 block text-[12px] font-medium [overflow-wrap:anywhere] text-[var(--text-secondary)]">
              {f.label}{f.required ? ' *' : ''}
            </span>
            {f.type === 'select' ? (
              <select
                value={values[f.name] || ''}
                required={f.required}
                onChange={(e) => setValues((p) => ({ ...p, [f.name]: e.target.value }))}
                className={inputCls}
              >
                <option value="">{f.placeholder || 'Choose…'}</option>
                {(Array.isArray(f.options) ? f.options : []).filter((o) => typeof o === 'string').map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
            ) : f.type === 'textarea' ? (
              <textarea
                value={values[f.name] || ''}
                required={f.required}
                placeholder={f.placeholder}
                onChange={(e) => setValues((p) => ({ ...p, [f.name]: e.target.value }))}
                className={`${inputCls} h-auto min-h-16 py-2`}
              />
            ) : (
              <input
                type={f.type === 'email' || f.type === 'number' || f.type === 'date' ? f.type : 'text'}
                value={values[f.name] || ''}
                required={f.required}
                placeholder={f.placeholder}
                onChange={(e) => setValues((p) => ({ ...p, [f.name]: e.target.value }))}
                className={inputCls}
              />
            )}
          </label>
        ))}
        <button
          type="submit"
          disabled={!canSubmit}
          className="min-h-11 w-full cursor-pointer rounded-full bg-[var(--fill-primary)] px-3 text-[13px] font-medium text-[var(--fill-primary-on)] transition-opacity duration-[120ms] disabled:opacity-40"
        >
          {submitLabel || 'Send'}
        </button>
      </form>
    </Shell>
  );
};

/* ---------------- Places / Playlist (shared list) ---------------- */
export const PlacesCard: React.FC<{ title?: string; places: { name: string; detail?: string; url?: string; rating?: string }[] }> = ({
  title,
  places,
}) => {
  const placesList = (Array.isArray(places) ? places : []).filter((pl) => pl && typeof pl === 'object' && typeof pl.name === 'string' && pl.name.trim());
  if (placesList.length === 0) return null;
  return (
  <Shell title={title || 'Places'} testId="places-card">
    <div className="space-y-1.5">
      {placesList.map((pl, i) => {
        const inner = (
          <>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-[var(--text-primary)]">{pl.name}</span>
              {pl.detail && <span className="block truncate text-[12px] text-[var(--text-secondary)]">{pl.detail}</span>}
            </span>
            {pl.rating && <span className="shrink-0 text-[12px] tabular-nums text-[var(--system-orange)]">★ {pl.rating}</span>}
            {validHttpUrl(pl.url) && <MarkGlobeIcon size={14} className="shrink-0 text-[var(--text-tertiary)]" />}
          </>
        );
        const cls = `flex min-w-0 items-center gap-2.5 ${cellCls}`;
        const href = validHttpUrl(pl.url);
        return href ? (
          <a key={i} href={href} target="_blank" rel="noreferrer" className={`${cls} transition-colors duration-[120ms] hover:bg-[var(--hover-wash)]`}>{inner}</a>
        ) : (
          <div key={i} className={cls}>{inner}</div>
        );
      })}
    </div>
  </Shell>
  );
};

export const PlaylistCard: React.FC<{ title?: string; tracks: { title: string; artist?: string; duration?: string; url?: string }[] }> = ({
  title,
  tracks,
}) => {
  const tracksList = (Array.isArray(tracks) ? tracks : []).filter((t) => t && typeof t === 'object' && typeof t.title === 'string' && t.title.trim());
  if (tracksList.length === 0) return null;
  return (
  <Shell title={title || 'Playlist'} subtitle={`${tracksList.length} tracks`} testId="playlist-card">
    <div className="space-y-1.5">
      {tracksList.map((t, i) => {
        const inner = (
          <>
            <span className="w-5 shrink-0 text-center text-[12px] tabular-nums text-[var(--text-tertiary)]">{i + 1}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-[var(--text-primary)]">{t.title}</span>
              {t.artist && <span className="block truncate text-[12px] text-[var(--text-secondary)]">{t.artist}</span>}
            </span>
            {t.duration && <span className="shrink-0 text-[12px] tabular-nums text-[var(--text-tertiary)]">{t.duration}</span>}
          </>
        );
        const cls = `flex min-w-0 items-center gap-2.5 ${cellCls}`;
        const href = validHttpUrl(t.url);
        return href ? (
          <a key={i} href={href} target="_blank" rel="noreferrer" className={`${cls} transition-colors duration-[120ms] hover:bg-[var(--hover-wash)]`}>{inner}</a>
        ) : (
          <div key={i} className={cls}>{inner}</div>
        );
      })}
    </div>
  </Shell>
  );
};

/* ---------------- Video ---------------- */
export const VideoCard: React.FC<{ title?: string; url: string }> = ({ title, url }) => {
  const yt = typeof url === 'string' ? url.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{6,})/) : null;
  const httpUrl = validHttpUrl(url);
  if (!yt && !httpUrl) return null;
  return (
    <Shell title={title || 'Watch'} testId="video-card">
      {yt && httpUrl ? (
        <iframe
          src={`https://www.youtube-nocookie.com/embed/${yt[1]}`}
          title={title || 'Video'}
          className="aspect-video w-full rounded-[14px] border border-[var(--stroke-secondary)]"
          loading="lazy"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowFullScreen
        />
      ) : (
        <a href={httpUrl || undefined} target="_blank" rel="noreferrer" className="flex min-w-0 items-center gap-2.5 text-[13px] text-[var(--text-primary)] hover:underline">
          <MarkGlobeIcon size={16} className="shrink-0" /> <span className="min-w-0 truncate" title={httpUrl || undefined}>{url}</span>
        </a>
      )}
    </Shell>
  );
};

/* ---------------- Diff ---------------- */
export const DiffCard: React.FC<{ title?: string; lines: { type: 'add' | 'del' | 'ctx'; text: string }[] }> = ({ title, lines }) => {
  const linesList = (Array.isArray(lines) ? lines : []).filter((l) => l && typeof l === 'object');
  if (linesList.length === 0) return null;
  return (
  <Shell title={title || 'Changes'} testId="diff-card">
    <div className="mark-scroll min-w-0 max-w-full overflow-x-auto rounded-[12px] border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] py-1.5 font-mono text-[12px] leading-relaxed">
      {linesList.map((l, i) => {
        const kind = l.type === 'add' || l.type === 'del' ? l.type : 'ctx';
        return (
        <div
          key={i}
          className={`w-max min-w-full whitespace-pre px-3 ${kind === 'add' ? 'bg-[var(--fill-tertiary)] text-[var(--text-primary)]' : kind === 'del' ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]'}`}
        >
          <span className={`mr-2 inline-block w-3 text-center ${kind === 'add' ? 'text-[var(--system-green)]' : kind === 'del' ? 'text-[var(--system-red)]' : ''}`}>{kind === 'add' ? '+' : kind === 'del' ? '−' : ' '}</span>
          {typeof l.text === 'string' ? l.text : ''}
        </div>
        );
      })}
    </div>
  </Shell>
  );
};

/* ---------------- Quote ---------------- */
export const QuoteCard: React.FC<{ title?: string; text: string; author?: string; source?: string }> = ({ title, text, author, source }) => {
  if (typeof text !== 'string' || !text.trim()) return null;
  return (
  <div className="mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-5" data-testid="quote-card">
    {title && <div className="mb-2 truncate text-[12px] font-medium text-[var(--text-secondary)]" title={title}>{title}</div>}
    <div className="font-[family-name:var(--font-serif)] text-[19px] leading-snug [overflow-wrap:anywhere] text-[var(--text-primary)]">“{text}”</div>
    {(author || source) && (
      <div className="mt-2.5 flex min-w-0 items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
        <MarkInfoIcon size={12} className="shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{[author, source].filter(Boolean).join(' · ')}</span>
      </div>
    )}
  </div>
  );
};

/* ---------------- Outline ---------------- */
const OutlineNodeRow: React.FC<{ node: OutlineNodeData; depth: number }> = ({ node, depth }) => {
  if (!node || typeof node !== 'object') return null;
  const children = (Array.isArray(node.children) ? node.children : []).filter((c) => c && typeof c === 'object' && (c.title || (Array.isArray(c.children) && c.children.length > 0)));
  if (!node.title && children.length === 0) return null;
  return (
  <li>
    <div className="text-[13px] leading-relaxed [overflow-wrap:anywhere] text-[var(--text-primary)]" style={{ paddingLeft: depth * 14 }}>
      <span className="mr-1.5 text-[var(--text-tertiary)]">{depth > 0 ? '–' : '•'}</span>
      {typeof node.title === 'string' ? node.title : ''}
    </div>
    {children.length > 0 && (
      <ul>
        {children.map((c, i) => <OutlineNodeRow key={i} node={c} depth={depth + 1} />)}
      </ul>
    )}
  </li>
  );
};

export const OutlineCard: React.FC<{ title?: string; nodes: OutlineNodeData[] }> = ({ title, nodes }) => {
  const nodesList = (Array.isArray(nodes) ? nodes : []).filter((n) => n && typeof n === 'object' && (n.title || (Array.isArray(n.children) && n.children.length > 0)));
  if (nodesList.length === 0) return null;
  return (
  <Shell title={title || 'Outline'} testId="outline-card">
    <ul className="space-y-1">
      {nodesList.map((n, i) => <OutlineNodeRow key={i} node={n} depth={0} />)}
    </ul>
  </Shell>
  );
};