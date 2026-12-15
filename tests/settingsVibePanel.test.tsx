import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { SettingsView, normalizeVibeTraits, type SettingsSection } from '../src/components/SettingsView';
import type {
  BillingSummary,
  MemoryItem,
  UserPreferences,
  WalletCardData,
} from '@shared/types';

// Sprint run 2 B08: Settings -> Memory -> Dream & Notifications vibe panel.
// The inferred-style subsection sits below the switches, fetches traits
// defensively via (api as any).getVibeProfileSnapshot?.() (wired centrally by
// the orchestrator; absent here), renders label+level chips when present, and
// shows the honest empty state otherwise. Raw message/memory text must never
// reach this subsection. SSR cannot run effects or measure layout, so the
// present/absent fetch paths are asserted through renderToStaticMarkup, the
// exported normalizeVibeTraits parser (raw-field stripping), and source
// class/wiring assertions — the settingsPolish.test.tsx pattern.

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const settingsSrc = read('src/components/SettingsView.tsx');

const LONG_TOKEN = 'https://very-long-unbroken-value.example.com/' + 'segment'.repeat(24);
const RAW_CANARY = 'raw-message-canary-never-render-this';

const EMPTY_COPY =
  'Not enough chats yet — Mark infers style from your messages as you talk. Nothing is inferred while Vibe matching is off.';

const preferences: UserPreferences = {
  name: 'Ada Longname-Wrap',
  preferredHonorific: 'Mx.',
  email: 'ada@very-long-domain.example.com',
  phone: '',
  avatarText: 'A',
  location: LONG_TOKEN,
  lat: 0,
  lon: 0,
  theme: 'auto',
  wallpaperMode: 'twilight',
  grainOverlay: true,
  skySimHour: null,
  skySimWmoCode: null,
  skySimCloud: null,
  soulPrompt: 'Be terse.',
  activeProvider: 'mark-core',
  activeModel: 'gemini-4-hydrogen-low',
  apiKeys: {},
  dailyMemoryAutoExtract: true,
};

const billing: BillingSummary = {
  plan: 'pro',
  planLabel: 'mark pro',
  multiplier: '1x',
  usagePercent: 12,
  usedCredits: 120,
  totalCredits: 1000,
  resetsInDays: 3,
  resetsInHours: 4,
  autoTopup: false,
  priceMonthly: 20,
};

const wallet: WalletCardData = {
  id: 'wallet-1',
  last4: '4242',
  holderName: LONG_TOKEN,
  brand: 'Mark',
  balanceCents: 12345,
  monthlyLimitCents: 0,
  perTxnLimitCents: 0,
  cashbackRate: 0.02,
  isDefault: true,
  frozen: false,
  autoReload: false,
  transactions: [],
};

const memories: MemoryItem[] = [
  {
    id: 'mem-1',
    content: LONG_TOKEN,
    scope: 'personal',
    status: 'pending',
    source: 'test',
    sourceType: 'manual',
    confidence: 0.9,
    createdAt: '2026-12-01T00:00:00.000Z',
    kind: 'fact',
    pinned: false,
  },
];

const noop = async () => undefined;

function render(section: SettingsSection, prefs: UserPreferences = preferences) {
  return renderToStaticMarkup(
    <SettingsView
      section={section}
      onNavigate={() => undefined}
      onClose={() => undefined}
      preferences={prefs}
      billing={billing}
      wallet={wallet}
      connectors={[]}
      scheduledTasks={[]}
      memories={memories}
      onUpdatePreferences={noop}
      onSwitchPlan={noop}
      onToggleConnector={noop}
      onCreateScheduledTask={noop}
      onToggleScheduledTask={noop}
      onRunScheduledTask={async () => false}
      onUpdateWallet={noop}
      onTopupWallet={noop}
      onRedeemRewards={noop}
      onCreateMemory={noop}
      onUpdateMemory={noop}
      onDeleteMemory={noop}
    />,
  );
}

/** Spoken names of every rendered role=switch control. */
function controlLabels(html: string, role: string): string[] {
  const labels: string[] = [];
  const re = new RegExp('role="' + role + '"[^>]*aria-label="([^"]*)"', 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) labels.push(m[1]);
  return labels;
}

