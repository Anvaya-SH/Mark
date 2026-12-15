
import React from 'react';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ChatView } from '../src/components/ChatView';
import { DUR, bubbleTransition } from '../src/lib/motion';
import type { ChatMessage, LiveRunState } from '../shared/types';

// Item 5 (docs/premium-polish-goal.md): opacity-only bubble entrances
// (agent 500ms / user 400ms), split-tile working indicator, Read receipt
// 200ms blur swap, ghost narration pill with 467ms swap, long-text /
// code / table overflow at phone widths, no hover/working layout shift,
// reduced-motion gating. Timings live in framer-motion transitions (not
// static markup), so those are asserted at source level like
// tests/premiumMotion.test.ts; geometry/classes are asserted on markup.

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

function renderElement(messages: ChatMessage[], opts?: { liveRun?: LiveRunState; highlightMessageId?: string | null }) {
  const noop = () => {};
  return (
    <ChatView
      conversationId="conv-1"
      messages={messages}
      historyLength={messages.length}
      liveRun={opts?.liveRun ?? idleRun}
      homeOpen={false}
      highlightMessageId={opts?.highlightMessageId ?? null}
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

function render(messages: ChatMessage[], opts?: { liveRun?: LiveRunState; highlightMessageId?: string | null }) {
  return renderToStaticMarkup(renderElement(messages, opts));
}

// Markdown renders from a lazy chunk: pipeable SSR awaits Suspense so the
// markup reflects parsed markdown, not the plain-text fallback (same
// pattern as tests/chatViewPolish2.test.tsx). Synchronous rendering races
// the lazy import and flakes under load.
async function renderAsync(messages: ChatMessage[], opts?: { liveRun?: LiveRunState; highlightMessageId?: string | null }) {
  return new Promise<string>((resolve, reject) => {
    let html = '';
    const sink = new PassThrough();
    sink.on('data', (chunk) => { html += chunk; });
    sink.on('end', () => resolve(html));
    const stream = renderToPipeableStream(renderElement(messages, opts), { onError: reject });
    stream.pipe(sink);
  });
}

describe('ChatView messages — measured bubble geometry (item 5)', () => {
  it('renders agent/user bubbles at Mark geometry with theme bubble fills in both roles', () => {
    const html = render([
      msg({ id: 'a1', role: 'assistant', content: 'Here is the reply.' }),
      msg({ id: 'u1', role: 'user', content: 'Thanks, and a follow-up?' }),
    ]);
    expect(html).toContain('data-testid="message-bubble"');
    expect(html).toContain('rounded-[24px]');
    expect(html).toContain('px-4');
    expect(html).toContain('py-[14.5px]');
    expect(html).toContain('min-h-[48px]');
    expect(html).toContain('max-w-[424px]');
    expect(html).toContain('text-[15px]');
    expect(html).toContain('leading-[19px]');
    expect(html).toContain('[overflow-wrap:anywhere]');
    expect(html).toContain('background-color:var(--bubble-agent-bg)');
    expect(html).toContain('background-color:var(--bubble-user-bg)');
    // 512px chat column centred in the transcript scroller.
    expect(html).toContain('data-testid="message-list"');
    expect(html).toContain('max-w-[512px]');
  });

  it('keeps the shared bubble clock: agent 500ms, user 400ms, opacity-only outer entrance', () => {
    expect(bubbleTransition(false).duration).toBe(0.5);
    expect(bubbleTransition(true).duration).toBe(0.4);
    const row = messageRowSrc();
    expect(row).toContain('initial={!isNewArrival ? false : { opacity: 0 }}');
    expect(row).toContain('transition={bubbleTransition(isUser)}');
    // History/reduced-motion rows never replay an entrance.
    const src = chatSrc();
    expect(src).toContain('isNewArrival={!reduceMotion && idx >= (historyLength ?? 0)');
  });

  it('keeps nested card/caption entrances opacity-only (no y/scale/blur travel)', () => {
    const row = messageRowSrc();
    const bubbleNode = row.slice(row.indexOf('const bubbleNode'), row.indexOf('return (', row.indexOf('const bubbleNode')));
    expect(bubbleNode).toContain('initial={hasDockedOverlay && isNewArrival ? { opacity: 0 } : false}');
    expect(bubbleNode).not.toContain('y: 8');
    const card = row.slice(row.indexOf('Generative UI Card Attachment'), row.indexOf('MessageCardDispatcher'));
    expect(card).toContain('initial={isNewArrival ? { opacity: 0 } : false}');
    expect(card).toContain('transition={bubbleTransition(isUser)}');
    expect(card).not.toMatch(/y: 12|scale: 0\.985|blur\(3px\)/);
    expect(card).toContain('min-w-0 max-w-full');
  });
});

describe('ChatView messages — long text, code, tables at phone widths', () => {
  it('wraps markdown tables/code in overflow-x-auto scrollers and caps images at max-w-full', async () => {
    const longCode = 'const ' + 'x'.repeat(120) + ' = computeSomething();';
    const content = [
      'A narrow but wide table:',
      '',
      '| Alpha column | Beta column | Gamma column | Delta column |',
      '| --- | --- | --- | --- |',
      '| one | two | three | four |',
      '',
      '\`\`\`ts',
      longCode,
      '\`\`\`',
      '',
      '![chart](https://example.com/chart.png)',
    ].join('\n');
    const html = await renderAsync([msg({ id: 'a1', role: 'assistant', content })]);
    expect(html).toContain('<table');
    expect(html).toContain('max-w-full overflow-x-auto');
    expect(html).toContain('class="h-auto max-w-full"');
    // The intro caption bubble carries the same anywhere-wrap contract.
    const row = messageRowSrc();
    const intro = row.slice(row.indexOf('msg.presentation?.intro'), row.indexOf('showBubbleAfterCard && bubbleNode', row.indexOf('msg.presentation?.intro')));
    expect(intro).toContain('[overflow-wrap:anywhere]');
    expect(intro).toContain('max-w-full overflow-x-auto');
  });

  it('truncates long attachment names and caps attachment images to the row width', () => {
    const longName = 'a-very-long-filename-that-cannot-fit-a-phone-screen'.repeat(2) + '.pdf';
    const html = render([
      msg({
        id: 'u1',
        role: 'user',
        content: 'see attached',
        attachments: [
          { id: 'f1', name: longName, mimeType: 'application/pdf', size: 10, url: '/uploads/f.pdf', kind: 'file' },
          { id: 'i1', name: 'shot.png', mimeType: 'image/png', size: 10, url: '/uploads/i.png', kind: 'image' },
        ],
      }),
    ]);
    expect(html).toContain(longName);
    expect(html).toContain('max-w-[min(260px,100%)]');
    const nameIdx = html.indexOf(longName);
    expect(html.slice(Math.max(0, nameIdx - 200), nameIdx)).toContain('min-w-0 truncate');
  });
});

describe('ChatView messages — Read receipt and narration pill', () => {
  it('shows the Read receipt on the last user message once a reply has landed', () => {
    const html = render([
      msg({ id: 'u1', role: 'user', content: 'ping', readAt: '2026-12-14T09:31:00.000Z' }),
      msg({ id: 'a1', role: 'assistant', content: 'pong' }),
    ]);
    expect(html).toContain('data-testid="read-receipt"');
    expect(html).toContain('>Read</span>');
    expect(DUR.receipt).toBe(0.2);
    const row = messageRowSrc();
    expect(row).toContain('duration: reduceMotion ? 0 : DUR.receipt');
    expect(row).toContain("filter: waitingForReply && !reduceMotion ? 'blur(4px)' : 'blur(0px)'");
  });

  it('keeps the receipt mounted (space reserved) while waiting, blurred out on the 200ms swap', () => {
    const html = render(
      [msg({ id: 'u1', role: 'user', content: 'ping', readAt: '2026-12-14T09:31:00.000Z' })],
      { liveRun: { active: true, narrative: 'Working…', steps: [] } },
    );
    expect(html).toContain('data-testid="read-receipt"');
    expect(html).toContain('>Read</span>');
  });

  it('renders the working narration as a ghost-outline pill with the split-tile glyph', () => {
    const html = render(
      [msg({ id: 'u1', role: 'user', content: 'build it' })],
      { liveRun: { active: true, narrative: 'Crafting your panel', steps: [] } },
    );
    expect(html).toContain('data-testid="live-run-pill"');
    expect(html).toContain('Crafting your panel');
    expect(html).toContain('mark-work-tiles');
    expect(html).toContain('mark-work-piece--trailing');
    expect(html).toContain('M7 6h12');
    const pillStart = html.indexOf('data-testid="live-run-pill"');
    const pill = html.slice(pillStart, html.indexOf('</button>', pillStart));
    expect(pill).toContain('border-[var(--stroke-primary)]');
    expect(pill).toContain('bg-transparent');
    expect(pill).not.toContain('bubble-agent-bg');
    expect(pill).toContain('text-[var(--text-secondary)]');
    // 44px touch target is kept on the ghost pill.
    expect(pill).toContain('min-h-11');
    expect(DUR.narration).toBe(0.467);
    const src = chatSrc();
    expect(src).toContain('duration: reduceMotion ? 0 : DUR.narration');
    expect(src).toContain('mode="wait"');
  });

  it('falls back to Working… for blank or call-prefixed narration', () => {
    const html = render(
      [msg({ id: 'u1', role: 'user', content: 'go' })],
      { liveRun: { active: true, narrative: '  ', steps: [] } },
    );
    expect(html).toContain('Working…');
  });
});

describe('ChatView messages — no layout shift on hover/highlight, scroll anchoring', () => {
  it('reveals hover actions by opacity only, with the row geometry unchanged', () => {
    const html = render([msg({ id: 'a1', role: 'assistant', content: 'hover me' })]);
    expect(html).toContain('message-actions');
    const src = chatSrc();
    expect(src).toContain('message-actions sticky bottom-[22px]');
    expect(src).toContain('opacity-0 focus-within:opacity-100 transition-opacity duration-100');
    const tokens = read('src/styles/tokens.css');
    expect(tokens).toContain('[data-message-id]:hover .message-actions {\n  opacity: 1;\n}');
  });

  it('highlights a searched message with a ring only — no padding shift', () => {
    const html = render(
      [msg({ id: 'u1', role: 'user', content: 'find me' })],
      { highlightMessageId: 'u1' },
    );
    const rowStart = html.indexOf('data-message-id="u1"');
    const rowTag = html.slice(rowStart, html.indexOf('>', rowStart));
    expect(rowTag).toContain('ring-2');
    expect(rowTag).not.toContain('p-1');
    expect(rowTag).toContain('min-w-0');
  });

  it('anchors the transcript through useTranscriptScroll with overflow-anchor off only at bottom', () => {
    const src = chatSrc();
    expect(src).toContain('useTranscriptScroll(historyLength, reduceMotion)');
    expect(src).toContain("overflowAnchor: atBottom ? 'none' : undefined");
    expect(src).toContain('overflow-y-auto');
    expect(src).toContain('data-testid="scroll-to-bottom"');
  });
});

describe('ChatView messages — reduced motion and computer-use receipt', () => {
  it('gates every MessageRow entrance/pulse on reduced motion', () => {
    const row = messageRowSrc();
    // Computer preview keeps its measured .45s blur entrance, but only for
    // genuinely new arrivals — never for history or reduced motion.
    expect(row).toContain("initial={isNewArrival ? { opacity: 0, y: 10, scale: 0.99, filter: 'blur(4px)' } : false}");
    expect(row).not.toMatch(/(?<!motion-safe:)animate-pulse/);
    const src = chatSrc();
    expect(src).not.toMatch(/(?<!motion-safe:)animate-pulse/);
    expect(src).toContain('reduceMotion={reduceMotion}');
  });

  it('renders the in-stream computer preview card for a history receipt without replaying motion', () => {
    const html = render([
      msg({
        id: 'a1',
        role: 'assistant',
        content: 'Opened example.com.',
        metadata: {
          computerUseScreenshot: 'data:image/png;base64,iVBORw0KGgo=',
          browserSummary: 'Opened example.com',
        } as unknown as ChatMessage['metadata'],
      }),
    ]);
    // The newest receipt renders as a live preview (poster fallback while
    // no browser is connected); older receipts keep the static card.
    expect(html).toContain('data-testid="computer-preview-card-live"');
    expect(html).toContain('data-preview-state="poster"');
    expect(html).toContain('aria-label="Dismiss computer preview"');
    expect(html).toContain('aria-label="Expand computer preview"');
    expect(html).toContain('Opened example.com');
  });
});
