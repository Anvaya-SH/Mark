import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { SettingsView, type SettingsSection } from '../src/components/SettingsView';
import type {
  BillingSummary,
  ConnectorItem,
  MemoryItem,
  ScheduledTaskItem,
  UserPreferences,
  WalletCardData,
} from '@shared/types';

// Checklist item 8 (docs/premium-polish-goal.md): Settings hub + sections —
// 548px column, 56px rows, long fields/switches usable at 390px without
// shrinking controls, no horizontal overflow from long values/URLs, visible
// keyboard focus, a spoken label on every switch, Dream & Notifications
// panel intact, both themes (token-driven colours only).
//
// Layout cannot be measured in the node SSR harness, so 390px behaviour is
// asserted through the classes that guarantee it: full-width/flex inputs
// (fields.Input otherwise falls back to a fixed w-72 that overflows grid
// cells), min-w-0 + truncate/break-words on every user-value render path,
// and shrink-0 on the controls beside them.

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const settingsSrc = read('src/components/SettingsView.tsx');
const tokensSrc = read('src/styles/tokens.css');

const LONG_TOKEN = 'https://very-long-unbroken-value.example.com/' + 'segment'.repeat(24);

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
  transactions: [
    {
      id: 'tx-1',
      merchant: LONG_TOKEN,
      amountCents: 500,
      status: 'settled',
      date: '2026-12-01T00:00:00.000Z',
      cashbackCents: 10,
    },
  ],
};

const connectors: ConnectorItem[] = [
  {
    id: 'long-connector',
    name: LONG_TOKEN,
    category: 'Workspace',
    description: LONG_TOKEN,
    domain: 'very-long-domain.example.com',
    color: '#3291FF',
    connected: true,
    accountLabel: LONG_TOKEN,
    capabilities: [],
  },
  {
    id: 'suggested-one',
    name: 'Suggested One',
    category: 'Media',
    description: LONG_TOKEN,
    domain: 'example.com',
    color: '#10b981',
    connected: false,
    capabilities: [],
  },
];

const scheduledTasks: ScheduledTaskItem[] = [
  {
    id: 'task-1',
    name: LONG_TOKEN,
    prompt: LONG_TOKEN,
    scheduleDescribe: LONG_TOKEN,
    cronOrInterval: 'daily',
    enabled: true,
    nextRunAt: '2026-12-15T09:00:00.000Z',
    runs: [],
  },
];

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
      connectors={connectors}
      scheduledTasks={scheduledTasks}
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

/** Spoken names of every rendered role=switch / role=checkbox control. */
function controlLabels(html: string, role: string): string[] {
  const labels: string[] = [];
  const re = new RegExp('role="' + role + '"[^>]*aria-label="([^"]*)"', 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) labels.push(m[1]);
  return labels;
}

describe('settings geometry: 548px column, 56px rows (Mark measured)', () => {
  it('hub column is exactly 548px and dense sections stay capped', () => {
    expect(settingsSrc).toContain("section === 'hub' ? 'max-w-[548px]' : 'max-w-[620px]'");
    expect(render('hub')).toContain('max-w-[548px]');
  });

  it('hub rows are 56px tall with 20px side padding', () => {
    const row = settingsSrc.slice(settingsSrc.indexOf('const SettingsRow'), settingsSrc.indexOf('const ConnectorBrandIcon'));
    expect(row).toContain('min-h-14'); // 56px row floor
    expect(row).toContain('px-5'); // 20px side inset
    expect(row).toContain('py-2');
    // Theme appearance rows carry the same 56px measure explicitly.
    expect(settingsSrc).toContain('flex h-[56px] w-full items-center justify-between px-4');
  });

  it('hub rows are keyboard-focusable and truncate long dynamic subtitles', () => {
    const html = render('hub');
    expect(html).toContain('tabindex="0"');
    // Long location (subtitle) truncates with the full value kept in title.
    expect(html).toContain('truncate');
    expect(html).toContain('title="' + LONG_TOKEN + '"');
  });
});

