import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../shared/types';
import { ProductCards } from '../src/components/cards/ProductCards';
import { CalendarCard, CodeCard, FlightListCard, TableCard } from '../src/components/cards/DataCards';
import { ChartCard, MetricsGridCard, TimelineCard } from '../src/components/cards/MetricAndVisualCards';
import {
  ActionItemsCard,
  CallPlanCard,
  ChoicesCard,
  ConnectConnectorCard,
  DeclinedCard,
  OrderSummaryCard,
} from '../src/components/cards/ActionAndOrderCards';
import {
  ImagesGalleryCard,
  LinkUnfurlCard,
  SiteCommentsCard,
  SummaryCard,
  TextTemplateCard,
  WebsiteHeroCard,
} from '../src/components/cards/PageAndDraftCards';
import { MessageCardDispatcher } from '../src/components/cards/MessageCardDispatcher';

// Checklist #6: chat cards — flat surfaces, image hover without reflow,
// fold/expand on the 200ms scene clock, slide-to-confirm, named lightboxes,
// long-value truncation, both-theme tokens, >=44px touch targets.
// SSR + source contracts, matching the existing card suite style.

const CARDS_DIR = path.join(process.cwd(), 'src/components/cards');
const cardSrc = (name: string) => fs.readFileSync(path.join(CARDS_DIR, name), 'utf8');
const ALL_CARD_FILES = [
  'ProductCards.tsx',
  'DataCards.tsx',
  'MetricAndVisualCards.tsx',
  'ActionAndOrderCards.tsx',
  'PageAndDraftCards.tsx',
  'MessageCardDispatcher.tsx',
  'MarkReaderOverlay.tsx',
];
const LONG = 'A very long product name that definitely exceeds one line of the chat column width';

const flight = (i: number) => ({
  airline: 'Example Air',
  carrierCode: 'EA',
  flightNumber: `E${100 + i}`,
  from: 'SFO',
  to: 'JFK',
  departTime: '08:00',
  arriveTime: '16:30',
  duration: '5h 30m',
  stops: 'Nonstop',
  price: '$210',
});

describe('chat cards — flat surface + width contracts', () => {
  it('keeps every in-chat card within the measured 512px chat column', () => {
    for (const file of ALL_CARD_FILES) {
      if (file === 'MarkReaderOverlay.tsx') continue;
      const lines = cardSrc(file)
        .split('\n')
        .filter((line) => !line.includes('maxWidthClass') && !line.includes('92vw'));
      const widths = lines.flatMap((line) => [...line.matchAll(/max-w-\[(\d+)px\]/g)].map((m) => Number(m[1])));
      // The dispatcher itself carries no width (its cards do); any width it
      // did declare must still fit the chat column.
      if (widths.length > 0) expect(Math.max(...widths), file).toBeLessThanOrEqual(512);
    }
  });

  it('has no gradient, shadow, blur-glass or one-theme hardcoded colour in any card', () => {
    const banned = ['shadow-', 'backdrop-blur', 'bg-gradient', 'from-slate', 'text-rose-', 'bg-rose-', 'emerald-', '#3291FF', '#10b981', 'text-white'];
    for (const file of ALL_CARD_FILES) {
      const src = cardSrc(file);
      for (const token of banned) expect(src, `${file} must not contain ${token}`).not.toContain(token);
    }
  });

  it('defines the card status colours in both themes', () => {
    const tokens = fs.readFileSync(path.join(process.cwd(), 'src/styles/tokens.css'), 'utf8');
    for (const token of ['--system-red:', '--system-green:', '--color-info:', '--cell-bg:']) {
      expect(tokens.split(token).length - 1, token).toBeGreaterThanOrEqual(2);
    }
    expect(tokens).toContain('--stroke-primary: rgba(255, 255, 255, 0.14);');
    expect(tokens).toContain('--stroke-primary: rgba(18, 22, 32, 0.14);');
  });
});

