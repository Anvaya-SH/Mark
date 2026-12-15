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

// Mark measured contracts (docs/premium-polish-goal.md items 3-4, AGENTS.md):
// 48px circles, tab-pill wipe on the 200ms scene clock, rail 420px at xl
// (340/360 below), flat cards, tap targets >=44px at every width.

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const topbarSrc = () => read('src/components/TopBar.tsx');
const homeSrc = () => read('src/components/HomeRail.tsx');
const css = () => read('src/styles/tokens.css');

function tagBy(html: string, attr: string, value: string): string {
  const m = html.match(new RegExp(`<[^>]*${attr}="${value}"[^>]*>`));
  if (!m) throw new Error(`no tag with ${attr}=${value}`);
  return m[0];
}
const cls = (tag: string) => tag.match(/class="([^"]*)"/)?.[1] ?? '';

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
        sentence: 'Your calendar conflicts with the flight.',
        task: 'fix calendar',
        reason: 'Detected a conflict',
        matter: 'calendar',
        buttons: [{ type: 'task', label: 'Fix', sentence: 'Fixing it.', task: 'fix it' }],
      },
    },
  ],
  weather: {
    kind: 'weather', place: 'Palo Alto', tempC: 21, condition: 'Clear', feelsLikeC: 20,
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
      pendingPanelSkeletons={[{ id: 'sk1', title: 'Building panel' }]}
      onCancelSkeleton={noop}
      {...over}
    />,
  );
}

describe('TopBar 48px circles + tap floor', () => {
  const html = renderTopBar();
  const circles = ['home-toggle-btn', 'session-switcher-btn', 'new-chat-btn', 'top-workspace-btn', 'top-search-btn', 'top-avatar-btn'];

  it('renders every circle at 48px (w-12/h-12)', () => {
    for (const id of circles) {
      const c = cls(tagBy(html, 'data-testid', id));
      expect(c, id).toContain('w-12');
      expect(c, id).toContain('h-12');
    }
  });

  it('keeps >=44px targets on phones where tokens.css shrinks buttons to 40px (<375px)', () => {
    expect(topbarSrc()).toContain("const TAP44_SMALL = 'max-[480px]:min-w-11 max-[480px]:min-h-11';");
    for (const id of circles) {
      const c = cls(tagBy(html, 'data-testid', id));
      expect(c, id).toContain('max-[480px]:min-w-11');
      expect(c, id).toContain('max-[480px]:min-h-11');
    }
    // Worst case 320px: six controls (incl. workspace) at the 44px floor,
    // 4px gaps under 375px, 8px header padding per side.
    expect(6 * 44 + 5 * 4 + 2 * 8).toBeLessThanOrEqual(320);
    // At >=375px the 48px size applies and fits a 360px phone row.
    expect(6 * 48 + 5 * 8 + 2 * 8).toBeLessThanOrEqual(360);
  });

  it('gives session menu rows a 44px minimum height', () => {
    expect(topbarSrc()).toContain('!h-auto min-h-11');
  });
});

