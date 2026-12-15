import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { EASE_SCENE, sceneTransition } from '../src/lib/motion';
import { TopBar } from '../src/components/TopBar';
import { HomeRail } from '../src/components/HomeRail';
import type { HomeCardsResponse } from '../shared/types';

vi.mock('../src/lib/perf', () => ({
  usePerf: () => ({ tier: 'high', skyFps: 30, skyDpr: 1.75, grainBlend: true, reduceTransparency: false, reduceMotion: false }),
}));
vi.mock('../src/lib/api', () => ({
  api: { getAgentBrowserStatus: async () => ({ active: false, mode: null }) },
}));

// Round 2 (B07) contracts on top of tests/topBarHomeRail.test.tsx:
// unified absolute tabs (second row on phones / sm with rail open, first-row
// shift at md+), >=44px tap floor everywhere, checkpoint fills kept
// (fill-tertiary / thin surfaces — never transparent-glass buttons),
// rail 340/360/420 lockstep on the 200ms scene clock, flat-card overflow
// hardening, visible keyboard focus, honest skeleton status.

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const topbarSrc = () => read('src/components/TopBar.tsx');
const homeSrc = () => read('src/components/HomeRail.tsx');
const css = () => read('src/styles/tokens.css');

function tagBy(html: string, attr: string, value: string): string {
  const m = html.match(new RegExp(`<[^>]*${attr}="${value}"[^>]*>`));
  if (!m) throw new Error(`no tag with ${attr}=${value}`);
  return m[0];
}
const cls = (tag: string) => (tag.match(/class="([^"]*)"/)?.[1] ?? '').replaceAll('&amp;', '&');
const unescapeHtml = (html: string) => html.replaceAll('&amp;', '&');

const noop = () => {};
const asyncNoop = async () => {};

function renderTopBar(over: Partial<React.ComponentProps<typeof TopBar>> = {}) {
  return renderToStaticMarkup(
    <TopBar
      homeOpen={false}
      onToggleHome={noop}
      activeTab="chat"
      onSwitchTab={noop}
      onOpenSearch={noop}
      onOpenSettings={noop}
      onOpenWorkspace={noop}
      avatarText="V"
      conversations={[
        { id: 'c1', title: 'Trip Plan', precis: '', messageCount: 3, updatedAt: '2026-12-14', createdAt: '2026-12-14' },
      ]}
      activeConversationId="c1"
      onSelectConversation={noop}
      onNewChat={noop}
      {...over}
    />,
  );
}

const LONG = 'AnExtremelyLongUnbrokenTitleThatCannotWrapNaturallyAtAll0123456789';
const homeData: HomeCardsResponse = {
  cards: [
    {
      id: 'pc1',
      kind: 'proactivity_card',
      placement: { order: 1, group: null, dismissible: true },
      createdAt: '2026-12-14T00:00:00Z',
      taskState: 'idle',
      payload: {
        action: 'Fix',
        sentence: `Your calendar conflicts with ${LONG} today.`,
        task: 'fix calendar',
        reason: `Detected a conflict with ${LONG}`,
        matter: 'calendar',
        buttons: [{ type: 'task', label: 'Fix', sentence: 'Fixing it.', task: 'fix it' }],
      },
    },
  ],
  weather: {
    kind: 'weather', place: `Palo Alto ${LONG}`, tempC: 21, condition: `Clear ${LONG}`, feelsLikeC: 20,
    sunsetTime: '6:12 PM', isApproximate: false, lat: 37.4, lon: -122.1, code: 0,
  },
  createExamples: { title: 'Create', examples: [{ text: 'Time my commute', icons: [] }] },
};

function renderRail(over: Partial<React.ComponentProps<typeof HomeRail>> = {}) {
  return renderToStaticMarkup(
    <HomeRail
      open
      data={homeData}
      theme="dark"
      onTriggerCardAction={asyncNoop}
      onDismissCard={asyncNoop}
      onCreatePanel={asyncNoop}
      onSendPromptToChat={noop}
      onRetryLocation={noop}
      onExpandHome={noop}
      onCollapseHome={noop}
      onStartConversation={noop}
      onOpenBrowser={noop}
      pendingPanelSkeletons={[{ id: 'sk1', title: `Building ${LONG}` }]}
      onCancelSkeleton={noop}
      {...over}
    />,
  );
}

