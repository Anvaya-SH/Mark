import React, { useEffect, useRef, useState } from 'react';
import type { ActionItemEntry, CallPlanData, ChoicesData, OrderSummaryData } from '@shared/types';
import {
  Check,
  CreditCard,
  Pause,
  Phone,
  PhoneOff,
  Play,
  Plug,
  Square,
  CheckSquare,
  AlertCircle,
} from 'lucide-react';
import { Squircle } from '../Squircle';

export const OrderSummaryCard: React.FC<{
  order: OrderSummaryData;
  onPayOrder: () => Promise<void>;
}> = ({ order, onPayOrder }) => {
  const [paying, setPaying] = useState(false);
  const isPaid = order.status === 'paid';

  const handlePay = async () => {
    setPaying(true);
    try {
      await onPayOrder();
    } finally {
      setPaying(false);
    }
  };

  return (
    <Squircle radius={22} className="glass-solid modeT mt-1.5 w-full max-w-[460px] p-4" data-testid="table-order">
      <div className="flex items-center justify-between pb-3 border-b border-[var(--stroke-secondary)]">
        <div>
          <div className="text-[14.5px] font-medium text-[var(--text-primary)]">{order.merchant}</div>
          <div className="text-[12px] text-[var(--text-secondary)]">
            {order.site} {order.orderNumber ? `· ${order.orderNumber}` : ''}
          </div>
        </div>
        {isPaid && (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11.5px] font-medium text-emerald-400">
            <Check className="h-3 w-3" /> Paid
          </span>
        )}
      </div>

      <div className="my-3 space-y-2.5">
        {order.items.map((item, idx) => (
          <div key={idx} className="flex items-center gap-3">
            {item.imageUrl && (
              <img src={item.imageUrl} alt={item.name} className="h-10 w-10 rounded-[10px] object-cover shrink-0 bg-[var(--cell-bg)]" />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13.5px] font-medium text-[var(--text-primary)]">
                {item.quantity} × {item.name}
              </div>
              {item.description && <div className="truncate text-[12px] text-[var(--text-secondary)]">{item.description}</div>}
            </div>
            <div className="text-[13.5px] font-medium tabular-nums text-[var(--text-primary)]">{item.price}</div>
          </div>
        ))}
      </div>

      <div className="space-y-1 border-t border-[var(--stroke-secondary)] pt-2.5 text-[12.5px]" data-testid="table-ledger">
        {order.lines.map((line, i) => (
          <div key={i} className="flex justify-between text-[var(--text-secondary)]">
            <span>{line.label}</span>
            <span className="tabular-nums">{line.amount}</span>
          </div>
        ))}
        <div className="flex justify-between pt-1.5 text-[14px] font-semibold text-[var(--text-primary)]">
          <span>{order.total.label}</span>
          <span className="tabular-nums">{order.total.figure}</span>
        </div>
      </div>

      {!isPaid && !order.cancelled && (
        <button
          type="button"
          onClick={handlePay}
          disabled={paying}
          data-testid="pay-lark-card-btn"
          className="mt-3.5 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--fill-primary)] py-2.5 text-[13px] font-medium text-[var(--fill-primary-on)] hover:opacity-90 cursor-pointer disabled:opacity-50"
        >
          <CreditCard className="h-4 w-4" />
          <span>
            {paying
              ? 'Authorizing Lark Card…'
              : `Pay with Lark Card •••• ${order.payment?.larkCard?.last4 || '4829'}`}
          </span>
        </button>
      )}
    </Squircle>
  );
};