describe('chat cards — 200ms scene fold/expand', () => {
  it('drives product folds on DUR.scene/EASE_SCENE and never clips at 2400px', () => {
    const src = cardSrc('ProductCards.tsx');
    expect(src).toContain('duration: DUR.scene');
    expect(src).toContain('ease: EASE_SCENE');
    expect(src).not.toContain('2400');
    expect(src).not.toContain('duration: 0.32');
  });

  it('drives the table fold on the scene clock instead of a spring', () => {
    const src = cardSrc('DataCards.tsx');
    expect(src).toContain('duration: DUR.scene');
    expect(src).not.toContain("type: 'spring'");
    expect(src).not.toContain('stiffness: 168');
  });

  it('folds flights with an animated height, not an abrupt max-height toggle', () => {
    const src = cardSrc('DataCards.tsx');
    expect(src).toContain('data-testid="flight-list"');
    expect(src).toContain("height: !expanded && needsFold ? 245 : 'auto'");
    expect(src).not.toContain('max-h-[245px]');
  });

  it('transitions the code fold over 200ms on the scene ease, motion-safe only', () => {
    const src = cardSrc('DataCards.tsx');
    expect(src).toContain('motion-safe:transition-[max-height]');
    expect(src).toContain('motion-safe:duration-200');
    expect(src).toContain('[transition-timing-function:var(--ease-scene)]');
  });

  it('exposes fold state and a keyboard-focusable table feather target', () => {
    const src = cardSrc('DataCards.tsx');
    expect(src).toContain('aria-expanded={expanded}');
    expect(src).toContain('Expand table to show all');
    const html = renderToStaticMarkup(
      <TableCard table={{ headers: ['Name', 'Value'], rows: Array.from({ length: 20 }, (_, i) => [`Row ${i + 1}`, String(i)]) }} />,
    );
    expect(html).toContain('aria-label="Expand table to show all 20 rows"');
    expect(html).toContain('<button');
  });
});

describe('chat cards — product grid/list + lightbox', () => {
  const products = [
    { name: LONG, subtitle: 'Subtitle that also runs far too long for one line', price: '$42', photo: 'https://img.example/a.jpg', href: 'https://example.com/a' },
    { name: 'Second', price: '$9' },
    { name: 'Third' },
    { name: 'Fourth' },
    { name: 'Fifth' },
  ];

  it('renders the dispatcher title (previously dropped) truncated with a fold count', () => {
    const html = renderToStaticMarkup(<ProductCards title={LONG} products={products} layout="grid" />);
    expect(html).toContain('product-grid-card');
    expect(html).toContain(`title="${LONG}"`);
    expect(html).toContain('truncate');
    expect(html).toContain('>5<');
    expect(html).toContain('min-h-11');
    expect(html).toContain('surface-panel');
  });

  it('only makes thumbnails interactive when a photo exists (no dead focus stops)', () => {
    const noPhoto = renderToStaticMarkup(<ProductCards products={[{ name: 'No photo item' }]} layout="list" />);
    expect(noPhoto).not.toContain('role="button"');
    expect(noPhoto).not.toContain('href="#"');
    const withPhoto = renderToStaticMarkup(<ProductCards products={products.slice(0, 1)} layout="list" />);
    expect(withPhoto).toContain('role="button"');
    expect(withPhoto).toContain('tabindex="0"');
    expect(withPhoto).toContain(`aria-label="Preview ${LONG}"`);
  });

  it('zooms images on hover via transform inside overflow-hidden frames (no reflow)', () => {
    const html = renderToStaticMarkup(<ProductCards products={products.slice(0, 1)} layout="grid" />);
    expect(html).toContain('group-hover:scale-105');
    expect(html).toContain('overflow-hidden');
    expect(html).toContain('motion-safe:duration-200');
  });

  it('names the lightbox after the product instead of empty alt text', () => {
    const src = cardSrc('ProductCards.tsx');
    expect(src).toContain('alt={lightbox.name}');
    expect(src).toContain("lightbox?.name || 'Product photo'");
    expect(src).not.toContain('alt=""');
  });

  it('renders nothing for an empty product list', () => {
    expect(renderToStaticMarkup(<ProductCards products={[]} layout="grid" />)).toBe('');
  });
});