describe('TopBar tab pill + phone positioning', () => {
  it('wipes on the shared 200ms scene clock', () => {
    expect(sceneTransition()).toEqual({ duration: 0.2, ease: EASE_SCENE });
    const fields = read('src/components/ui/fields.tsx');
    expect(fields).toContain('transition={sceneTransition()}');
    // lg tabs: 44px items in a padded 48px container (Mark measured tab geometry).
    expect(fields).toContain("lg: { outer: 'p-1 gap-1', item: 'h-11 px-5 text-[15px]' }");
    expect(topbarSrc()).toContain('transition-[left] duration-200');
    expect(topbarSrc()).toContain('[transition-timing-function:var(--ease-scene)]');
    expect(topbarSrc()).toContain('home-scene');
  });

  it('centers tabs on a second row at phone widths for every tab (no first-row overlap)', () => {
    const src = topbarSrc();
    expect(src).toContain('top-14 sm:top-0 left-1/2');
    expect(src).toContain('top-14 md:top-0');
    expect(src).not.toContain('sm:absolute sm:top-0 sm:-translate-x-1/2');
    // Rail content clears the two-row phone header (tabs bottom ~118px).
    expect(homeSrc()).toContain('pt-[136px]');
  });

  it('marks the active tab and labels the tablist', () => {
    const chat = renderTopBar({ activeTab: 'chat' });
    expect(chat).toContain('role="tablist" aria-label="Primary views"');
    expect(tagBy(chat, 'aria-label', 'Chat')).toContain('aria-selected="true"');
    expect(tagBy(chat, 'aria-label', 'Projects')).toContain('aria-selected="false"');
    const projects = renderTopBar({ activeTab: 'projects' });
    expect(tagBy(projects, 'aria-label', 'Projects')).toContain('aria-selected="true"');
  });
});

describe('TopBar a11y labels', () => {
  it('labels home toggle with expanded state', () => {
    const closed = renderTopBar({ homeOpen: false });
    expect(tagBy(closed, 'data-testid', 'home-toggle-btn')).toContain('aria-label="Open Home"');
    expect(tagBy(closed, 'data-testid', 'home-toggle-btn')).toContain('aria-expanded="false"');
    const open = renderTopBar({ homeOpen: true });
    expect(tagBy(open, 'data-testid', 'home-toggle-btn')).toContain('aria-label="Collapse Home"');
    expect(tagBy(open, 'data-testid', 'home-toggle-btn')).toContain('aria-expanded="true"');
  });

  it('labels session switcher, new chat, workspace, search and avatar', () => {
    const html = renderTopBar();
    const switcher = tagBy(html, 'data-testid', 'session-switcher-btn');
    expect(switcher).toContain('aria-label="Switch chat: Trip Plan"');
    expect(switcher).toContain('aria-haspopup="menu"');
    expect(tagBy(html, 'data-testid', 'new-chat-btn')).toContain('aria-label="New Chat"');
    expect(tagBy(html, 'data-testid', 'top-workspace-btn')).toContain('aria-label="Open Sovereign Terminal &amp; Browser"');
    expect(tagBy(html, 'data-testid', 'top-search-btn')).toContain('aria-label="Search"');
    expect(tagBy(html, 'data-testid', 'top-avatar-btn')).toContain('aria-label="Open Settings"');
  });
});

describe('HomeRail geometry + collapse lockstep', () => {
  it('uses 340/360/420px rail widths with a 90vw phone cap', () => {
    const c = cls(tagBy(renderRail(), 'data-testid', 'home-rail'));
    expect(c).toContain('w-[340px]');
    expect(c).toContain('lg:w-[360px]');
    expect(c).toContain('xl:w-[420px]');
    expect(c).toContain('max-w-[90vw]');
  });

  it('keeps create-panel offsets in step with the rail widths', () => {
    const src = homeSrc();
    for (const off of ['md:left-[340px]', 'lg:left-[360px]', 'xl:left-[420px]']) {
      expect(src.split(off).length - 1).toBeGreaterThanOrEqual(2);
    }
  });

  it('collapses on the 200ms scene clock and respects reduced motion', () => {
    const open = cls(tagBy(renderRail(), 'data-testid', 'home-rail'));
    expect(open).toContain('transition-[translate] duration-200');
    expect(open).toContain('[transition-timing-function:var(--ease-scene)]');
    expect(open).toContain('home-scene');
    expect(open).toContain('translate-x-0');
    const closed = renderRail({ open: false });
    expect(closed).toContain('-translate-x-full');
    expect(closed).not.toContain('data-testid="home-rail"');
    const src = homeSrc();
    expect(src.split('reduced ? { duration: 0 } : sceneTransition()').length - 1).toBeGreaterThanOrEqual(2);
    const t = css();
    expect(t).toContain('html.perf-reduce-motion .home-scene');
    expect(t).toContain('@media (prefers-reduced-motion: reduce)');
    expect(t).toContain('.home-scene { transition: none; }');
  });

  it('shows the collapsed clock only at >=960px with a labelled keyboard target', () => {
    const src = homeSrc();
    expect(src).toContain('hidden min-[960px]:flex');
    const clock = tagBy(renderRail({ open: false }), 'data-testid', 'home-collapsed-clock');
    expect(clock).toContain('role="button"');
    expect(clock).toContain('aria-label="Open Home"');
    expect(clock).toContain('tabindex="0"');
    expect(clock).toContain('motion-reduce:transition-none');
  });
});

