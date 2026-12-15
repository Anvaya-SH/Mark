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
import {
  CountdownCard,
  DiffCard,
  FaqCard,
  FormCard,
  ItineraryCard,
  KanbanCard,
  OutlineCard,
  PlacesCard,
  PlaylistCard,
  PollCard,
  ProsConsCard,
  QuizCard,
  QuoteCard,
  RatingCard,
  StepsCard,
  VideoCard,
} from '../src/components/cards/GenAiCards';
import { MessageCardDispatcher } from '../src/components/cards/MessageCardDispatcher';

// Round 2: bug-hunt across all 22 classic kinds + 16 GenAi kinds. Malformed
// or empty payloads render nothing (never a fake shell), supplied titles are
// actually shown, thumbnails are real buttons only when a photo exists,
// token colours only (GenAiCards audited here for the first time), folds on
// the 200ms scene clock, and interactive local state resets on identity
// change. SSR + source contracts, same style as chatCardsPolish.test.tsx.

const CARDS_DIR = path.join(process.cwd(), 'src/components/cards');
const cardSrc = (name: string) => fs.readFileSync(path.join(CARDS_DIR, name), 'utf8');
const ALL_CARD_FILES = [
  'ProductCards.tsx',
  'DataCards.tsx',
  'MetricAndVisualCards.tsx',
  'ActionAndOrderCards.tsx',
  'PageAndDraftCards.tsx',
  'GenAiCards.tsx',
  'MessageCardDispatcher.tsx',
  'MarkReaderOverlay.tsx',
];
const LONG = 'A very long title that definitely exceeds one line of the chat column width';
const bad = (v: unknown) => v as never;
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

describe('round2 — token-colour audit across every card file (incl. GenAi)', () => {
  it('has no hardcoded rose/emerald/amber/gradient/shadow colour in any file', () => {
    const banned = [
      'shadow-', 'backdrop-blur', 'bg-gradient', 'from-slate',
      'text-rose-', 'bg-rose-', 'border-rose-', 'rose-400',
      'emerald-', 'text-amber-', 'border-amber-', 'bg-amber-', 'amber-400',
      '#3291FF', '#10b981', 'text-white', 'text-black',
      'rgba(52,199,123', 'rgba(255,69,58',
    ];
    for (const file of ALL_CARD_FILES) {
      const src = cardSrc(file);
      for (const token of banned) expect(src, `${file} must not contain ${token}`).not.toContain(token);
    }
  });

  it('expresses GenAi status colours via both-theme tokens', () => {
    const src = cardSrc('GenAiCards.tsx');
    expect(src).toContain('var(--system-green)');
    expect(src).toContain('var(--system-red)');
    expect(src).toContain('var(--system-orange)');
  });
});

describe('round2 — folds on the 200ms scene clock, no spring / no 2400px clip', () => {
  it('drives the FAQ fold with DUR.scene/EASE_SCENE to height auto', () => {
    const src = cardSrc('GenAiCards.tsx');
    expect(src).toContain('duration: DUR.scene');
    expect(src).toContain('ease: EASE_SCENE');
    expect(src).toContain("height: open ? 'auto' : 0");
    expect(src).toContain('motion-safe:duration-200');
    expect(src).toContain('[transition-timing-function:var(--ease-scene)]');
  });

  it('has no spring or 2400px clip anywhere in the card family', () => {
    for (const file of ALL_CARD_FILES) {
      const src = cardSrc(file);
      expect(src, file).not.toContain('2400');
      expect(src, file).not.toContain("type: 'spring'");
      expect(src, file).not.toContain('stiffness:');
    }
  });

  it('keeps product/table/flight folds on DUR.scene (regression guard)', () => {
    expect(cardSrc('ProductCards.tsx')).toContain('duration: DUR.scene');
    expect(cardSrc('DataCards.tsx')).toContain('duration: DUR.scene');
    expect(cardSrc('DataCards.tsx')).toContain("height: !expanded && needsFold ? 245 : 'auto'");
  });
});

