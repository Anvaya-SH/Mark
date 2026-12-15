import React from 'react';
import { PassThrough } from 'node:stream';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ChatView } from '../src/components/ChatView';
import { DUR } from '../src/lib/motion';
import type { ChatMessage, LiveRunState } from '../shared/types';

// Round 2 (messages): narration ghost pill timing/promptness, card +
// bubble entrance gating on genuinely new arrivals only, Read receipt
// reduced-motion kill, hover/overflow guards at phone widths, scroll
// follow, MessageRow memo effectiveness, honest empty/error states.
// Framer-motion entrances render their animate state in SSR, so gating
// is asserted at source level (same pattern as chatViewPolish.test.tsx);
// anything SSR can prove is asserted on markup.

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const chatSrc = () => read('src/components/ChatView.tsx');
const messageRowSrc = () => {
  const src = chatSrc();
  return src.slice(src.indexOf('const MessageRow'), src.indexOf('export const ChatView'));
};

const idleRun: LiveRunState = { active: false, narrative: '', steps: [] };

function msg(partial: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'content'>): ChatMessage {
  return {
    conversationId: 'conv-1',
    createdAt: '2026-12-14T09:30:00.000Z',
    ...partial,
  } as ChatMessage;
}

function chatViewElement(
  messages: ChatMessage[],
  opts?: {
    liveRun?: LiveRunState;
    historyLength?: number | null;
    taskRunError?: string | null;
    onRetryTaskRuns?: () => void;
  },
) {
  const noop = () => {};
  return (
    <ChatView
      conversationId="conv-1"
      messages={messages}
      historyLength={opts?.historyLength === undefined ? messages.length : opts.historyLength}
      liveRun={opts?.liveRun ?? idleRun}
      homeOpen={false}
      taskRunError={opts?.taskRunError ?? null}
      onRetryTaskRuns={opts?.onRetryTaskRuns}
      onSendMessage={async () => true}
      onSubmitChoices={noop}
      onToggleActionItem={noop}
      onPayOrder={async () => {}}
      onEndCall={async () => {}}
      onOpenSite={noop}
      onOpenConnectors={noop}
      onOpenCreatePanel={noop}
      onOpenNewProject={noop}
      onOpenScheduledTask={noop}
      onConnectConnector={noop}
    />
  );
}

function render(messages: ChatMessage[], opts?: Parameters<typeof chatViewElement>[1]) {
  return renderToStaticMarkup(chatViewElement(messages, opts));
}

// Markdown renders from a lazy chunk: pipeable SSR awaits Suspense so the
// markup reflects the parsed markdown, not the plain-text fallback.
async function renderAsync(messages: ChatMessage[], opts?: Parameters<typeof chatViewElement>[1]): Promise<string> {
  return new Promise((resolve, reject) => {
    let html = '';
    const sink = new PassThrough();
    sink.on('data', (chunk) => { html += chunk; });
    sink.on('end', () => resolve(html));
    const { pipe } = renderToPipeableStream(chatViewElement(messages, opts), {
      onError: reject,
    });
    pipe(sink);
  });
}

describe('ChatView round 2 — entrance gating only on new arrivals', () => {
  it('seeds the seen-set synchronously on first render so a mount batch never replays, even before historyLength lands', () => {
    const src = chatSrc();
    expect(src).toContain('const primedRef = useRef(false);');
    expect(src).toContain('for (const m of messages) seenIdsRef.current.add(m.id);');
    // The synchronous prime must run before the rows are built and before
    // the post-commit effect fill (which alone misses the first paint).
    const primeIdx = src.indexOf('primedRef.current = true;');
    const rowsIdx = src.indexOf('const messageRows = useMemo');
    const effectIdx = src.indexOf('for (const m of messages) seenIdsRef.current.add(m.id);', primeIdx + 1);
    expect(primeIdx).toBeGreaterThan(-1);
    expect(rowsIdx).toBeGreaterThan(primeIdx);
    expect(effectIdx).toBeGreaterThan(primeIdx);
    // Arrival detection itself is unchanged: reduced-motion AND beyond
    // history AND not previously seen.
    expect(src).toContain(
      'isNewArrival={!reduceMotion && idx >= (historyLength ?? 0) && !seenIdsRef.current.has(msg.id)}',
    );
  });

  it('renders a mount batch with historyLength still null at full opacity (no 0-opacity replay in markup)', () => {
    const html = render([msg({ id: 'a1', role: 'assistant', content: 'from history' })], { historyLength: null });
    const rowStart = html.indexOf('data-message-id="a1"');
    const rowTag = html.slice(rowStart, html.indexOf('>', rowStart));
    expect(rowTag).toContain('style="opacity:1"');
    expect(rowTag).not.toContain('opacity:0');
    expect(html).toContain('>from history<');
  });

  it('hides pure NO_MSG sentinel assistant rows (incl. backtick-wrapped) but keeps neighbours', () => {
    const html = render([
      msg({ id: 'u1', role: 'user', content: 'before' }),
      msg({ id: 's1', role: 'assistant', content: '`<NO_MSG>`' }),
      msg({ id: 's2', role: 'assistant', content: '^)!`<NO_MSG>`' }),
      msg({ id: 'a1', role: 'assistant', content: 'visible reply' }),
      msg({ id: 'u2', role: 'user', content: 'is <NO_MSG> a token you use?' }),
    ]);
    expect(html).not.toContain('data-message-id="s1"');
    expect(html).not.toContain('data-message-id="s2"');
    expect(html).toContain('data-message-id="a1"');
    expect(html).toContain('visible reply');
    // A user message merely discussing the token is content, never hidden.
    expect(html).toContain('data-message-id="u2"');
  });

  it('keeps every nested entrance (row, docked caption, card, computer preview) on the same gate', () => {
    const row = messageRowSrc();
    expect(row).toContain('initial={!isNewArrival ? false : { opacity: 0 }}');
    expect(row).toContain('initial={hasDockedOverlay && isNewArrival ? { opacity: 0 } : false}');
    expect(row).toContain('initial={isNewArrival ? { opacity: 0 } : false}');
    expect(row).toContain(
      "initial={isNewArrival ? { opacity: 0, y: 10, scale: 0.99, filter: 'blur(4px)' } : false}",
    );
  });
});