describe('chat cards — data cards', () => {
  it('caps flights at the 512px column and truncates long airline strings', () => {
    const html = renderToStaticMarkup(
      <FlightListCard title="Flights" flights={[flight(1), flight(2), flight(3), flight(4)]} />,
    );
    expect(html).toContain('max-w-[512px]');
    expect(html).not.toContain('max-w-[540px]');
    expect(html).toContain('All 4');
    expect(html).toContain('truncate');
  });

  it('renders nothing for an empty flight list', () => {
    expect(renderToStaticMarkup(<FlightListCard flights={[]} />)).toBe('');
  });

  it('truncates long table titles and keeps the folded preview to 7 rows', () => {
    const rows = Array.from({ length: 20 }, (_, i) => [`Row ${i + 1}`, String(i)]);
    const html = renderToStaticMarkup(<TableCard table={{ title: LONG, headers: ['Name', 'Value'], rows }} />);
    expect(html).toContain('table-card');
    expect(html).toContain('Row 7');
    expect(html).not.toContain('Row 8');
    expect(html).toContain('20 rows');
  });

  it('truncates the calendar title and uses the themed red token for the month', () => {
    const html = renderToStaticMarkup(
      <CalendarCard event={{ title: LONG, startIso: '2026-12-14T09:00:00', location: 'Room 1', attendees: ['Ada', 'Grace'] }} />,
    );
    expect(html).toContain(`title="${LONG}"`);
    expect(html).toContain('text-[var(--system-red)]');
    expect(html).toContain('min-h-11');
  });

  it('keeps the code language chip from being squeezed out by a long title', () => {
    const html = renderToStaticMarkup(<CodeCard title={LONG} language="ts" source={Array.from({ length: 20 }, (_, i) => `const x${i} = ${i};`).join('\n')} />);
    expect(html).toContain('code-card');
    expect(html).toContain('shrink-0');
    expect(html).toContain(`title="${LONG}"`);
  });
});

describe('chat cards — metric/visual cards', () => {
  it('lays a single metric out full-width instead of in a 3-column tile', () => {
    const html = renderToStaticMarkup(<MetricsGridCard metrics={[{ label: 'Revenue', value: '$1,200,000', delta: '+12%', trend: 'up' }]} />);
    expect(html).toContain('grid-cols-1');
    expect(html).toContain('surface-panel');
  });

  it('truncates long metric values with the full value as a title', () => {
    const longValue = '123,456,789,012';
    const html = renderToStaticMarkup(<MetricsGridCard title={LONG} metrics={[{ label: LONG, value: longValue, detail: LONG }]} />);
    expect(html).toContain(`title="${longValue}"`);
    expect(html).toContain('min-w-0');
  });

  it('renders nothing for empty metrics/timeline and tolerates malformed chart points', () => {
    expect(renderToStaticMarkup(<MetricsGridCard metrics={[]} />)).toBe('');
    expect(renderToStaticMarkup(<TimelineCard title="T" timeline={[]} />)).toBe('');
    expect(renderToStaticMarkup(<ChartCard title="C" chart={{} as never} />)).toBe('');
  });

  it('truncates timeline titles and wraps unbroken detail text', () => {
    const html = renderToStaticMarkup(
      <TimelineCard title={LONG} timeline={[{ time: '09:00', title: LONG, detail: 'x'.repeat(120), status: 'done' }]} />,
    );
    expect(html).toContain(`title="${LONG}"`);
    expect(html).toContain('[overflow-wrap:anywhere]');
  });

  it('gives the chart expand button a 44px target and truncates bar labels', () => {
    const html = renderToStaticMarkup(
      <ChartCard title={LONG} chart={{ points: [{ label: LONG, value: 3 }, { label: 'B', value: 1 }] }} />,
    );
    expect(html).toContain('size-11');
    expect(html).toContain(`title="${LONG}"`);
    expect(html).toContain('surface-panel');
  });
});