/** Rendered vibe subsection (from its testid up to the next panel). */
function vibeHtmlSlice(html: string): string {
  const start = html.indexOf('data-testid="vibe-inferred-section"');
  const end = html.indexOf('User Profile', start);
  return start >= 0 ? html.slice(start, end > start ? end : undefined) : '';
}

/** Source of the vibe subsection JSX plus the snapshot parser. */
function vibeSourceSlice(): string {
  const parserStart = settingsSrc.indexOf('export interface VibeTrait');
  const parserEnd = settingsSrc.indexOf('export const SettingsView');
  const jsxStart = settingsSrc.indexOf('data-testid="vibe-inferred-section"');
  const jsxEnd = settingsSrc.indexOf('User Profile', jsxStart);
  return settingsSrc.slice(parserStart, parserEnd) + '\n' + settingsSrc.slice(jsxStart, jsxEnd);
}

describe('Settings Memory vibe panel: switch stays, inferred subsection + empty state', () => {
  it('keeps the Dream & Notifications panel and the labelled Vibe matching switch', () => {
    const html = render('memory');
    expect(html).toContain('Dream &amp; Notifications');
    expect(html).toContain('data-testid="dream-last-run"');
    expect(controlLabels(html, 'switch')).toContain('Vibe matching');
    expect(controlLabels(html, 'switch')).toContain('Dream');
  });

  it('SSR (no snapshot wired yet) renders the section with the honest empty state', () => {
    const html = render('memory');
    expect(html).toContain('data-testid="vibe-inferred-section"');
    expect(html).toContain('What Mark has inferred');
    expect(html).toContain('data-testid="vibe-inferred-empty"');
    expect(html).toContain(EMPTY_COPY);
    // Traits-present branch is not taken on empty data.
    expect(html).not.toContain('data-testid="vibe-inferred-traits"');
  });

  it('subsection sits below the switches inside the Dream panel', () => {
    const html = render('memory');
    const vibeAt = html.indexOf('data-testid="vibe-inferred-section"');
    const browserAt = html.indexOf('aria-label="Browser notifications"');
    const profileAt = html.indexOf('User Profile');
    expect(vibeAt).toBeGreaterThan(browserAt);
    expect(vibeAt).toBeLessThan(profileAt);
  });

  it('offers Turn off and clear cached vibe with the honest recomputes-empty label', () => {
    const html = render('memory');
    expect(html).toContain('data-testid="vibe-clear-btn"');
    expect(html).toContain('Turn off and clear cached vibe');
    expect(html).toContain('Turning off stops inference; the cached vibe recomputes empty.');
  });
});

describe('Settings Memory vibe panel: wiring stays defensive and existing', () => {
  it('fetches via the optional snapshot call only, inside the memory effect', () => {
    expect(settingsSrc).toContain('(api as any).getVibeProfileSnapshot?.()');
    expect(settingsSrc).toContain('void loadVibeTraits(() => active)');
    expect(settingsSrc).toContain('label="Vibe matching"');
  });

  it('forget affordance calls the existing autonomy settings endpoint with vibeEnabled:false', () => {
    expect(settingsSrc).toContain('api.updateAutonomySettings({ vibeEnabled: false })');
    expect(settingsSrc).toContain("'Vibe matching off'");
    expect(vibeSourceSlice()).toContain('setVibeTraits([])');
  });

  it('turning Vibe matching off via the switch also clears shown traits', () => {
    const switchBlock = settingsSrc.slice(settingsSrc.indexOf('label="Vibe matching"') - 700, settingsSrc.indexOf('label="Vibe matching"'));
    expect(switchBlock).toContain('api.updateAutonomySettings({ vibeEnabled: next })');
    expect(switchBlock).toContain('setVibeTraits([])');
  });
});

