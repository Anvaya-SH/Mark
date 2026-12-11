import React, { useEffect, useRef, useState } from 'react';
import type { ActionItemEntry, CallPlanData, ChoicesData, OrderSummaryData } from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  AlertCircleIcon,
  CallEnd01Icon,
  CallIcon,
  CreditCardIcon,
  PauseIcon,
  PlayIcon,
  Plug01Icon,
  Tick01Icon,
} from '@hugeicons/core-free-icons';
import { GlassBadge } from '../liquid-glass/glass-badge';
import { GlassButton } from '../liquid-glass/glass-button';
import { GlassInput } from '../liquid-glass/glass-input';
import { GlassSlideToConfirm } from '../liquid-glass/glass-slide-to-confirm';
import { Checkbox } from '../liquid-glass/controls/Checkbox';

export const OrderSummaryCard: React.FC<{
  order: OrderSummaryData;
  onPayOrder: () => Promise<void>;
}> = ({ order, onPayOrder }) => {
  const isPaid = order.status === 'paid';
  const last4 = order.payment?.larkCard?.last4 || '4829';

  return (
    <div
      className="mt-1.5 w-full max-w-[460px] rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-4 backdrop-blur-xl"
      data-testid="table-order"
    >
      <div className="flex items-center justify-between pb-3 border-b border-[var(--stroke-secondary)]">
        <div>
          <div className="text-[14.5px] font-medium text-[var(--text-primary)]">{order.merchant}</div>
          <div className="text-[12px] text-[var(--text-secondary)]">
            {order.site} {order.orderNumber ? `· ${order.orderNumber}` : ''}
          </div>
        </div>
        {isPaid && <GlassBadge dotColor="#10b981">Paid</GlassBadge>}
      </div>

      <div className="my-3 space-y-2.5">
        {order.items.map((item, idx) => (
          <div key={idx} className="flex items-center gap-3">
            {item.imageUrl && (
              <img
                src={item.imageUrl}
                alt={item.name}
                className="h-10 w-10 rounded-[10px] object-cover shrink-0 bg-[var(--cell-bg)]"
              />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13.5px] font-medium text-[var(--text-primary)]">
                {item.quantity} × {item.name}
              </div>
              {item.description && (
                <div className="truncate text-[12px] text-[var(--text-secondary)]">{item.description}</div>
              )}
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
        <div className="mt-3.5" data-testid="pay-lark-card-btn">
          <GlassSlideToConfirm
            size="sm"
            fillClassName="bg-[#3291FF] text-white"
            pendingLabel="Authorizing…"
            successLabel="Authorized"
            icon={<HugeiconsIcon icon={CreditCardIcon} />}
            onConfirm={onPayOrder}
          >
            {`Slide to pay •••• ${last4}`}
          </GlassSlideToConfirm>
        </div>
      )}
    </div>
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
    <div
      className="mt-1.5 w-full max-w-[480px] rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-4 backdrop-blur-xl"
      data-testid="call-plan-card"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span
            className={`flex size-9 items-center justify-center rounded-full ${
              plan.phase === 'ringing' || plan.phase === 'connected'
                ? 'bg-emerald-500/20 text-emerald-400 animate-pulse'
                : 'bg-[var(--fill-tertiary)] text-[var(--text-primary)]'
            }`}
          >
            <HugeiconsIcon icon={CallIcon} className="size-4" />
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
          <GlassButton
            type="button"
            size="sm"
            material="tinted"
            className="bg-rose-600 text-white"
            icon={<HugeiconsIcon icon={CallEnd01Icon} />}
            onClick={onEndCall}
            data-testid="call-end"
          >
            End
          </GlassButton>
        )}
      </div>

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

      {plan.hasRecording && (
        <div
          data-testid="call-recording-player"
          className="mt-3 flex items-center gap-3 rounded-[14px] bg-[var(--fill-tertiary)] px-3 py-2"
        >
          <GlassButton
            type="button"
            size="sm"
            material="tinted"
            className="w-8 !px-0 shrink-0 bg-[#3291FF] text-white"
            onClick={togglePlay}
            aria-label={playing ? 'Pause recording' : 'Play recording'}
            icon={<HugeiconsIcon icon={playing ? PauseIcon : PlayIcon} />}
          />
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
    </div>
  );
};

export const ActionItemsCard: React.FC<{
  title?: string;
  items: ActionItemEntry[];
  onToggle: (itemId: string) => void;
}> = ({ title, items, onToggle }) => (
  <div
    className="mt-1.5 w-full max-w-[480px] rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-4 backdrop-blur-xl"
    data-testid="action-items-card"
  >
    <div className="mb-2.5 text-[13px] font-medium text-[var(--text-secondary)]">{title || 'Action Items'}</div>
    <div className="space-y-2.5">
      {items.map((it) => (
        <div key={it.id} className="rounded-[12px] p-1.5 hover:bg-[var(--hover-wash)] transition-colors">
          <Checkbox
            checked={Boolean(it.done)}
            onChange={() => onToggle(it.id)}
            size="md"
            label={it.title}
            description={[it.due, it.source].filter(Boolean).join(' · ') || undefined}
          />
        </div>
      ))}
    </div>
  </div>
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
    <div
      className="mt-1.5 w-full max-w-[480px] rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-4 backdrop-blur-xl"
      data-testid="choices-card"
    >
      {data.questions.map((q, qIdx) => (
        <div key={qIdx} className="space-y-2.5">
          <div className="text-[13.5px] font-medium text-[var(--text-primary)]">{q.question}</div>
          <div className="space-y-2">
            {q.choices.map((c) => {
              const active = (selected[qIdx] || []).includes(c.label);
              return (
                <div
                  key={c.label}
                  className={`rounded-[14px] border p-2.5 transition-colors ${
                    active
                      ? 'border-[#3291FF]/50 bg-[var(--fill-tertiary)]'
                      : 'border-[var(--stroke-secondary)] hover:bg-[var(--hover-wash)]'
                  }`}
                >
                  <Checkbox
                    checked={active}
                    disabled={isAnswered}
                    shape={q.multi_select ? 'rounded' : 'circle'}
                    size="sm"
                    label={c.label}
                    description={c.detail}
                    onChange={() => toggle(qIdx, c.label, q.multi_select)}
                  />
                </div>
              );
            })}
          </div>
          {q.other && !isAnswered && (
            <GlassInput
              size="md"
              value={otherText}
              onValueChange={(next) => setOtherText(next)}
              placeholder={q.other.label}
              aria-label={q.other.label}
            />
          )}
        </div>
      ))}

      {!isAnswered && (
        <div className="mt-3 flex justify-end">
          <GlassButton
            type="button"
            size="md"
            material="tinted"
            className="bg-[#3291FF] text-white"
            icon={<HugeiconsIcon icon={Tick01Icon} />}
            onClick={handleConfirm}
          >
            Continue
          </GlassButton>
        </div>
      )}
    </div>
  );
};

export const ConnectConnectorCard: React.FC<{
  connector: { id: string; name: string; reason: string; connected?: boolean };
  onConnect: (id: string) => void;
}> = ({ connector, onConnect }) => (
  <div className="mt-1.5 w-full max-w-[420px] rounded-[20px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-4 backdrop-blur-xl">
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-2.5">
        <span className="flex size-9 items-center justify-center rounded-xl bg-[var(--fill-tertiary)]">
          <HugeiconsIcon icon={Plug01Icon} className="size-4 text-[var(--text-primary)]" />
        </span>
        <div>
          <div className="text-[13.5px] font-medium text-[var(--text-primary)]">{connector.name}</div>
          <div className="text-[12px] text-[var(--text-secondary)]">{connector.reason}</div>
        </div>
      </div>
      <GlassButton
        type="button"
        size="sm"
        material={connector.connected ? 'clear' : 'tinted'}
        className={connector.connected ? '' : 'bg-[#3291FF] text-white'}
        onClick={() => onConnect(connector.id)}
      >
        {connector.connected ? 'Connected' : 'Connect'}
      </GlassButton>
    </div>
  </div>
);

export const DeclinedCard: React.FC<{ reason?: string }> = ({ reason }) => (
  <div
    className="mt-1.5 w-full max-w-[420px] rounded-[18px] border border-[var(--stroke-primary)] bg-[var(--regular-bg)] p-3.5 backdrop-blur-xl"
    data-testid="declined-card"
  >
    <div className="flex items-center gap-2 text-[13px] text-[var(--text-secondary)]">
      <HugeiconsIcon icon={AlertCircleIcon} className="size-4 text-rose-400 shrink-0" />
      <span>{reason || 'This request could not be completed.'}</span>
    </div>
  </div>
);