describe('chat cards — action/order cards', () => {
  const payableOrder = {
    merchant: LONG,
    site: 'shop.example',
    orderNumber: '#42',
    status: 'pending' as const,
    items: [{ quantity: 2, name: LONG, description: LONG, price: '$20' }],
    lines: [{ label: LONG, amount: '$18.00' }],
    total: { label: 'Total', figure: '$20.00' },
    payment: { markCard: { last4: '1234', brand: 'Mark Card' } },
  };

  it('offers slide-to-confirm on a 48px (md) track with the card last4, only when payable', () => {
    const html = renderToStaticMarkup(<OrderSummaryCard order={payableOrder} onPayOrder={async () => {}} />);
    expect(html).toContain('role="slider"');
    expect(html).toContain('Slide to pay');
    expect(html).toContain('1234');
    expect(html).toContain('h-12');
    expect(html).toContain(`title="${LONG}"`);
    const paid = renderToStaticMarkup(<OrderSummaryCard order={{ ...payableOrder, status: 'paid' }} onPayOrder={async () => {}} />);
    expect(paid).toContain('Paid');
    expect(paid).not.toContain('role="slider"');
  });

  it('uses the themed success token for the Paid dot', () => {
    expect(cardSrc('ActionAndOrderCards.tsx')).toContain('dotColor="var(--system-green)"');
  });

  it('keeps the live-call pulse motion-safe and the End button on themed tokens', () => {
    const html = renderToStaticMarkup(
      <CallPlanCard
        plan={{ id: 'c1', callee: LONG, phoneNumber: '+1 555 0100', goal: 'Book', phase: 'ringing', hasRecording: true, transcript: [] }}
        onEndCall={async () => {}}
      />,
    );
    expect(html).toContain('motion-safe:animate-pulse');
    expect(html).not.toMatch(/(^|\s)animate-pulse/);
    expect(html).toContain('bg-[var(--system-red)]');
    expect(html).toContain('text-[var(--fill-primary-on)]');
    expect(html).toContain('size-11');
  });

  it('gives action-item and choice rows 44px touch height', () => {
    const items = renderToStaticMarkup(<ActionItemsCard items={[{ id: 'a1', title: 'Email Ada the signed copy', done: false }]} onToggle={() => {}} />);
    expect(items).toContain('min-h-11');
    const choices = renderToStaticMarkup(
      <ChoicesCard data={{ state: 'open', answers: { 0: ['Morning'] }, questions: [{ question: 'Pick a time', choices: [{ label: 'Morning' }] }] }} onSubmit={() => {}} />,
    );
    expect(choices).toContain('min-h-11');
    expect(choices).toContain('border-[var(--color-info)]');
  });

  it('attributes free-text answers to their own question, not question 0', () => {
    const src = cardSrc('ActionAndOrderCards.tsx');
    expect(src).toContain('otherTexts[qIdx]');
    expect(src).toContain('out[idx] = [...(out[idx] || []), trimmed]');
    expect(src).not.toContain('out[0] = [...(out[0] || []), otherText');
  });

  it('truncates connector names/reasons and declined reasons wrap instead of overflowing', () => {
    const connector = renderToStaticMarkup(
      <ConnectConnectorCard connector={{ id: 'gmail', name: LONG, reason: LONG }} onConnect={() => {}} />,
    );
    expect(connector).toContain('connect-connector-card');
    expect(connector).toContain(`title="${LONG}"`);
    expect(connector).toContain('min-h-11');
    const declined = renderToStaticMarkup(<DeclinedCard reason={'x'.repeat(160)} />);
    expect(declined).toContain('[overflow-wrap:anywhere]');
    expect(declined).toContain('text-[var(--system-red)]');
  });
});