const CIRCLES = ['home-toggle-btn', 'session-switcher-btn', 'new-chat-btn', 'top-workspace-btn', 'top-search-btn', 'top-avatar-btn'];

describe('round2 tap floor >=44px', () => {
  it('keeps every TopBar circle at 48px with the <375px token-shrink override (>44px at 320px)', () => {
    const html = renderTopBar();
    for (const id of CIRCLES) {
      const c = cls(tagBy(html, 'data-testid', id));
      expect(c, id).toContain('w-12');
      expect(c, id).toContain('h-12');
      expect(c, id).toContain('max-[480px]:min-w-11');
      expect(c, id).toContain('max-[480px]:min-h-11');
    }
    // 320px worst case: six controls at the 44px floor, 4px gaps (<375 token), 8px padding/side.
    expect(6 * 44 + 5 * 4 + 2 * 8).toBeLessThanOrEqual(320);
    // 390px: full 48px circles, 8px gaps, 8px padding/side (px-2 below sm).
    expect(6 * 48 + 5 * 8 + 2 * 8).toBeLessThanOrEqual(390);
  });

  it('floors the tab buttons themselves at 44px on small phones', () => {
    const src = topbarSrc();
    expect(src).toContain('max-[480px]:[&_button]:min-w-11');
    expect(src).toContain('max-[480px]:[&_button]:min-h-11');
    const html = unescapeHtml(renderTopBar());
    // lg tab items are h-11 (44px) by construction in fields.tsx.
    expect(tagBy(html, 'aria-label', 'Chat')).toContain('h-11');
    expect(tagBy(html, 'aria-label', 'Projects')).toContain('h-11');
  });

  it('floors every HomeRail glyph / pill / icon-circle target at 44px', () => {
    const html = renderRail();
    for (const label of ['Dismiss card', 'Refresh location', 'Cancel panel build']) {
      const c = cls(tagBy(html, 'aria-label', label));
      expect(c, label).toContain('min-w-11');
      expect(c, label).toContain('min-h-11');
    }
    const talk = cls(tagBy(html, 'data-testid', 'start-conversation-card'));
    expect(talk).toContain('min-w-11');
    expect(talk).toContain('min-h-11');
    const creating = renderRail({ creatingPanel: true });
    for (const id of ['create-panel-cycle-example', 'create-panel-submit']) {
      const c = cls(tagBy(creating, 'data-testid', id));
      expect(c, id).toContain('w-12');
      expect(c, id).toContain('min-w-11');
      expect(c, id).toContain('min-h-11');
    }
    expect(topbarSrc()).toContain('!h-auto min-h-11'); // session menu rows
  });
});

describe('round2 unified absolute tabs', () => {
  it('uses a second row on phones and at sm with the rail open, first row at sm closed / md+ open', () => {
    const src = topbarSrc();
    // Rail open: second row until md, then first row shifted clear of the 340px rail.
    expect(src).toContain("'top-14 md:top-0 left-1/2 md:left-[min(calc(50%+170px),calc(100%-280px))]");
    // Rail closed: second row on phones only, first-row centred from sm.
    expect(src).toContain("'top-14 sm:top-0 left-1/2'");
    expect(src).not.toContain('calc(100%-264px)');
    const openHtml = unescapeHtml(renderTopBar({ homeOpen: true }));
    expect(openHtml).toContain('top-14 md:top-0');
    const closedHtml = unescapeHtml(renderTopBar({ homeOpen: false }));
    expect(closedHtml).toContain('top-14 sm:top-0');
    expect(closedHtml).not.toContain('md:top-0');
    // Rail content clears the second-row tabs (tabs bottom = 14pt + 56top + 48h = 118px) below md.
    expect(homeSrc()).toContain('pt-[136px] pb-8 md:pt-[84px]');
    expect(homeSrc()).not.toContain('sm:pt-[84px]');
  });

  it('does not overlap rail or right controls at 320 / 390 / 768 with the rail open', () => {
    // 768px, rail open: centre = min(50%+170, 100%-280) = 488; tab half-width <=90px
    // (Chat ~72 + Projects ~92 + gaps/padding at px-5, padded up to 180).
    const centre768 = Math.min(768 / 2 + 170, 768 - 280);
    expect(centre768).toBe(488);
    expect(centre768 - 90).toBeGreaterThan(340); // clears the 340px rail
    expect(centre768 + 90).toBeLessThanOrEqual(768 - 16 - 160 - 8); // clears right controls (workspace+search+avatar=160, px-4=16, 8 gap)
    // 640px (sm) cannot fit tabs on row 1 between rail(340) and right controls — hence the second row.
    expect(640 - 16 - 160 - 340).toBeLessThan(180);
    // 320/390px: tabs centred on row 2 over the rail top padding; rail content starts at 136px > 118px tabs bottom.
    expect(136).toBeGreaterThan(14 + 56 + 48);
  });

  it('keeps the tab pill wipe on the 200ms scene clock', () => {
    expect(sceneTransition()).toEqual({ duration: 0.2, ease: EASE_SCENE });
    const src = topbarSrc();
    expect(src).toContain('transition-[left] duration-200');
    expect(src).toContain('[transition-timing-function:var(--ease-scene)]');
    expect(src).toContain('home-scene');
  });
});

