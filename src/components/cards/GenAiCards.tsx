import React, { useEffect, useMemo, useState } from 'react';
import type {
  GenAiFormFieldData,
  ItineraryDayData,
  KanbanColumnData,
  OutlineNodeData,
  QuizQuestionData,
} from '@shared/types';
import { MarkCheckIcon, MarkClockIcon, MarkForwardChevronIcon, MarkGlobeIcon, MarkInfoIcon } from '../MarkIcons';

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
        <span className="truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]">
          {title || 'Details'}
        </span>
        {subtitle && <span className="truncate text-[12px] text-[var(--text-secondary)]">{subtitle}</span>}
      </div>
    )}
    {children}
  </div>
);

const cellCls =
  'rounded-[14px] bg-[var(--cell-bg)] border border-[var(--stroke-secondary)] px-3 py-2.5';

/* ---------------- Quiz ---------------- */
export const QuizCard: React.FC<{ title?: string; questions: QuizQuestionData[] }> = ({ title, questions }) => {
  const qs = Array.isArray(questions) ? questions : [];
  const [picked, setPicked] = useState<Record<number, number>>({});
  const answered = Object.keys(picked).length;
  const score = qs.reduce((acc, q, i) => acc + (picked[i] === q.answer ? 1 : 0), 0);
  return (
    <Shell title={title || 'Quiz'} subtitle={qs.length ? `${score}/${qs.length} correct` : undefined} testId="quiz-card">
      <div className="space-y-3">
        {qs.map((q, qi) => (
          <div key={qi} className={cellCls}>
            <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
              {qi + 1}. {q.question}
            </div>
            <div className="mt-2 space-y-1.5">
              {(q.options || []).map((opt, oi) => {
                const isPicked = picked[qi] === oi;
                const revealed = picked[qi] !== undefined;
                const cls = revealed && oi === q.answer
                  ? 'border-emerald-400/50 bg-emerald-400/10 text-[var(--text-primary)]'
                  : revealed && isPicked
                    ? 'border-rose-400/50 bg-rose-400/10 text-[var(--text-primary)]'
                    : 'border-[var(--stroke-secondary)] text-[var(--text-secondary)] hover:bg-[var(--hover-wash)]';
                return (
                  <button
                    key={oi}
                    type="button"
                    disabled={revealed}
                    aria-pressed={isPicked}
                    onClick={() => setPicked((prev) => ({ ...prev, [qi]: oi }))}
                    className={`flex w-full items-center gap-2 rounded-[10px] border px-2.5 py-1.5 text-left text-[13px] transition-colors disabled:cursor-default ${cls}`}
                  >
                    <span className="w-4 shrink-0 text-[11px] font-medium opacity-70">{String.fromCharCode(65 + oi)}</span>
                    <span className="min-w-0 flex-1">{opt}</span>
                    {revealed && oi === q.answer && <MarkCheckIcon size={13} className="shrink-0 text-emerald-400" />}
                  </button>
                );
              })}
            </div>
            {picked[qi] !== undefined && q.explanation && (
              <div className="mt-2 text-[12px] leading-relaxed text-[var(--text-secondary)]">{q.explanation}</div>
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
}) => (
  <Shell title={title || 'Itinerary'} subtitle={destination} testId="itinerary-card">
    <div className="space-y-3">
      {(Array.isArray(days) ? days : []).map((d, di) => (
        <div key={di} className={cellCls}>
          <div className="flex items-baseline gap-2">
            <span className="text-[13px] font-semibold text-[var(--text-primary)]">{d.day}</span>
            {d.date && <span className="text-[11.5px] text-[var(--text-secondary)]">{d.date}</span>}
            {d.title && <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--text-secondary)]">{d.title}</span>}
          </div>
          <div className="mt-2 space-y-1.5">
            {(d.items || []).map((it, ii) => (
              <div key={ii} className="flex gap-2 text-[12.5px]">
                {it.time && <span className="w-[52px] shrink-0 tabular-nums text-[var(--text-tertiary)]">{it.time}</span>}
                <span className="min-w-0 flex-1 text-[var(--text-primary)]">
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

/* ---------------- Pros & Cons ---------------- */
export const ProsConsCard: React.FC<{ title?: string; pros: string[]; cons: string[]; verdict?: string }> = ({
  title,
  pros,
  cons,
  verdict,
}) => (
  <Shell title={title || 'Pros & Cons'} testId="pros-cons-card">
    <div className="grid grid-cols-2 gap-2">
      <div className="rounded-[14px] border border-emerald-400/30 bg-emerald-400/[0.06] px-3 py-2.5">
        <div className="mb-1.5 text-[11px] font-semibold tracking-wide text-emerald-400">PROS</div>
        <ul className="space-y-1">
          {(Array.isArray(pros) ? pros : []).map((x, i) => (
            <li key={i} className="flex gap-1.5 text-[12.5px] leading-snug text-[var(--text-primary)]">
              <span className="text-emerald-400">+</span><span>{x}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="rounded-[14px] border border-rose-400/30 bg-rose-400/[0.06] px-3 py-2.5">
        <div className="mb-1.5 text-[11px] font-semibold tracking-wide text-rose-400">CONS</div>
        <ul className="space-y-1">
          {(Array.isArray(cons) ? cons : []).map((x, i) => (
            <li key={i} className="flex gap-1.5 text-[12.5px] leading-snug text-[var(--text-primary)]">
              <span className="text-rose-400">−</span><span>{x}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
    {verdict && <div className="mt-2.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]"><span className="font-medium text-[var(--text-primary)]">Verdict: </span>{verdict}</div>}
  </Shell>
);

/* ---------------- FAQ ---------------- */
export const FaqCard: React.FC<{ title?: string; items: { q: string; a: string }[] }> = ({ title, items }) => {
  const [openIdx, setOpenIdx] = useState<number | null>(0);
  const list = Array.isArray(items) ? items : [];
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
                className="flex w-full cursor-pointer items-center gap-2 text-left"
              >
                <span className="min-w-0 flex-1 text-[13px] font-medium text-[var(--text-primary)]">{item.q}</span>
                <MarkForwardChevronIcon size={14} className={`shrink-0 text-[var(--text-tertiary)] transition-transform ${open ? 'rotate-90' : ''}`} />
              </button>
              {open && <div className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">{item.a}</div>}
            </div>
          );
        })}
      </div>
    </Shell>
  );
};

/* ---------------- Kanban ---------------- */
export const KanbanCard: React.FC<{ title?: string; columns: KanbanColumnData[] }> = ({ title, columns }) => (
  <Shell title={title || 'Board'} testId="kanban-card">
    <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {(Array.isArray(columns) ? columns : []).map((col) => (
        <div key={col.id || col.title} className="min-w-[150px] flex-1 rounded-[14px] border border-[var(--stroke-secondary)] bg-[var(--thin-bg)] px-2.5 py-2">
          <div className="mb-2 flex items-center justify-between">
            <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">{col.title}</span>
            <span className="text-[11px] tabular-nums text-[var(--text-tertiary)]">{(col.cards || []).length}</span>
          </div>
          <div className="space-y-1.5">
            {(col.cards || []).map((c, ci) => (
              <div key={ci} className="rounded-[10px] bg-[var(--cell-bg)] border border-[var(--stroke-secondary)] px-2.5 py-2">
                <div className="text-[12.5px] leading-snug text-[var(--text-primary)]">{c.title}</div>
                {c.tag && <div className="mt-1 inline-block rounded-full bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">{c.tag}</div>}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  </Shell>
);

/* ---------------- Steps ---------------- */
export const StepsCard: React.FC<{ title?: string; steps: { title: string; detail?: string; minutes?: number }[] }> = ({
  title,
  steps,
}) => {
  const list = Array.isArray(steps) ? steps : [];
  const [done, setDone] = useState<Record<number, boolean>>({});
  const doneCount = list.filter((_, i) => done[i]).length;
  const pct = list.length ? Math.round((doneCount / list.length) * 100) : 0;
  return (
    <Shell title={title || 'Steps'} subtitle={list.length ? `${doneCount}/${list.length} done` : undefined} testId="steps-card">
      <div className="mb-3 h-[6px] overflow-hidden rounded-full bg-[var(--fill-tertiary)]">
        <div className="h-full rounded-full bg-emerald-400 transition-[width] duration-300" style={{ width: `${pct}%` }} />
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
              className={`flex w-full items-start gap-2.5 rounded-[12px] border px-3 py-2.5 text-left transition-colors ${cellCls}`}
            >
              <span className={`mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold ${isDone ? 'border-emerald-400 bg-emerald-400 text-black' : 'border-[var(--stroke-primary)] text-[var(--text-tertiary)]'}`}>
                {isDone ? '✓' : i + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className={`block text-[13px] font-medium ${isDone ? 'text-[var(--text-secondary)] line-through' : 'text-[var(--text-primary)]'}`}>{s.title}</span>
                {s.detail && <span className="mt-0.5 block text-[12px] text-[var(--text-secondary)]">{s.detail}</span>}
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
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const diff = Number.isFinite(target) ? target - now : 0;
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
export const PollCard: React.FC<{ question: string; options: { label: string; votes?: number }[] }> = ({ question, options }) => {
  const [voted, setVoted] = useState<number | null>(null);
  const opts = Array.isArray(options) ? options : [];
  const total = opts.reduce((a, o) => a + (o.votes || 0), 0) + (voted !== null ? 1 : 0);
  return (
    <Shell title="Poll" subtitle={total ? `${total} votes` : undefined} testId="poll-card">
      <div className="mb-2.5 text-[14px] font-medium text-[var(--text-primary)]">{question}</div>
      <div className="space-y-1.5">
        {opts.map((o, i) => {
          const votes = (o.votes || 0) + (voted === i ? 1 : 0);
          const pct = total ? Math.round((votes / total) * 100) : 0;
          return (
            <button
              key={i}
              type="button"
              disabled={voted !== null}
              aria-pressed={voted === i}
              onClick={() => setVoted(i)}
              className="relative w-full overflow-hidden rounded-[12px] border border-[var(--stroke-secondary)] px-3 py-2 text-left transition-colors hover:bg-[var(--hover-wash)] disabled:cursor-default"
            >
              {voted !== null && (
                <span className="absolute inset-y-0 left-0 bg-[var(--fill-primary)] opacity-15" style={{ width: `${pct}%` }} />
              )}
              <span className="relative flex items-center justify-between gap-2 text-[13px]">
                <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">{o.label}</span>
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
export const RatingCard: React.FC<{ question: string; max?: number }> = ({ question, max }) => {
  const top = typeof max === 'number' && max >= 2 && max <= 10 ? max : 5;
  const [value, setValue] = useState(0);
  const [hover, setHover] = useState(0);
  const shown = hover || value;
  return (
    <Shell title="Your rating" testId="rating-card">
      <div className="mb-2 text-[13.5px] text-[var(--text-primary)]">{question}</div>
      <div className="flex items-center gap-1" onMouseLeave={() => setHover(0)}>
        {Array.from({ length: top }, (_, i) => i + 1).map((n) => (
          <button
            key={n}
            type="button"
            aria-label={`Rate ${n} of ${top}`}
            aria-pressed={value === n}
            onMouseEnter={() => setHover(n)}
            onClick={() => setValue(n)}
            className={`cursor-pointer text-[26px] leading-none transition-transform hover:scale-110 ${n <= shown ? 'text-amber-400' : 'text-[var(--text-tertiary)]'}`}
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
  const list = Array.isArray(fields) ? fields : [];
  const canSubmit = list.every((f) => !f.required || (values[f.name] || '').trim());
  const inputCls =
    'h-10 w-full rounded-[10px] border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-2.5 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none focus:border-[var(--stroke-primary)]';
  return (
    <Shell title={title || 'Details needed'} testId="form-card">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const parts = list
            .filter((f) => (values[f.name] || '').trim())
            .map((f) => `${f.label}: ${(values[f.name] || '').trim()}`);
          if (parts.length) onSend(`${title || 'Form'} — ${parts.join(' · ')}`);
        }}
        className="space-y-2.5"
      >
        {list.map((f) => (
          <label key={f.name} className="block">
            <span className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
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
                {(f.options || []).map((o) => <option key={o} value={o}>{o}</option>)}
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
          className="h-10 w-full cursor-pointer rounded-full bg-[var(--fill-primary)] text-[13px] font-medium text-[var(--fill-primary-on)] transition-opacity disabled:opacity-40"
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
}) => (
  <Shell title={title || 'Places'} testId="places-card">
    <div className="space-y-1.5">
      {(Array.isArray(places) ? places : []).map((pl, i) => {
        const inner = (
          <>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-[var(--text-primary)]">{pl.name}</span>
              {pl.detail && <span className="block truncate text-[12px] text-[var(--text-secondary)]">{pl.detail}</span>}
            </span>
            {pl.rating && <span className="shrink-0 text-[12px] tabular-nums text-amber-400">★ {pl.rating}</span>}
            {pl.url && <MarkGlobeIcon size={14} className="shrink-0 text-[var(--text-tertiary)]" />}
          </>
        );
        const cls = `flex items-center gap-2.5 ${cellCls}`;
        return pl.url ? (
          <a key={i} href={pl.url} target="_blank" rel="noreferrer" className={`${cls} transition-colors hover:bg-[var(--hover-wash)]`}>{inner}</a>
        ) : (
          <div key={i} className={cls}>{inner}</div>
        );
      })}
    </div>
  </Shell>
);

export const PlaylistCard: React.FC<{ title?: string; tracks: { title: string; artist?: string; duration?: string; url?: string }[] }> = ({
  title,
  tracks,
}) => (
  <Shell title={title || 'Playlist'} subtitle={tracks?.length ? `${tracks.length} tracks` : undefined} testId="playlist-card">
    <div className="space-y-1.5">
      {(Array.isArray(tracks) ? tracks : []).map((t, i) => {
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
        const cls = `flex items-center gap-2.5 ${cellCls}`;
        return t.url ? (
          <a key={i} href={t.url} target="_blank" rel="noreferrer" className={`${cls} transition-colors hover:bg-[var(--hover-wash)]`}>{inner}</a>
        ) : (
          <div key={i} className={cls}>{inner}</div>
        );
      })}
    </div>
  </Shell>
);

/* ---------------- Video ---------------- */
export const VideoCard: React.FC<{ title?: string; url: string }> = ({ title, url }) => {
  const yt = url?.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{6,})/);
  return (
    <Shell title={title || 'Watch'} testId="video-card">
      {yt ? (
        <iframe
          src={`https://www.youtube-nocookie.com/embed/${yt[1]}`}
          title={title || 'Video'}
          className="aspect-video w-full rounded-[14px] border border-[var(--stroke-secondary)]"
          loading="lazy"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowFullScreen
        />
      ) : (
        <a href={url} target="_blank" rel="noreferrer" className="flex items-center gap-2.5 text-[13px] text-[var(--text-primary)] hover:underline">
          <MarkGlobeIcon size={16} /> <span className="truncate">{url}</span>
        </a>
      )}
    </Shell>
  );
};

/* ---------------- Diff ---------------- */
export const DiffCard: React.FC<{ title?: string; lines: { type: 'add' | 'del' | 'ctx'; text: string }[] }> = ({ title, lines }) => (
  <Shell title={title || 'Changes'} testId="diff-card">
    <div className="overflow-x-auto rounded-[12px] border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] py-1.5 font-mono text-[12px] leading-relaxed">
      {(Array.isArray(lines) ? lines : []).map((l, i) => (
        <div
          key={i}
          className="whitespace-pre px-3"
          style={{
            background: l.type === 'add' ? 'rgba(52,199,123,0.10)' : l.type === 'del' ? 'rgba(255,69,58,0.10)' : 'transparent',
            color: l.type === 'add' ? 'var(--text-primary)' : l.type === 'del' ? 'var(--text-secondary)' : 'var(--text-tertiary)',
          }}
        >
          <span className="mr-2 inline-block w-3 text-center">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</span>
          {l.text}
        </div>
      ))}
    </div>
  </Shell>
);

/* ---------------- Quote ---------------- */
export const QuoteCard: React.FC<{ text: string; author?: string; source?: string }> = ({ text, author, source }) => (
  <div className="mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-5" data-testid="quote-card">
    <div className="font-[family-name:var(--font-serif)] text-[19px] leading-snug text-[var(--text-primary)]">“{text}”</div>
    {(author || source) && (
      <div className="mt-2.5 flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
        <MarkInfoIcon size={12} />
        <span>{[author, source].filter(Boolean).join(' · ')}</span>
      </div>
    )}
  </div>
);

/* ---------------- Outline ---------------- */
const OutlineNodeRow: React.FC<{ node: OutlineNodeData; depth: number }> = ({ node, depth }) => (
  <li>
    <div className="text-[13px] leading-relaxed text-[var(--text-primary)]" style={{ paddingLeft: depth * 14 }}>
      <span className="mr-1.5 text-[var(--text-tertiary)]">{depth > 0 ? '–' : '•'}</span>
      {node.title}
    </div>
    {Array.isArray(node.children) && node.children.length > 0 && (
      <ul>
        {node.children.map((c, i) => <OutlineNodeRow key={i} node={c} depth={depth + 1} />)}
      </ul>
    )}
  </li>
);

export const OutlineCard: React.FC<{ title?: string; nodes: OutlineNodeData[] }> = ({ title, nodes }) => (
  <Shell title={title || 'Outline'} testId="outline-card">
    <ul className="space-y-1">
      {(Array.isArray(nodes) ? nodes : []).map((n, i) => <OutlineNodeRow key={i} node={n} depth={0} />)}
    </ul>
  </Shell>
);