describe('round2 — empty/malformed payloads render null (classic families)', () => {
  it('products and flights: empty or malformed-only lists', () => {
    expect(renderToStaticMarkup(<ProductCards products={[]} layout="grid" />)).toBe('');
    expect(renderToStaticMarkup(<ProductCards products={bad([null, {}, 'x'])} layout="list" />)).toBe('');
    expect(renderToStaticMarkup(<FlightListCard flights={[]} />)).toBe('');
    expect(renderToStaticMarkup(<FlightListCard flights={bad([null, {}])} />)).toBe('');
  });

  it('table/calendar/code: missing or empty payloads', () => {
    expect(renderToStaticMarkup(<TableCard table={bad(null)} />)).toBe('');
    expect(renderToStaticMarkup(<TableCard table={bad({})} />)).toBe('');
    expect(renderToStaticMarkup(<TableCard table={bad({ headers: ['A'], rows: [] })} />)).toBe('');
    expect(renderToStaticMarkup(<CalendarCard event={bad(null)} />)).toBe('');
    expect(renderToStaticMarkup(<CalendarCard event={bad({ title: 'X', startIso: 'not-a-date' })} />)).toBe('');
    expect(renderToStaticMarkup(<CodeCard source="" />)).toBe('');
    expect(renderToStaticMarkup(<CodeCard source="   " />)).toBe('');
    expect(renderToStaticMarkup(<CodeCard source={bad(undefined)} />)).toBe('');
  });

  it('metrics/timeline/chart: empty or malformed-only data', () => {
    expect(renderToStaticMarkup(<MetricsGridCard metrics={[]} />)).toBe('');
    expect(renderToStaticMarkup(<MetricsGridCard metrics={bad([null, {}])} />)).toBe('');
    expect(renderToStaticMarkup(<TimelineCard timeline={[]} />)).toBe('');
    expect(renderToStaticMarkup(<TimelineCard timeline={bad([null, {}])} />)).toBe('');
    expect(renderToStaticMarkup(<ChartCard chart={bad({ points: [null, {}] })} />)).toBe('');
  });

  it('action family: empty items, no questions, dead connector, missing reason, empty order', () => {
    expect(renderToStaticMarkup(<ActionItemsCard items={[]} onToggle={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<ActionItemsCard items={bad(undefined)} onToggle={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<ChoicesCard data={bad({ state: 'open', questions: [] })} onSubmit={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<ConnectConnectorCard connector={bad({ name: 'Gmail', reason: 'Mail' })} onConnect={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<DeclinedCard />)).toBe('');
    expect(renderToStaticMarkup(<DeclinedCard reason="  " />)).toBe('');
    expect(renderToStaticMarkup(<OrderSummaryCard order={bad({})} onPayOrder={async () => {}} />)).toBe('');
    expect(renderToStaticMarkup(<OrderSummaryCard order={bad(null)} onPayOrder={async () => {}} />)).toBe('');
  });

  it('page family: empty markdown/body, missing site, no comments, dead links, no gallery urls', () => {
    expect(renderToStaticMarkup(<SummaryCard messageId="m1" markdown="" />)).toBe('');
    expect(renderToStaticMarkup(<SummaryCard messageId="m1" markdown={bad(undefined)} />)).toBe('');
    expect(renderToStaticMarkup(<TextTemplateCard body="" onSendDraft={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<TextTemplateCard body={bad(undefined)} onSendDraft={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<WebsiteHeroCard site={bad({ title: 'No id' })} onOpenSite={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<SiteCommentsCard projectId="p1" threads={[]} onOpenSite={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<LinkUnfurlCard links={[]} />)).toBe('');
    expect(renderToStaticMarkup(<LinkUnfurlCard links={bad([{ title: 'No URL' }])} />)).toBe('');
    expect(renderToStaticMarkup(<ImagesGalleryCard images={[]} />)).toBe('');
    expect(renderToStaticMarkup(<ImagesGalleryCard images={bad([{ alt: 'no url' }, null])} />)).toBe('');
  });
});

describe('round2 — empty/malformed payloads render null (GenAi family)', () => {
  it('list kinds: empty lists never render an empty shell', () => {
    expect(renderToStaticMarkup(<QuizCard questions={[]} />)).toBe('');
    expect(renderToStaticMarkup(<QuizCard questions={bad([null, { question: '', options: [], answer: 9 }])} />)).toBe('');
    expect(renderToStaticMarkup(<ItineraryCard days={[]} />)).toBe('');
    expect(renderToStaticMarkup(<ItineraryCard days={bad([null, {}])} />)).toBe('');
    expect(renderToStaticMarkup(<ProsConsCard pros={[]} cons={[]} />)).toBe('');
    expect(renderToStaticMarkup(<FaqCard items={[]} />)).toBe('');
    expect(renderToStaticMarkup(<KanbanCard columns={[]} />)).toBe('');
    expect(renderToStaticMarkup(<KanbanCard columns={bad([null, {}])} />)).toBe('');
    expect(renderToStaticMarkup(<StepsCard steps={[]} />)).toBe('');
    expect(renderToStaticMarkup(<PlacesCard places={[]} />)).toBe('');
    expect(renderToStaticMarkup(<PlaylistCard tracks={[]} />)).toBe('');
    expect(renderToStaticMarkup(<DiffCard lines={[]} />)).toBe('');
    expect(renderToStaticMarkup(<DiffCard lines={bad([null, 'x'])} />)).toBe('');
    expect(renderToStaticMarkup(<OutlineCard nodes={[]} />)).toBe('');
    expect(renderToStaticMarkup(<OutlineCard nodes={bad([null, {}])} />)).toBe('');
  });

  it('interaction kinds: missing question/fields/date text render nothing honest', () => {
    expect(renderToStaticMarkup(<PollCard question="" options={[{ label: 'Yes' }]} />)).toBe('');
    expect(renderToStaticMarkup(<PollCard question="Pick?" options={[]} />)).toBe('');
    expect(renderToStaticMarkup(<RatingCard question="" />)).toBe('');
    expect(renderToStaticMarkup(<RatingCard question={bad(undefined)} />)).toBe('');
    expect(renderToStaticMarkup(<FormCard fields={[]} onSend={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<FormCard fields={bad([null, { name: 'x' }])} onSend={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<QuoteCard text="" />)).toBe('');
    expect(renderToStaticMarkup(<QuoteCard text={bad(undefined)} />)).toBe('');
  });

  it('keeps all sixteen GenAi testids on valid minimal fixtures', () => {
    const cases: Array<[string, React.ReactElement]> = [
      ['quiz-card', <QuizCard questions={[{ question: 'Q?', options: ['A', 'B'], answer: 0 }]} />],
      ['itinerary-card', <ItineraryCard destination="Rome" days={[{ day: 'Day 1', items: [{ title: 'Arrive' }] }]} />],
      ['pros-cons-card', <ProsConsCard pros={['Good']} cons={['Bad']} verdict="Go" />],
      ['faq-card', <FaqCard items={[{ q: 'Why?', a: 'Because' }]} />],
      ['kanban-card', <KanbanCard columns={[{ id: 'todo', title: 'To do', cards: [{ title: 'Task one' }] }]} />],
      ['steps-card', <StepsCard steps={[{ title: 'First' }]} />],
      ['countdown-card', <CountdownCard targetAt="2999-01-01T00:00:00Z" />],
      ['poll-card', <PollCard question="Pick?" options={[{ label: 'Yes', votes: 2 }]} />],
      ['rating-card', <RatingCard question="Rate it?" />],
      ['form-card', <FormCard fields={[{ name: 'email', label: 'Email', type: 'email', required: true }]} onSend={() => {}} />],
      ['places-card', <PlacesCard places={[{ name: 'Cafe', url: 'https://example.com' }]} />],
      ['playlist-card', <PlaylistCard tracks={[{ title: 'Song', url: 'https://example.com/s' }]} />],
      ['video-card', <VideoCard url="https://www.youtube.com/watch?v=abc123XYZ" />],
      ['diff-card', <DiffCard lines={[{ type: 'add', text: '+ line' }]} />],
      ['quote-card', <QuoteCard text="Hello world" author="Ada" />],
      ['outline-card', <OutlineCard nodes={[{ title: 'Intro', children: [{ title: 'Detail' }] }]} />],
    ];
    expect(cases).toHaveLength(16);
    for (const [testId, el] of cases) {
      expect(renderToStaticMarkup(el), testId).toContain(`data-testid="${testId}"`);
    }
  });
});

describe('round2 — supplied titles actually render', () => {
  it('shows Poll/Rating titles (previously hardcoded Shell titles)', () => {
    const poll = renderToStaticMarkup(<PollCard title={LONG} question="Pick?" options={[{ label: 'Yes' }]} />);
    expect(poll).toContain(LONG);
    const rating = renderToStaticMarkup(<RatingCard title={LONG} question="Rate?" />);
    expect(rating).toContain(LONG);
    const quote = renderToStaticMarkup(<QuoteCard title={LONG} text="Words" />);
    expect(quote).toContain(LONG);
    expect(quote).toContain('Words');
  });

  it('shows nested quiz/form titles through the dispatcher when no top title', () => {
    const quiz = renderToStaticMarkup(
      <MessageCardDispatcher
        message={message({ kind: 'quiz', quiz: { title: LONG, questions: [{ question: 'Q?', options: ['A'], answer: 0 }] } })}
        {...noopProps}
      />,
    );
    expect(quiz).toContain('quiz-card');
    expect(quiz).toContain(LONG);
    const form = renderToStaticMarkup(
      <MessageCardDispatcher
        message={message({ kind: 'form', form: { title: LONG, fields: [{ name: 'n', label: 'Name' }] } })}
        {...noopProps}
      />,
    );
    expect(form).toContain('form-card');
    expect(form).toContain(LONG);
    const poll = renderToStaticMarkup(
      <MessageCardDispatcher
        message={message({ kind: 'poll', title: LONG, poll: { question: 'Pick?', options: [{ label: 'Yes' }] } })}
        {...noopProps}
      />,
    );
    expect(poll).toContain(LONG);
  });

  it('renders nothing for malformed dispatcher payloads instead of crashing', () => {
    expect(renderToStaticMarkup(<MessageCardDispatcher message={message({ kind: 'quiz', quiz: {} })} {...noopProps} />)).toBe('');
    expect(renderToStaticMarkup(<MessageCardDispatcher message={message({ kind: 'poll' })} {...noopProps} />)).toBe('');
    expect(renderToStaticMarkup(<MessageCardDispatcher message={message({})} {...noopProps} />)).toBe('');
    expect(renderToStaticMarkup(<MessageCardDispatcher message={message('junk')} {...noopProps} />)).toBe('');
  });
});

describe('round2 — thumbnails and keyboard-openable cards', () => {
  it('makes photo thumbnails real buttons; photo-less thumbnails stay inert divs', () => {
    const withPhoto = renderToStaticMarkup(
      <ProductCards products={[{ name: 'Widget', photo: 'https://img.example/a.jpg' }]} layout="list" />,
    );
    expect(withPhoto).toContain('<button');
    expect(withPhoto).toContain('role="button"');
    expect(withPhoto).toContain('tabindex="0"');
    expect(withPhoto).toContain('aria-label="Preview Widget"');
    const noPhoto = renderToStaticMarkup(<ProductCards products={[{ name: 'Plain' }]} layout="list" />);
    expect(noPhoto).not.toContain('role="button"');
    expect(noPhoto).not.toContain('<button');
  });

  it('makes gallery tiles real buttons with accessible names', () => {
    const html = renderToStaticMarkup(<ImagesGalleryCard images={[{ url: 'https://img.example/one.jpg', alt: 'Studio portrait' }]} />);
    expect(html).toContain('<button');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Studio portrait"');
    expect(html).toContain('col-span-2');
  });

  it('keeps container cards keyboard-openable (summary container pattern)', () => {
    const html = renderToStaticMarkup(<SummaryCard messageId="m1" title="Brief" markdown={'# Hi\n\n' + 'word '.repeat(40)} />);
    expect(html).toContain('role="button"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Open Brief"');
  });
});

describe('round2 — Countdown and Video honest states', () => {
  it('shows an honest unavailable state for an unparseable countdown date (never "Invalid Date")', () => {
    const html = renderToStaticMarkup(<CountdownCard targetAt="not-a-date" note="Launch" />);
    expect(html).toContain('countdown-card');
    expect(html).toContain('could not be parsed');
    expect(html).not.toContain('Invalid Date');
    const empty = renderToStaticMarkup(<CountdownCard targetAt={bad(undefined)} />);
    expect(empty).toContain('could not be parsed');
  });

  it('falls back to a link for non-YouTube http(s) video, embeds YouTube, drops garbage', () => {
    const yt = renderToStaticMarkup(<VideoCard url="https://www.youtube.com/watch?v=abc123XYZ" />);
    expect(yt).toContain('<iframe');
    expect(yt).toContain('youtube-nocookie.com/embed/abc123XYZ');
    const vimeo = renderToStaticMarkup(<VideoCard url="https://vimeo.com/12345" />);
    expect(vimeo).toContain('video-card');
    expect(vimeo).toContain('href="https://vimeo.com/12345"');
    expect(vimeo).not.toContain('<iframe');
    expect(renderToStaticMarkup(<VideoCard url="not a url" />)).toBe('');
    expect(renderToStaticMarkup(<VideoCard url="" />)).toBe('');
    expect(renderToStaticMarkup(<VideoCard url="javascript:alert(1)" />)).toBe('');
  });
});

describe('round2 — 320px overflow containment', () => {
  it('contains long diff lines in a horizontal scroll region with token tints', () => {
    const html = renderToStaticMarkup(
      <DiffCard lines={[{ type: 'add', text: 'x'.repeat(240) }, { type: 'del', text: 'y'.repeat(240) }]} />,
    );
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('min-w-0');
    expect(html).toContain('max-w-full');
    expect(html).toContain('w-max');
    expect(html).toContain('whitespace-pre');
    expect(html).toContain('text-[var(--system-green)]');
    expect(html).toContain('text-[var(--system-red)]');
  });

  it('contains kanban columns in a bounded scroll row at narrow widths', () => {
    const html = renderToStaticMarkup(
      <KanbanCard columns={[
        { id: 'a', title: LONG, cards: [{ title: 'x'.repeat(120) }] },
        { id: 'b', title: 'Doing', cards: [{ title: 'Second' }] },
      ]} />,
    );
    expect(html).toContain('kanban-card');
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('max-w-full');
    expect(html).toContain('[overflow-wrap:anywhere]');
  });

  it('keeps code/table scroll regions in the source contract', () => {
    expect(cardSrc('DataCards.tsx')).toContain('mark-scroll overflow-x-auto');
    expect(cardSrc('PageAndDraftCards.tsx')).toContain('min-w-0');
    expect(cardSrc('GenAiCards.tsx')).toContain('min-w-0 max-w-full overflow-x-auto');
  });
});

describe('round2 — local-state isolation and reset on identity change', () => {
  it('attributes ChoicesCard Other text per question and resets on data change', () => {
    const src = cardSrc('ActionAndOrderCards.tsx');
    expect(src).toContain('otherTexts[qIdx]');
    expect(src).toContain('out[idx] = [...(out[idx] || []), trimmed]');
    expect(src).not.toContain('out[0] = [...(out[0] || []), otherText');
    expect(src).toContain('setOtherTexts({})');
    expect(src).toContain('setSelected(data?.answers || {})');
  });

  it('resets Quiz/Poll/Rating/Steps/Form/Faq local state when their content changes', () => {
    const src = cardSrc('GenAiCards.tsx');
    expect(src).toContain('setPicked({})');
    expect(src).toContain('setVoted(null)');
    expect(src).toContain('setValue(0)');
    expect(src).toContain('setDone({})');
    expect(src).toContain('setValues({})');
    expect(src).toContain('setOpenIdx(0)');
  });

  it('keys interactive dispatcher cards by message id so identity changes remount state', () => {
    const src = cardSrc('MessageCardDispatcher.tsx');
    for (const name of ['ChoicesCard', 'QuizCard', 'PollCard', 'RatingCard', 'StepsCard', 'FormCard', 'FaqCard']) {
      expect(src, name).toMatch(new RegExp(`<${name}[\\s\\S]{0,40}key=\\{message\\.id\\}`));
    }
  });

  it('resets the editable draft when its body prop changes', () => {
    expect(cardSrc('PageAndDraftCards.tsx')).toContain('setText(typeof body');
  });
});

describe('round2 — safety: no fabricated payment identity', () => {
  const orderBase = {
    merchant: 'Shop',
    site: 'shop.example',
    orderNumber: '#42',
    status: 'pending' as const,
    items: [{ quantity: 1, name: 'Widget', price: '$5.00' }],
    lines: [{ label: 'Subtotal', amount: '$5.00' }],
    total: { label: 'Total', figure: '$5.00' },
  };

  it('never invents a card last4 when no Mark Card is on file', () => {
    const html = renderToStaticMarkup(<OrderSummaryCard order={orderBase} onPayOrder={async () => {}} />);
    expect(html).toContain('Slide to pay');
    expect(html).not.toContain('4829');
    const withCard = renderToStaticMarkup(
      <OrderSummaryCard order={{ ...orderBase, payment: { markCard: { last4: '1234', brand: 'Mark Card' } } }} onPayOrder={async () => {}} />,
    );
    expect(withCard).toContain('1234');
    expect(withCard).not.toContain('4829');
  });
});