export const CallPlanCard: React.FC<{
  plan: CallPlanData;
  onEndCall: () => Promise<void>;
}> = ({ plan, onEndCall }) => {
  const [playing, setPlaying] = useState(false);
  const [posMs, setPosMs] = useState(0);
  const durationMs = plan.durationMs || 9500;
  const audioCtxRef = useRef<AudioContext | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      audioCtxRef.current?.close().catch(() => {});
    };
  }, []);

  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      if (timerRef.current) clearInterval(timerRef.current);
      return;
    }
    setPlaying(true);
    try {
      const ctx = audioCtxRef.current || new AudioContext();
      audioCtxRef.current = ctx;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(380, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(520, ctx.currentTime + 0.18);
      gain.gain.setValueAtTime(0.03, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.25);
    } catch {
      // ignore if audio context restricted
    }
    const startPos = posMs >= durationMs ? 0 : posMs;
    setPosMs(startPos);
    const t0 = Date.now() - startPos;
    timerRef.current = window.setInterval(() => {
      const elapsed = Date.now() - t0;
      if (elapsed >= durationMs) {
        setPosMs(durationMs);
        setPlaying(false);
        if (timerRef.current) clearInterval(timerRef.current);
      } else {
        setPosMs(elapsed);
      }
    }, 80);
  };

  const bars = [14, 24, 18, 32, 22, 36, 28, 16, 30, 20, 34, 26, 14, 28, 20, 30, 18, 24, 12, 22];
  const progressRatio = durationMs > 0 ? posMs / durationMs : 0;

  return (
    <Squircle radius={22} className="glass-solid modeT mt-1.5 w-full max-w-[480px] p-4" data-testid="call-plan-card">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <span
            className={`flex h-9 w-9 items-center justify-center rounded-full ${
              plan.phase === 'ringing' || plan.phase === 'connected'
                ? 'bg-emerald-500/20 text-emerald-400 animate-pulse'
                : 'bg-[var(--fill-tertiary)] text-[var(--text-primary)]'
            }`}
          >
            <Phone className="h-4 w-4" />
          </span>
          <div>
            <div className="text-[14px] font-medium text-[var(--text-primary)]">{plan.callee}</div>
            <div className="text-[12px] text-[var(--text-secondary)]" data-testid="call-plan-status">
              {plan.phoneNumber} ·{' '}
              {plan.phase === 'ringing'
                ? 'Ringing…'
                : plan.phase === 'connected'
                  ? 'Live call in progress'
                  : plan.phase === 'completed'
                    ? 'Call completed'
                    : 'Call ended'}
            </div>
          </div>
        </div>

        {(plan.phase === 'ringing' || plan.phase === 'connected') && (
          <button
            type="button"
            onClick={onEndCall}
            data-testid="call-end"
            className="inline-flex items-center gap-1 rounded-full bg-rose-500 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-rose-600 cursor-pointer"
          >
            <PhoneOff className="h-3.5 w-3.5" />
            <span>End</span>
          </button>
        )}
      </div>

      {/* Transcript */}
      {plan.transcript.length > 0 && (
        <ol
          data-testid="call-transcript"
          className="lark-scroll mt-3 max-h-[180px] space-y-2 overflow-y-auto rounded-[14px] bg-[var(--cell-bg)] p-3 text-[12.5px]"
        >
          {plan.transcript.map((line) => (
            <li key={line.id} className="flex gap-2">
              <span className="shrink-0 font-semibold text-[var(--text-secondary)]">
                {line.speaker === 'lark' ? 'Lark:' : `${plan.callee.split(' ')[0]}:`}
              </span>
              <span className="text-[var(--text-primary)]">{line.text}</span>
            </li>
          ))}
        </ol>
      )}

      {/* Recording player */}
      {plan.hasRecording && (
        <div
          data-testid="call-recording-player"
          className="mt-3 flex items-center gap-3 rounded-[14px] bg-[var(--fill-tertiary)] px-3 py-2.5"
        >
          <button
            type="button"
            onClick={togglePlay}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] cursor-pointer"
          >
            {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5 ml-0.5" />}
          </button>
          <div className="flex flex-1 items-center gap-[3px] h-7">
            {bars.map((h, idx) => {
              const active = idx / bars.length <= progressRatio;
              return (
                <div
                  key={idx}
                  style={{ height: `${h}%` }}
                  className={`flex-1 rounded-full transition-colors ${
                    active ? 'bg-[var(--fill-primary)]' : 'bg-[var(--text-20)]'
                  }`}
                />
              );
            })}
          </div>
          <span className="text-[11px] font-mono tabular-nums text-[var(--text-secondary)]">
            0:{String(Math.round(posMs / 1000)).padStart(2, '0')} / 0:{String(Math.round(durationMs / 1000)).padStart(2, '0')}
          </span>
        </div>
      )}

      {plan.summary && (
        <div className="mt-2.5 text-[12.5px] text-[var(--text-secondary)]">{plan.summary}</div>
      )}
    </Squircle>
  );
};

export const ActionItemsCard: React.FC<{
  title?: string;
  items: ActionItemEntry[];
  onToggle: (itemId: string) => void;
}> = ({ title, items, onToggle }) => (
  <Squircle radius={22} className="glass-solid modeT mt-1.5 w-full max-w-[480px] p-4" data-testid="action-items-card">
    <div className="mb-2.5 text-[13px] font-medium text-[var(--text-secondary)]">{title || 'Action Items'}</div>
    <div className="space-y-1.5">
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          onClick={() => onToggle(it.id)}
          className="flex w-full items-start gap-2.5 rounded-[12px] p-2 text-left hover:bg-[var(--hover-wash)] transition-colors cursor-pointer"
        >
          {it.done ? (
            <CheckSquare className="h-4 w-4 shrink-0 mt-0.5 text-emerald-400" />
          ) : (
            <Square className="h-4 w-4 shrink-0 mt-0.5 text-[var(--text-secondary)]" />
          )}
          <div className="min-w-0 flex-1">
            <div className={`text-[13.5px] ${it.done ? 'line-through text-[var(--text-secondary)]' : 'text-[var(--text-primary)]'}`}>
              {it.title}
            </div>
            {(it.due || it.source) && (
              <div className="mt-0.5 text-[11.5px] text-[var(--text-tertiary)]">
                {[it.due, it.source].filter(Boolean).join(' · ')}
              </div>
            )}
          </div>
        </button>
      ))}
    </div>
  </Squircle>
);

