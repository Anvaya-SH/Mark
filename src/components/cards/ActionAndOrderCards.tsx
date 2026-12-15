import React, { useEffect, useRef, useState } from 'react';
import type { ActionItemEntry, CallPlanData, ChoicesData, OrderSummaryData } from '@shared/types';
import { orderAmountCents } from '@shared/order';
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
import { toast } from '../ui/overlays';
import { Badge } from '../ui/Button';
import { Button } from '../ui/Button';
import { Input } from '../ui/fields';
import { SlideToConfirm } from '../ui/fields';
import { Checkbox } from '../ui/fields';

export const OrderSummaryCard: React.FC<{
  order: OrderSummaryData;
  onPayOrder: () => Promise<void>;
}> = ({ order, onPayOrder }) => {
  if (!order || typeof order !== 'object' || (!order.merchant && !order.total?.figure)) return null;
  const isPaid = order.status === 'paid';
  const canPay = !isPaid && !order.cancelled && order.status !== 'cancelled' && orderAmountCents(order) !== null;
  const last4 = order.payment?.markCard?.last4;

  return (
    <div
      className="mt-1.5 w-full max-w-[460px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4"
      data-testid="table-order"
    >
      <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--stroke-secondary)]">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14.5px] font-medium text-[var(--text-primary)]" title={order.merchant}>{order.merchant}</div>
          <div className="truncate text-[12px] text-[var(--text-secondary)]" title={[order.site, order.orderNumber].filter(Boolean).join(' · ') || undefined}>
            {order.site} {order.orderNumber ? `· ${order.orderNumber}` : ''}
          </div>
        </div>
        {isPaid && <Badge dotColor="var(--system-green)">Paid</Badge>}
      </div>

      <div className="my-3 space-y-2.5">
        {(Array.isArray(order.items) ? order.items : []).filter((item) => item && typeof item === 'object' && item.name).map((item, idx) => (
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
            <div className="shrink-0 text-[13.5px] font-medium tabular-nums text-[var(--text-primary)]">{item.price}</div>
          </div>
        ))}
      </div>

      <div className="space-y-1 border-t border-[var(--stroke-secondary)] pt-2.5 text-[12.5px]" data-testid="table-ledger">
        {(Array.isArray(order.lines) ? order.lines : []).filter((line) => line && typeof line === 'object').map((line, i) => (
          <div key={i} className="flex justify-between gap-2 text-[var(--text-secondary)]">
            <span className="min-w-0 truncate" title={line.label}>{line.label}</span>
            <span className="shrink-0 tabular-nums">{line.amount}</span>
          </div>
        ))}
        <div className="flex justify-between gap-2 pt-1.5 text-[14px] font-semibold text-[var(--text-primary)]">
          <span className="min-w-0 truncate" title={order.total?.label || 'Total'}>{order.total?.label || 'Total'}</span>
          <span className="shrink-0 tabular-nums">{order.total?.figure || 'Unavailable'}</span>
        </div>
      </div>

      {canPay && (
        <div className="mt-3.5" data-testid="pay-mark-card-btn">
          <SlideToConfirm
            size="md"
            fillClassName="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
            pendingLabel="Authorizing…"
            successLabel="Authorized"
            icon={<HugeiconsIcon icon={CreditCardIcon} />}
            onConfirm={onPayOrder}
            onConfirmError={(err) => toast.error(err instanceof Error ? err.message : 'Payment failed.')}
          >
            {last4 ? `Slide to pay •••• ${last4}` : 'Slide to pay'}
          </SlideToConfirm>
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
  const durationMs = plan?.durationMs || 9500;
  const audioCtxRef = useRef<AudioContext | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      audioCtxRef.current?.close().catch(() => {});
    };
  }, []);
  if (!plan || typeof plan !== 'object') return null;
  const transcript = Array.isArray(plan.transcript) ? plan.transcript : [];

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
      className="mt-1.5 w-full max-w-[480px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4"
      data-testid="call-plan-card"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span
            className={`flex size-9 items-center justify-center rounded-full ${
              plan.phase === 'ringing' || plan.phase === 'connected'
                ? 'bg-[var(--cell-bg)] text-[var(--system-green)] motion-safe:animate-pulse'
                : 'bg-[var(--fill-tertiary)] text-[var(--text-primary)]'
            }`}
          >
            <HugeiconsIcon icon={CallIcon} className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="truncate text-[14px] font-medium text-[var(--text-primary)]" title={plan.callee}>{plan.callee}</div>
            <div className="truncate text-[12px] text-[var(--text-secondary)]" data-testid="call-plan-status">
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
          <Button
            type="button"
            size="sm"
            material="tinted"
            className="min-h-11 bg-[var(--system-red)] text-[var(--fill-primary-on)]"
            icon={<HugeiconsIcon icon={CallEnd01Icon} />}
            onClick={onEndCall}
            data-testid="call-end"
          >
            End
          </Button>
        )}
      </div>

      {transcript.length > 0 && (
        <ol
          data-testid="call-transcript"
          className="mark-scroll mt-3 max-h-[180px] space-y-2 overflow-y-auto rounded-[14px] bg-[var(--cell-bg)] p-3 text-[12.5px]"
        >
          {transcript.map((line) => (
            <li key={line.id} className="flex gap-2">
              <span className="shrink-0 font-semibold text-[var(--text-secondary)]">
                {line.speaker === 'mark' ? 'Mark:' : `${(plan.callee || 'Caller').split(' ')[0]}:`}
              </span>
              <span className="min-w-0 [overflow-wrap:anywhere] text-[var(--text-primary)]">{line.text}</span>
            </li>
          ))}
        </ol>
      )}

      {plan.hasRecording && (
        <div
          data-testid="call-recording-player"
          className="mt-3 flex items-center gap-3 rounded-[14px] bg-[var(--fill-tertiary)] px-3 py-2"
        >
          <Button
            type="button"
            size="sm"
            material="tinted"
            className="!size-11 !px-0 shrink-0 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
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
          <span className="shrink-0 text-[11px] font-mono tabular-nums text-[var(--text-secondary)]">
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
}> = ({ title, items, onToggle }) => {
  const list = (Array.isArray(items) ? items : []).filter((it) => it && typeof it === 'object' && it.id && it.title);
  if (list.length === 0) return null;
  return (
  <div
    className="mt-1.5 w-full max-w-[480px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4"
    data-testid="action-items-card"
  >
    <div className="mb-2.5 truncate text-[13px] font-medium text-[var(--text-secondary)]" title={title || 'Action Items'}>{title || 'Action Items'}</div>
    <div className="space-y-2.5">
      {list.map((it) => (
        <div key={it.id} className="flex min-h-11 items-center rounded-[12px] p-1.5 transition-colors hover:bg-[var(--hover-wash)]">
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
};

export const ChoicesCard: React.FC<{
  data: ChoicesData;
  onSubmit: (answers: Record<number, string[]>, summaryText: string) => void;
}> = ({ data, onSubmit }) => {
  const [selected, setSelected] = useState<Record<number, string[]>>(data?.answers || {});
  const [otherTexts, setOtherTexts] = useState<Record<number, string>>({});
  const sig = JSON.stringify({ q: data?.questions ?? null, a: data?.answers ?? null });
  useEffect(() => {
    setSelected(data?.answers || {});
    setOtherTexts({});
  }, [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  const questions = (Array.isArray(data?.questions) ? data.questions : []).filter(
    (q) => q && typeof q === 'object' && typeof q.question === 'string' && q.question.trim(),
  );
  const isAnswered = data?.state !== 'open';
  if (!data || questions.length === 0) return null;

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
    const out: Record<number, string[]> = { ...selected };
    for (const [qIdx, txt] of Object.entries(otherTexts)) {
      const trimmed = txt.trim();
      if (trimmed) {
        const idx = Number(qIdx);
        out[idx] = [...(out[idx] || []), trimmed];
      }
    }
    const summary = Object.values(out)
      .flat()
      .filter(Boolean)
      .join(', ');
    if (!summary) return;
    void Promise.resolve(onSubmit(out, summary)).catch((err) => toast.error(err instanceof Error ? err.message : 'Could not submit answers.'));
  };

  return (
    <div
      className="mt-1.5 w-full max-w-[480px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4"
      data-testid="choices-card"
    >
      {questions.map((q, qIdx) => (
        <div key={qIdx} className="space-y-2.5 [&:not(:first-child)]:mt-4">
          <div className="text-[13.5px] font-medium text-[var(--text-primary)]">{q.question}</div>
          <div className="space-y-2">
            {(Array.isArray(q.choices) ? q.choices : []).filter((c) => c && typeof c === 'object' && c.label).map((c) => {
              const active = (selected[qIdx] || []).includes(c.label);
              return (
                <div
                  key={c.label}
                  className={`flex min-h-11 items-center rounded-[14px] border p-2.5 transition-colors ${
                    active
                      ? 'border-[var(--color-info)] bg-[var(--fill-tertiary)]'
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
            <Input
              size="md"
              value={otherTexts[qIdx] ?? ''}
              onValueChange={(next) => setOtherTexts((prev) => ({ ...prev, [qIdx]: next }))}
              placeholder={q.other.label}
              aria-label={q.other.label}
            />
          )}
        </div>
      ))}

      {!isAnswered && (
        <div className="mt-3 flex justify-end">
          <Button
            type="button"
            size="md"
            material="tinted"
            className="min-h-11 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
            icon={<HugeiconsIcon icon={Tick01Icon} />}
            onClick={handleConfirm}
          >
            Continue
          </Button>
        </div>
      )}
    </div>
  );
};

export const ConnectConnectorCard: React.FC<{
  connector: { id: string; name: string; reason: string; connected?: boolean };
  onConnect: (id: string) => void;
}> = ({ connector, onConnect }) => {
  if (!connector || typeof connector !== 'object' || !connector.id || !connector.name) return null;
  return (
  <div className="mt-1.5 w-full max-w-[420px] rounded-[20px] border border-[var(--stroke-primary)] surface-panel p-4" data-testid="connect-connector-card">
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--fill-tertiary)]">
          <HugeiconsIcon icon={Plug01Icon} className="size-4 text-[var(--text-primary)]" />
        </span>
        <div className="min-w-0">
          <div className="truncate text-[13.5px] font-medium text-[var(--text-primary)]" title={connector.name}>{connector.name}</div>
          <div className="truncate text-[12px] text-[var(--text-secondary)]" title={connector.reason}>{connector.reason}</div>
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        material={connector.connected ? 'clear' : 'tinted'}
        className={connector.connected ? 'min-h-11' : 'min-h-11 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'}
        onClick={() => onConnect(connector.id)}
      >
        {connector.connected ? 'Connected' : 'Connect'}
      </Button>
    </div>
  </div>
  );
};

export const DeclinedCard: React.FC<{ reason?: string }> = ({ reason }) => {
  if (typeof reason !== 'string' || !reason.trim()) return null;
  return (
  <div
    className="mt-1.5 w-full max-w-[420px] rounded-[18px] border border-[var(--stroke-primary)] surface-panel p-3.5"
    data-testid="declined-card"
  >
    <div className="flex items-center gap-2 text-[13px] text-[var(--text-secondary)]">
      <HugeiconsIcon icon={AlertCircleIcon} className="size-4 shrink-0 text-[var(--system-red)]" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{reason}</span>
    </div>
  </div>
  );
};