describe('every switch/checkbox has a spoken label', () => {
  it('theme section: grain switch and each appearance checkbox are named', () => {
    const html = render('theme');
    expect(controlLabels(html, 'switch')).toEqual(['Backdrop and granular finish']);
    expect(controlLabels(html, 'checkbox')).toEqual([
      'Appearance: Auto',
      'Appearance: System',
      'Appearance: Dark',
      'Appearance: Light',
    ]);
  });

  it('scheduled tasks: each switch names its task, not just On/Paused', () => {
    const html = render('scheduled-tasks');
    expect(controlLabels(html, 'switch')).toEqual(['Scheduled task ' + LONG_TOKEN + ': On']);
  });

  it('memory section: Dream, Sound, Browser notifications and Auto are each named', () => {
    const html = render('memory');
    const labels = controlLabels(html, 'switch');
    expect(labels).toContain('Auto-extract memories automatically');
    expect(labels).toContain('Dream');
    expect(labels).toContain('Sound');
    expect(labels).toContain('Browser notifications');
    expect(labels.every((l) => l.length > 0)).toBe(true);
  });

  it('no empty label switches remain in source (full-access/host included)', () => {
    expect(settingsSrc).not.toContain('label=""');
    expect(settingsSrc).toContain('aria-label="Full access"');
    expect(settingsSrc).toContain('aria-label="Host control"');
    expect(settingsSrc).toContain('aria-label="Backdrop and granular finish"');
  });
});

describe('Dream & Notifications panel stays working', () => {
  it('renders the panel, last-run receipt, run action and three switches', () => {
    const html = render('memory');
    expect(html).toContain('Dream &amp; Notifications');
    expect(html).toContain('data-testid="dream-last-run"');
    expect(html).toContain('data-testid="run-dream-btn"');
    expect(html).toContain('Run Dream Now');
    expect(html).toContain('aria-checked="true"'); // Dream defaults on
  });

  it('wiring is unchanged: dream run, autonomy toggle, sound + browser prefs', () => {
    expect(settingsSrc).toContain('api.runDreamNow()');
    expect(settingsSrc).toContain('api.updateAutonomySettings({ dream: { enabled: next } })');
    expect(settingsSrc).toContain('api.updateAutonomySettings({ vibeEnabled: next })');
    expect(settingsSrc).toContain('label="Vibe matching"');
    expect(settingsSrc).toContain('saveNotifyPrefs({ sound: next })');
    expect(settingsSrc).toContain('saveNotifyPrefs({ browser: false })');
    expect(settingsSrc).toContain('requestBrowserNotificationPermission()');
    expect(settingsSrc).toContain("'Dream enabled'");
    expect(settingsSrc).toContain("'Dream paused'");
  });
});

describe('long fields stay usable at 390px (no fixed w-72 fallbacks, no shrunk controls)', () => {
  it('every Input in SettingsView carries an explicit width class', () => {
    const blocks = settingsSrc.match(/<Input[\s\S]*?\/>/g) ?? [];
    expect(blocks.length).toBeGreaterThanOrEqual(20);
    for (const block of blocks) {
      expect(/className="[^"]*(w-full|flex-1|w-48)[^"]*"/.test(block)).toBe(true);
    }
  });

  it('profile, scheduled-task and wallet forms render full-width inputs, never w-72', () => {
    for (const section of ['profile', 'scheduled-tasks', 'wallet', 'connected-accounts'] as const) {
      expect(render(section)).not.toContain('w-72');
    }
    const profile = render('profile');
    expect(profile).toContain('aria-label="Display Name"');
    expect(profile).toContain('w-full');
  });

  it('paired controls keep their size: flex-1 inputs sit beside shrink-0 buttons', () => {
    expect(settingsSrc).toContain('className="flex-1"');
    // Vault save row: input flexes, Save button never shrinks.
    const vaultForm = settingsSrc.slice(settingsSrc.indexOf('data-testid="vault-add-form"'));
    expect(vaultForm).toContain('className="flex-1"');
    expect(vaultForm).toContain('shrink-0');
  });
});