describe('ChatView round 2 — narration ghost pill, prompt steps', () => {
  it('renders the current step label immediately as a transparent hairline pill', () => {
    const html = render([msg({ id: 'u1', role: 'user', content: 'go' })], {
      liveRun: { active: true, narrative: 'Opening the browser', steps: [] },
    });
    expect(html).toContain('data-testid="live-run-pill"');
    expect(html).toContain('Opening the browser');
    expect(html).not.toContain('Working…');
    const pillStart = html.indexOf('data-testid="live-run-pill"');
    const pill = html.slice(pillStart, html.indexOf('</button>', pillStart));
    expect(pill).toContain('bg-transparent');
    expect(pill).toContain('border-[var(--stroke-primary)]');
    expect(pill).toContain('min-h-11');
    expect(pill).toContain('max-w-full');
    expect(pill).not.toContain('bubble-agent-bg');
  });

  it('keeps the 467ms label swap, killed under reduced motion, with no timer delaying steps', () => {
    expect(DUR.narration).toBe(0.467);
    const src = chatSrc();
    expect(src).toContain('duration: reduceMotion ? 0 : DUR.narration');
    expect(src).toContain('exit={{ opacity: 0, transition: { duration: reduceMotion ? 0 : DUR.press } }}');
    expect(src).toContain('mode="wait"');
    // Promptness: activity is derived straight from the liveRun prop —
    // no timeout/debounce between a streamed step and its label.
    const derived = src.slice(src.indexOf('const activity ='), src.indexOf('const taskStep'));
    expect(derived).not.toContain('setTimeout');
    expect(derived).not.toContain('setInterval');
    expect(src).toContain('const activity = liveRun.active ? liveRun :');
  });

  it('disables the pill button honestly when there are no steps to inspect', () => {
    const html = render([msg({ id: 'u1', role: 'user', content: 'go' })], {
      liveRun: { active: true, narrative: 'Thinking it through', steps: [] },
    });
    const pillStart = html.indexOf('data-testid="live-run-pill"');
    const pill = html.slice(pillStart, html.indexOf('</button>', pillStart));
    expect(pill).toContain('disabled=""');
  });

  it('keeps the work-tile glyph animation off under reduced motion and the low perf tier', () => {
    const tokens = read('src/styles/tokens.css');
    expect(tokens).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(tokens).toContain("html:not([data-perf='low']) .mark-work-tiles");
  });
});

describe('ChatView round 2 — Read receipt reduced-motion kill', () => {
  it('swaps on the 200ms clock normally and instantly (no blur) under reduced motion', () => {
    expect(DUR.receipt).toBe(0.2);
    const row = messageRowSrc();
    expect(row).toContain('duration: reduceMotion ? 0 : DUR.receipt');
    expect(row).toContain(
      "filter: waitingForReply && !reduceMotion ? 'blur(4px)' : 'blur(0px)'",
    );
    expect(row).toContain('opacity: waitingForReply ? 0 : 1');
  });

  it('keeps the receipt mounted (space reserved) while waiting, and shows it only on the last user message', () => {
    const waiting = render(
      [msg({ id: 'u1', role: 'user', content: 'ping', readAt: '2026-12-14T09:31:00.000Z' })],
      { liveRun: { active: true, narrative: 'Working…', steps: [] } },
    );
    expect(waiting).toContain('data-testid="read-receipt"');
    expect(waiting).toContain('>Read</span>');

    const notLast = render([
      msg({ id: 'u1', role: 'user', content: 'ping', readAt: '2026-12-14T09:31:00.000Z' }),
      msg({ id: 'u2', role: 'user', content: 'again' }),
    ]);
    expect(notLast).not.toContain('data-testid="read-receipt"');

    const noReadAt = render([msg({ id: 'u1', role: 'user', content: 'ping' })]);
    expect(noReadAt).not.toContain('data-testid="read-receipt"');
  });
});