export const ChoicesCard: React.FC<{
  data: ChoicesData;
  onSubmit: (answers: Record<number, string[]>, summaryText: string) => void;
}> = ({ data, onSubmit }) => {
  const [selected, setSelected] = useState<Record<number, string[]>>(data.answers || {});
  const [otherText, setOtherText] = useState('');
  const isAnswered = data.state !== 'open';

  const toggle = (qIdx: number, label: string, multi?: boolean) => {
    if (isAnswered) return;
    setSelected((prev) => {
      const cur = prev[qIdx] || [];
      if (multi) {
        return { ...prev, [qIdx]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] };
      }
      return { ...prev, [qIdx]: [label] };
    });
  };

  const handleConfirm = () => {
    const out = { ...selected };
    if (otherText.trim()) {
      out[0] = [...(out[0] || []), otherText.trim()];
    }
    const summary = Object.values(out)
      .flat()
      .filter(Boolean)
      .join(', ');
    if (!summary) return;
    onSubmit(out, summary);
  };

  return (
    <Squircle radius={22} className="glass-solid modeT mt-1.5 w-full max-w-[480px] p-4" data-testid="choices-card">
      {data.questions.map((q, qIdx) => (
        <div key={qIdx} className="space-y-2">
          <div className="text-[13.5px] font-medium text-[var(--text-primary)]">{q.question}</div>
          <div className="space-y-1.5">
            {q.choices.map((c) => {
              const active = (selected[qIdx] || []).includes(c.label);
              return (
                <button
                  key={c.label}
                  type="button"
                  disabled={isAnswered}
                  onClick={() => toggle(qIdx, c.label, q.multi_select)}
                  className={`flex w-full items-start justify-between gap-2 rounded-[14px] border p-2.5 text-left transition-colors ${
                    active
                      ? 'border-[var(--text-primary)] bg-[var(--fill-tertiary)]'
                      : 'border-[var(--stroke-secondary)] hover:bg-[var(--hover-wash)]'
                  } ${isAnswered ? 'cursor-default opacity-80' : 'cursor-pointer'}`}
                >
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">{c.label}</div>
                    {c.detail && <div className="text-[12px] text-[var(--text-secondary)]">{c.detail}</div>}
                  </div>
                  <div
                    className={`mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full border ${
                      active ? 'border-transparent bg-[var(--fill-primary)] text-[var(--fill-primary-on)]' : 'border-[var(--stroke-primary)]'
                    }`}
                  >
                    {active && <Check className="h-3 w-3" />}
                  </div>
                </button>
              );
            })}
          </div>
          {q.other && !isAnswered && (
            <input
              type="text"
              value={otherText}
              onChange={(e) => setOtherText(e.target.value)}
              placeholder={q.other.label}
              className="w-full rounded-[12px] border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-2 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
            />
          )}
        </div>
      ))}

      {!isAnswered && (
        <div className="mt-3 flex justify-end">
          <button
            type="button"
            onClick={handleConfirm}
            className="rounded-full bg-[var(--fill-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--fill-primary-on)] hover:opacity-90 cursor-pointer"
          >
            Continue
          </button>
        </div>
      )}
    </Squircle>
  );
};

export const ConnectConnectorCard: React.FC<{
  connector: { id: string; name: string; reason: string; connected?: boolean };
  onConnect: (id: string) => void;
}> = ({ connector, onConnect }) => (
  <Squircle radius={20} className="glass-solid modeT mt-1.5 w-full max-w-[420px] p-4">
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-2.5">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--fill-tertiary)]">
          <Plug className="h-4 w-4 text-[var(--text-primary)]" />
        </span>
        <div>
          <div className="text-[13.5px] font-medium text-[var(--text-primary)]">{connector.name}</div>
          <div className="text-[12px] text-[var(--text-secondary)]">{connector.reason}</div>
        </div>
      </div>
      <button
        type="button"
        onClick={() => onConnect(connector.id)}
        className="rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
      >
        {connector.connected ? 'Connected' : 'Connect'}
      </button>
    </div>
  </Squircle>
);

export const DeclinedCard: React.FC<{ reason?: string }> = ({ reason }) => (
  <Squircle radius={18} className="glass-regular modeT mt-1.5 w-full max-w-[420px] p-3.5" data-testid="declined-card">
    <div className="flex items-center gap-2 text-[13px] text-[var(--text-secondary)]">
      <AlertCircle className="h-4 w-4 text-rose-400 shrink-0" />
      <span>{reason || 'This request could not be completed.'}</span>
    </div>
  </Squircle>
);