describe('HomeRail flat cards + tap targets', () => {
  const html = renderRail();

  it('renders proactivity, weather and skeleton cards flat (surface-panel, no border/glass)', () => {
    for (const id of ['proactivity-card-pc1', 'home-weather-card', 'home-skeleton-panel']) {
      const c = cls(tagBy(html, 'data-testid', id));
      expect(c, id).toContain('surface-panel');
      expect(c, id).toContain('rounded-[24px]');
      expect(c, id).not.toContain('border');
      expect(c, id).not.toContain('backdrop');
    }
    expect(homeSrc()).not.toContain('backdrop-blur');
    expect(css()).toContain('.surface-panel');
  });

  it('gives every rail glyph button a >=44px target', () => {
    expect(homeSrc()).not.toContain('w-8');
    for (const label of ['Dismiss card', 'Refresh location', 'Cancel panel build']) {
      const c = cls(tagBy(html, 'aria-label', label));
      expect(c, label).toContain('min-w-11');
      expect(c, label).toContain('min-h-11');
    }
  });

  it('gives the proactivity chip and Talk button 44px height', () => {
    expect(homeSrc()).toContain('min-h-11 max-w-[45%]');
    expect(cls(tagBy(html, 'data-testid', 'start-conversation-card'))).toContain('min-h-11');
  });

  it('keeps create-panel controls at 48px', () => {
    const creating = renderRail({ creatingPanel: true });
    expect(cls(tagBy(html, 'data-testid', 'create-panel-trigger'))).toContain('h-12');
    expect(cls(tagBy(creating, 'data-testid', 'create-panel-cycle-example'))).toContain('h-12');
    expect(cls(tagBy(creating, 'data-testid', 'create-panel-cycle-example'))).toContain('w-12');
    expect(cls(tagBy(creating, 'data-testid', 'create-panel-submit'))).toContain('h-12');
    expect(cls(tagBy(creating, 'data-testid', 'create-panel-submit'))).toContain('w-12');
  });
});

describe('HomeRail a11y + themes', () => {
  it('labels the rail, weather region and panel editor', () => {
    const html = renderRail();
    expect(html).toContain('aria-label="Home"');
    expect(tagBy(html, 'data-testid', 'home-weather-card')).toContain('aria-label="Weather"');
    const creating = renderRail({ creatingPanel: true });
    expect(tagBy(creating, 'data-testid', 'create-panel-input')).toContain('aria-label="New panel prompt"');
    expect(tagBy(creating, 'data-testid', 'create-panel-submit')).toContain('aria-label="Create panel"');
    expect(tagBy(creating, 'data-testid', 'create-panel-cycle-example')).toContain('aria-label="Cycle example panel prompt"');
  });

  it('uses theme tokens only (no hard-coded colors) and keeps the scrim in both themes', () => {
    for (const src of [topbarSrc(), homeSrc()]) {
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
    expect(homeSrc()).toContain('bg-[var(--rail-scrim)]');
    expect(css().split('--rail-scrim:').length - 1).toBeGreaterThanOrEqual(2);
    expect(css()).toContain("html[data-perf='low'] .lite-blur");
  });
});