describe('chat cards — page/draft cards', () => {
  it('makes the summary card keyboard-openable with a 44px expand target', () => {
    const html = renderToStaticMarkup(<SummaryCard messageId="m1" title="Quarterly brief" markdown={'# Hi\n\n' + 'word '.repeat(80)} />);
    expect(html).toContain('summary-card');
    expect(html).toContain('role="button"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Open Quarterly brief"');
    expect(html).toContain('size-11');
    expect(html).toContain('[overflow-wrap:anywhere]');
  });

  it('keeps the draft card within 512px and wraps unbroken draft text', () => {
    const html = renderToStaticMarkup(<TextTemplateCard title={LONG} body={'x'.repeat(300)} onSendDraft={() => {}} />);
    expect(html).toContain('max-w-[512px]');
    expect(html).not.toContain('max-w-[520px]');
    expect(html).toContain('[overflow-wrap:anywhere]');
    expect(html).toContain('min-h-11');
  });

  it('renders the website hero on a flat themed surface in both themes', () => {
    const html = renderToStaticMarkup(
      <WebsiteHeroCard site={{ projectId: 'p1', url: 'https://example.com', title: LONG, subtitle: 'Page built by Mark', commentsCount: 3 }} onOpenSite={() => {}} />,
    );
    expect(html).toContain('website-hero-card');
    expect(html).toContain('bg-[var(--cell-bg)]');
    expect(html).not.toContain('bg-gradient');
    expect(html).not.toContain('text-white');
    expect(html).toContain('aria-label="Open page');
    expect(html).toContain(`title="${LONG}"`);
  });

  it('clamps site comment text and link titles instead of growing unbounded', () => {
    const comments = renderToStaticMarkup(
      <SiteCommentsCard projectId="p1" threads={[{ id: 't1', author: LONG, text: 'word '.repeat(60), createdAt: '2026-12-14' }]} onOpenSite={() => {}} />,
    );
    expect(comments).toContain('line-clamp-3');
    const link = renderToStaticMarkup(
      <LinkUnfurlCard links={[{ url: 'https://example.com/a', domain: 'example.com', title: LONG, description: LONG, image: 'https://img.example/x.jpg', siteName: LONG }]} />,
    );
    expect(link).toContain('line-clamp-2');
    expect(link).toContain('group-hover:scale-105');
    expect(link).toContain('overflow-hidden');
  });

  it('spans a single gallery image full-width, zooms on hover, and names the lightbox', () => {
    const html = renderToStaticMarkup(<ImagesGalleryCard images={[{ url: 'https://img.example/one.jpg', alt: 'Studio portrait' }]} />);
    expect(html).toContain('col-span-2');
    expect(html).toContain('aria-label="Studio portrait"');
    expect(html).toContain('group-hover:scale-105');
    expect(cardSrc('PageAndDraftCards.tsx')).toContain('alt={active.alt}');
    expect(renderToStaticMarkup(<ImagesGalleryCard images={[]} />)).toBe('');
  });
});

describe('chat cards — dispatcher contract', () => {
  const noopProps = {
    onSendMessage: () => {},
    onSubmitChoices: () => {},
    onToggleActionItem: () => {},
    onPayOrder: async () => {},
    onEndCall: async () => {},
    onOpenSite: () => {},
    onConnectConnector: () => {},
  };
  const message = (presentation: unknown) => ({ id: 'm1', presentation }) as unknown as ChatMessage;

  it('routes product_grid to the titled product card', () => {
    const html = renderToStaticMarkup(
      <MessageCardDispatcher message={message({ kind: 'product_grid', title: LONG, products: [{ name: 'Widget', price: '$3' }] })} {...noopProps} />,
    );
    expect(html).toContain('product-grid-card');
    expect(html).toContain('Widget');
  });

  it('routes metrics and order_summary kinds to their cards', () => {
    const metrics = renderToStaticMarkup(
      <MessageCardDispatcher message={message({ kind: 'metrics', title: 'Health', metrics: [{ label: 'Steps', value: '9000' }] })} {...noopProps} />,
    );
    expect(metrics).toContain('metrics-card');
    expect(metrics).toContain('9000');
    const order = renderToStaticMarkup(
      <MessageCardDispatcher
        message={message({
          kind: 'order_summary',
          order: { merchant: 'Shop', site: 's.example', items: [], lines: [], total: { label: 'Total', figure: '$5.00' } },
        })}
        {...noopProps}
      />,
    );
    expect(order).toContain('table-order');
    expect(order).toContain('role="slider"');
  });

  it('renders a 44px scheduled-task ornament pill with truncated long names', () => {
    const html = renderToStaticMarkup(
      <MessageCardDispatcher
        message={message({
          kind: 'product_list',
          products: [{ name: 'Widget' }],
          ornament: { scheduledTaskId: 'task-1', scheduledTaskName: LONG },
        })}
        {...noopProps}
      />,
    );
    expect(html).toContain('scheduled-task-pill');
    expect(html).toContain('min-h-11');
    expect(html).toContain(`title="${LONG}"`);
  });
});