describe('no horizontal overflow from long values/URLs', () => {
  it('scheduled-task and memory rows wrap long unbroken values beside their controls', () => {
    const taskRow = settingsSrc.slice(settingsSrc.indexOf('{t.name}') - 300, settingsSrc.indexOf('{t.name}') + 600);
    expect(taskRow).toContain('min-w-0');
    expect(taskRow).toContain('break-words');
    expect(settingsSrc).toContain('break-words text-[13.5px] text-[var(--text-primary)]">{m.content}');
    const scheduled = render('scheduled-tasks');
    expect(scheduled).toContain(LONG_TOKEN);
    expect(scheduled).toContain('break-words');
  });

  it('connector rows truncate long names/accounts and keep chips + buttons fixed', () => {
    const html = render('connected-accounts');
    expect(html).toContain('connector-row-long-connector');
    expect(html).toContain('truncate');
    expect(settingsSrc).toContain('min-w-0 truncate text-[14px] font-medium text-[var(--text-primary)]">{c.name}</span>');
    expect(settingsSrc).toContain('onToggleConnector(c.id, false)');
    const connectedRow = settingsSrc.slice(settingsSrc.indexOf('connector-row-${c.id}'));
    expect(connectedRow).toContain('className="shrink-0"');
  });

  it('vault secret rows truncate handle/domain/login and pin the masked value', () => {
    expect(settingsSrc).toContain('min-w-0 truncate font-mono text-[10.5px] text-[var(--text-tertiary)]">{sec.handle}</span>');
    expect(settingsSrc).toContain('min-w-0 truncate">{sec.domain} ·</span>');
    expect(settingsSrc).toContain('min-w-0 truncate font-mono">{sec.maskedLoginId} ·</span>');
    expect(settingsSrc).toContain('shrink-0 font-mono">{sec.maskedValue}</span>');
  });

  it('wallet card + transactions wrap/truncate long holder and merchant names', () => {
    expect(settingsSrc).toContain('min-w-0 truncate font-medium uppercase text-white/80">{wallet.holderName}</span>');
    expect(settingsSrc).toContain('break-words font-medium text-[var(--text-primary)]">{tx.merchant}</div>');
    expect(settingsSrc).toContain('shrink-0 text-right font-medium tabular-nums');
  });

  it('recall results, profile dossier, errors and VM output wrap long tokens', () => {
    expect(settingsSrc).toContain('min-w-0 break-words text-[var(--text-primary)]">{m.content.slice(0, 260)}</span>');
    expect(settingsSrc).toContain('<li key={i} className="break-words">{b}</li>');
    expect(settingsSrc).toContain('break-words text-[13px] leading-snug');
    expect(settingsSrc).toContain('break-words rounded-xl bg-rose-500/15');
    expect(settingsSrc).toContain('whitespace-pre-wrap [overflow-wrap:anywhere]');
    expect(settingsSrc).toContain('min-w-0 truncate font-mono font-medium text-[var(--text-primary)]">{log.action}</span>');
  });
});

describe('focus visibility + theming', () => {
  it('soul textarea is labelled and draws a visible focus border (200ms scene clock)', () => {
    const html = render('soul');
    expect(html).toContain('aria-label="Mark Soul and Instructions"');
    expect(settingsSrc).toContain('focus-visible:border-[var(--stroke-composer)]');
    expect(settingsSrc).toContain('transition-colors duration-200');
  });

  it('rows/cards rely on the shared focus-visible ring for non-text controls', () => {
    expect(tokensSrc).toContain(':focus-visible:not(input):not(textarea)');
    expect(tokensSrc).toContain('outline: 2px solid var(--focus-ring)');
  });

  it('changed paths are token-driven so both themes hold (no fixed light/dark fills)', () => {
    const row = settingsSrc.slice(settingsSrc.indexOf('const SettingsRow'), settingsSrc.indexOf('const ConnectorBrandIcon'));
    expect(row).not.toMatch(/bg-white|bg-black|text-black|#fff/);
    expect(row).toContain('var(--text-primary)');
    expect(row).toContain('var(--hover-wash)');
    // --text-primary is defined for light (:root) and dark themes.
    expect(tokensSrc.match(/--text-primary:/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(tokensSrc).toContain('[data-theme="dark"]');
  });
});