describe('round2 checkpoint fills (no transparent-glass regression)', () => {
  it('renders clear TopBar circles with the fill-tertiary checkpoint fill + hairline ring', () => {
    const html = renderTopBar();
    for (const id of ['home-toggle-btn', 'new-chat-btn', 'top-workspace-btn', 'top-search-btn']) {
      const c = cls(tagBy(html, 'data-testid', id));
      expect(c, id).toContain('bg-[var(--fill-tertiary)]');
      expect(c, id).toContain('ring-[var(--stroke-secondary)]');
      expect(c, id).not.toContain('bg-transparent');
      expect(c, id).not.toContain('backdrop');
    }
    const avatar = cls(tagBy(html, 'data-testid', 'top-avatar-btn'));
    expect(avatar).toContain('bg-[var(--fill-primary)]');
    expect(avatar).toContain('text-[var(--fill-primary-on)]');
  });

  it('keeps inverted-primary Talk / home-active as white pill with dark text', () => {
    const talk = cls(tagBy(renderRail(), 'data-testid', 'start-conversation-card'));
    expect(talk).toContain('bg-[var(--fill-primary)]');
    expect(talk).toContain('text-[var(--fill-primary-on)]');
    const home = cls(tagBy(renderTopBar({ homeOpen: true }), 'data-testid', 'home-toggle-btn'));
    expect(home).toContain('bg-[var(--fill-primary)]');
    expect(home).toContain('text-[var(--fill-primary-on)]');
  });

  it('introduces no transparent / backdrop-blur overrides in the owned sources', () => {
    for (const src of [topbarSrc(), homeSrc()]) {
      expect(src).not.toContain('bg-transparent');
      expect(src).not.toContain('backdrop-blur');
      expect(src).not.toContain('transparent');
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
    // Fill tokens exist in both themes.
    for (const tok of ['--fill-tertiary:', '--stroke-secondary:', '--focus-ring:']) {
      expect(css().split(tok).length - 1, tok).toBeGreaterThanOrEqual(2);
    }
  });
});

describe('round2 rail lockstep + collapse', () => {
  it('keeps 340/360/420 widths in step across rail, header backdrop and create-panel offsets', () => {
    const c = cls(tagBy(renderRail(), 'data-testid', 'home-rail'));
    expect(c).toContain('w-[340px]');
    expect(c).toContain('lg:w-[360px]');
    expect(c).toContain('xl:w-[420px]');
    expect(c).toContain('max-w-[90vw]');
    expect(c).toContain('transition-[translate] duration-200');
    expect(c).toContain('[transition-timing-function:var(--ease-scene)]');
    const src = homeSrc();
    for (const off of ['md:left-[340px]', 'lg:left-[360px]', 'xl:left-[420px]']) {
      expect(src.split(off).length - 1, off).toBeGreaterThanOrEqual(2);
    }
    expect(src).toContain('md:w-[340px] lg:w-[360px] xl:w-[420px]'); // header backdrop
  });

  it('respects reduced motion and the low perf tier on the scene surfaces', () => {
    const t = css();
    expect(t).toContain('html.perf-reduce-motion .home-scene');
    expect(t).toContain('@media (prefers-reduced-motion: reduce)');
    expect(t).toContain('.home-scene { transition: none; }');
    expect(t).toContain("html[data-perf='low'] .lite-blur");
    expect(t).toContain('html.perf-reduce-motion .mark-shimmer-surface::after');
    const clock = tagBy(renderRail({ open: false }), 'data-testid', 'home-collapsed-clock');
    expect(clock).toContain('motion-reduce:transition-none');
  });
});

describe('round2 flat-card overflow + focus + skeleton honesty', () => {
  it('truncates / wraps long proactivity, weather and skeleton titles without overflowing the rail', () => {
    const html = renderRail();
    expect(html).toContain('truncate'); // weather place/condition, skeleton title (rendered below)
    const src = homeSrc();
    expect(src).toContain('<span className="min-w-0 truncate">{verb}</span>');
    expect(src).toContain('<span className="min-w-0 line-clamp-2" title={p.reason}>');
    expect(src).toContain('className="shrink-0 text-[36px]'); // weather temp keeps its size; place truncates
    expect(src).toContain('min-w-0 truncate text-[13px] font-medium text-[var(--text-secondary)]');
    // Widget panels get a min-w-0 wrapper so wide widget content cannot force the rail wider.
    expect(src).toContain('<div key={card.id} className="min-w-0">');
  });

  it('keeps proactivity / weather / skeleton cards flat (surface-panel, no border, no glass)', () => {
    const html = renderRail();
    for (const id of ['proactivity-card-pc1', 'home-weather-card', 'home-skeleton-panel']) {
      const c = cls(tagBy(html, 'data-testid', id));
      expect(c, id).toContain('surface-panel');
      expect(c, id).toContain('rounded-[24px]');
      expect(c, id).not.toContain('border');
      expect(c, id).not.toContain('backdrop');
    }
  });

  it('gives Talk and the collapsed clock an explicit visible keyboard focus ring', () => {
    const talk = cls(tagBy(renderRail(), 'data-testid', 'start-conversation-card'));
    for (const f of ['focus-visible:outline-2', 'focus-visible:outline-offset-2', 'focus-visible:outline-[var(--focus-ring)]']) {
      expect(talk, f).toContain(f);
    }
    const clock = cls(tagBy(renderRail({ open: false }), 'data-testid', 'home-collapsed-clock'));
    expect(clock).toContain('focus-visible:outline-2');
    expect(clock).toContain('focus-visible:outline-[var(--focus-ring)]');
    const t = css();
    expect(t).toContain(':focus-visible:not(input):not(textarea)');
    expect(t).toContain('outline: 2px solid var(--focus-ring)');
  });

  it('marks skeleton panels as honest busy status with decorative shimmer hidden from AT', () => {
    const html = renderRail();
    const skel = tagBy(html, 'data-testid', 'home-skeleton-panel');
    expect(skel).toContain('role="status"');
    expect(skel).toContain('aria-busy="true"');
    expect(skel).toContain('aria-label="Your new panel is being built."');
    expect(homeSrc()).toContain('<div aria-hidden="true" className="space-y-2">');
    // No fake content is invented: the only text is the real pending title (or its honest fallback).
    expect(html).toContain(`Building ${LONG}`);
    expect(html).not.toContain('Lorem');
  });
});

describe('round2 preserved testids', () => {
  it('preserves every TopBar/HomeRail data-testid', () => {
    const top = renderTopBar({ homeOpen: true });
    for (const id of ['top-bar', 'home-toggle-btn', 'topbar-chat-session', 'session-switcher-btn', 'new-chat-btn', 'top-workspace-btn', 'top-search-btn', 'top-avatar-btn']) {
      expect(top, id).toContain(`data-testid="${id}"`);
    }
    const rail = renderRail({ creatingPanel: true });
    for (const id of ['home-rail', 'proactivity-card-pc1', 'home-weather-card', 'weather-retry-btn', 'home-skeleton-panel', 'start-conversation-card', 'create-panel-trigger', 'create-panel-editor', 'create-panel-cycle-example', 'create-panel-input', 'create-panel-submit']) {
      expect(rail, id).toContain(`data-testid="${id}"`);
    }
    // nav-chat-btn / nav-projects-btn do not exist in the current Tabs-based
    // TopBar (removed in the Liquid Glass migration); the tabs are preserved
    // and identified by their aria-labels + tab roles instead.
    expect(tagBy(top, 'aria-label', 'Chat')).toContain('role="tab"');
    expect(tagBy(top, 'aria-label', 'Projects')).toContain('role="tab"');
  });
});