describe('Settings Memory vibe panel: never renders raw message/memory text', () => {
  it('rendered vibe slice contains no memory content or long raw values', () => {
    const slice = vibeHtmlSlice(render('memory'));
    expect(slice.length).toBeGreaterThan(0);
    expect(slice).not.toContain(LONG_TOKEN);
    expect(slice).not.toContain(RAW_CANARY);
  });

  it('parser + JSX only ever read label/level-style fields', () => {
    const slice = vibeSourceSlice();
    expect(slice).not.toMatch(/\.(samples|sample|evidence|excerpt|statement|content|summary|memory|messages)\b/);
    const traitFields = [...slice.matchAll(/\{trait\.(\w+)\}/g)].map((m) => m[1]);
    expect(traitFields.length).toBeGreaterThan(0);
    expect([...new Set(traitFields)].sort()).toEqual(['label', 'level']);
  });

  it('normalizeVibeTraits strips raw fields smuggled alongside traits', () => {
    const out = normalizeVibeTraits({
      traits: [
        {
          label: 'Brevity',
          level: 'high',
          samples: [RAW_CANARY],
          evidence: RAW_CANARY,
          excerpt: RAW_CANARY,
          statement: RAW_CANARY,
          content: RAW_CANARY,
          summary: RAW_CANARY,
        },
      ],
    });
    expect(out).toEqual([{ label: 'Brevity', level: 'high' }]);
    expect(JSON.stringify(out)).not.toContain(RAW_CANARY);
  });
});

describe('normalizeVibeTraits: snapshot shapes and empty/error honesty', () => {
  it('passes through label+level traits and prettifies key-only traits', () => {
    expect(normalizeVibeTraits({ traits: [{ label: 'Directness', level: 'moderate' }] })).toEqual([
      { label: 'Directness', level: 'moderate' },
    ]);
    expect(normalizeVibeTraits({ traits: [{ key: 'emojiTolerance', level: 'low' }] })).toEqual([
      { label: 'Emoji tolerance', level: 'low' },
    ]);
    expect(normalizeVibeTraits([{ label: 'Humour', level: 'high' }])).toEqual([{ label: 'Humour', level: 'high' }]);
    expect(normalizeVibeTraits({ traits: ['Brevity: high'] })).toEqual([{ label: 'Brevity', level: 'high' }]);
  });

  it('reads a nested profile labels map and numeric scores with evidence', () => {
    expect(
      normalizeVibeTraits({ profile: { confidence: 0.8, labels: { formality: 'low', technicalDepth: 'high' } } }),
    ).toEqual([
      { label: 'Formality', level: 'low' },
      { label: 'Technical depth', level: 'high' },
    ]);
    expect(normalizeVibeTraits({ confidence: 0.7, brevity: 0.9, formality: 0.1 })).toEqual([
      { label: 'Formality', level: 'very low' },
      { label: 'Brevity', level: 'very high' },
    ]);
  });

  it('returns [] for absent, empty, no-evidence and malformed shapes', () => {
    for (const bad of [undefined, null, {}, { traits: [] }, 'nope', 42, { traits: [{ label: 'x' }] }]) {
      expect(normalizeVibeTraits(bad)).toEqual([]);
    }
    // Untouched empty profile: confidence 0 must not render 'moderate' chips.
    expect(normalizeVibeTraits({ confidence: 0, labels: { formality: 'moderate' }, brevity: 0.5 })).toEqual([]);
  });
});

describe('Settings Memory vibe panel: 320px, geometry and theming classes', () => {
  it('vibe subsection wraps/truncates instead of overflowing at 320px (no w-72)', () => {
    const slice = vibeSourceSlice();
    expect(slice).toContain('min-w-0');
    expect(slice).toContain('flex-wrap');
    expect(slice).toContain('max-w-full');
    expect(slice).toContain('break-words');
    expect(slice).toContain('truncate');
    expect(slice).not.toContain('w-72');
    expect(vibeHtmlSlice(render('memory'))).not.toContain('w-72');
  });

  it('keeps 548px settings column / 56px rows geometry untouched', () => {
    expect(settingsSrc).toContain("section === 'hub' ? 'max-w-[548px]' : 'max-w-[620px]'");
    const row = settingsSrc.slice(settingsSrc.indexOf('const SettingsRow'), settingsSrc.indexOf('const ConnectorBrandIcon'));
    expect(row).toContain('min-h-14');
  });

  it('chips/buttons are token-driven only (both themes, no fixed fills)', () => {
    const slice = vibeSourceSlice();
    expect(slice).toContain('bg-[var(--fill-tertiary)]');
    expect(slice).toContain('ring-[var(--stroke-secondary)]');
    expect(slice).toContain('text-[var(--text-primary)]');
    expect(slice).toContain('text-[var(--text-secondary)]');
    expect(slice).not.toMatch(/bg-white|bg-black|text-black|#[0-9a-fA-F]{3,8}\b/);
  });
});