describe('ChatView round 2 — overflow and reflow guards at phone widths', () => {
  it('wraps pre/table in scrollers and lazy-loads markdown images capped at the bubble width', async () => {
    const fence = String.fromCharCode(96, 96, 96);
    const content = [
      '| A | B | C | D |',
      '| --- | --- | --- | --- |',
      '| one | two | three | four |',
      '',
      fence + 'ts',
      'const ' + 'x'.repeat(120) + ' = compute();',
      fence,
      '',
      '![chart](https://example.com/chart.png)',
    ].join('\n');
    const html = await renderAsync([msg({ id: 'a1', role: 'assistant', content })]);
    expect(html).toContain('<table');
    expect(html).toContain('max-w-full overflow-x-auto');
    expect(html).toContain('<pre');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('decoding="async"');
    expect(html).toContain('class="h-auto max-w-full"');
    // Both markdown renderers (bubble + presentation intro) carry the guard.
    const lazyCount = chatSrc().split('loading="lazy" decoding="async"').length - 1;
    expect(lazyCount).toBe(2);
  });

  it('caps the triggered chip at the row width and wraps unbreakable chip text instead of overflowing', () => {
    const html = render([
      msg({
        id: 'a1',
        role: 'assistant',
        content: '',
        presentation: {
          kind: 'summary',
          triggeredChip: { text: 'x'.repeat(120) },
        } as ChatMessage['presentation'],
      }),
    ]);
    const chipStart = html.indexOf('data-testid="triggered-chip"');
    expect(chipStart).toBeGreaterThan(-1);
    const chipTag = html.slice(chipStart, html.indexOf('>', chipStart));
    expect(chipTag).toContain('max-w-full');
    expect(chipTag).toContain('[overflow-wrap:anywhere]');
  });

  it('keeps the rotating placeholder absolutely stacked (no layout shift while it cycles)', () => {
    const src = chatSrc();
    expect(src).toContain('pointer-events-none absolute inset-0 overflow-hidden');
    expect(src).toContain('className="absolute inset-0 flex items-center pl-2');
  });
});

describe('ChatView round 2 — scroll follow and streaming memo', () => {
  it('follows only from the bottom, offers scroll-to-latest only when unfollowed, and re-follows on send', () => {
    const src = chatSrc();
    expect(src).toContain('useTranscriptScroll(historyLength, reduceMotion)');
    expect(src).toContain("overflowAnchor: atBottom ? 'none' : undefined");
    const gateIdx = src.indexOf('{!atBottom && (');
    const btnIdx = src.indexOf('data-testid="scroll-to-bottom"');
    expect(gateIdx).toBeGreaterThan(-1);
    expect(btnIdx).toBeGreaterThan(gateIdx);
    // Every send path re-engages following explicitly (user intent), while
    // streamed updates never call it — the hook alone decides then.
    expect(src.split('followLatest();').length - 1).toBeGreaterThanOrEqual(3);
    // Initial state is at-bottom, so no button is offered on first paint.
    const html = render([msg({ id: 'a1', role: 'assistant', content: 'latest' })]);
    expect(html).not.toContain('data-testid="scroll-to-bottom"');
  });

  it('memoizes MessageRow with stable actions/setters so a streamed token re-renders only its own row', () => {
    const src = chatSrc();
    expect(src).toContain('const MessageRow = React.memo(function MessageRow(');
    expect(src).toContain('const actions = useMemo<MessageActions>');
    expect(src).toContain('onSendMessage: (...args) => latest.current.onSendMessage(...args)');
    const rows = src.slice(src.indexOf('const messageRows = useMemo'), src.indexOf('}, [messages, messageMap, historyLength'));
    expect(rows).toContain('key={msg.id}');
    expect(rows).toContain('actions={actions}');
    expect(rows).toContain('setReplyTo={setReplyTo}');
    expect(rows).toContain('setCopiedId={setCopiedId}');
    // No per-row inline closures at the call site that would defeat memo.
    expect(rows).not.toContain('onClick={() =>');
    expect(rows).not.toContain('=> onSendMessage');
  });
});

describe('ChatView round 2 — honest empty/loading/error states', () => {
  it('shows no fake working/read/done state for an empty transcript, only the composer', () => {
    const html = render([]);
    expect(html).toContain('data-testid="chat-input"');
    expect(html).not.toContain('data-testid="live-run-pill"');
    expect(html).not.toContain('data-testid="read-receipt"');
    expect(html).not.toContain('Working…');
    expect(html).not.toContain('data-testid="task-run-status"');
  });

  it('surfaces a task-run fetch failure as an alert with Retry, never as success', () => {
    const html = render([], { taskRunError: 'Could not load task runs.', onRetryTaskRuns: () => {} });
    expect(html).toContain('data-testid="task-run-error"');
    expect(html).toContain('Could not load task runs.');
    expect(html).toContain('data-testid="task-run-retry"');
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('data-testid="task-run-status"');
  });

  it('glows the composer only while the agent is actually running', () => {
    const src = chatSrc();
    expect(src).toContain("boxShadow: liveRun.active ? 'var(--handoff-inner-glow)' : undefined");
  });
});