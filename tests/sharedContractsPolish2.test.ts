import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { orderAmountCents } from '../shared/order.ts';
import { panelIconPath, validPanelPath } from '../shared/panelIcon.ts';
import {
  WALLPAPER_MODES,
  WALLPAPER_FRAME_SOURCE,
  WALLPAPER_HOST_TARGET,
  type WallpaperFrameMessage,
  type WallpaperHostMessage,
} from '../shared/wallpaper.ts';
import {
  TOOL_RUN_TOOLS,
  type BillingSummary,
  type MessagePresentation,
  type OrderSummaryData,
} from '../shared/types.ts';

// Round-2 shared-contract audit: drift between declared shared/* types and
// the runtime payloads/literals their consumers actually produce or post
// (model-authored card JSON, stored billing rows, the sky.html frame wire).

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('orderAmountCents parsing edges', () => {
  const orderWith = (figure: unknown) =>
    ({ total: { label: 'Total', figure } }) as unknown as OrderSummaryData;

  it('reads unambiguous USD figures (commas, currency prefix, short cents) to cents', () => {
    const valid: Array<[unknown, number]> = [
      ['$.99', 99],
      ['.99', 99],
      ['$0.01', 1],
      ['$.5', 50],
      ['$12.3', 1230],
      ['12.03', 1203],
      ['12', 1200],
      ['0007.05', 705],
      ['$1,234.56', 123456],
      ['1,000.00', 100000],
      ['$1,000,000.00', 100000000],
      ['12,345.67', 1234567],
      ['USD 5.00', 500],
      ['usd5', 500],
      ['USD12.00', 1200],
      ['$ 12.00', 1200],
      ['  $8.25  ', 825],
    ];
    for (const [figure, cents] of valid) {
      expect(orderAmountCents(orderWith(figure)), String(figure)).toBe(cents);
    }
  });

  it('returns null (never NaN or 0) for garbage, ranges, negatives and other currencies', () => {
    const garbage: unknown[] = [
      '', ' ', 'abc', 'NaN', 'Infinity', '$', 'USD', '.',
      '-5.00', '$-5', '-$5', '+12.00', '--5', '12.00-',
      '12.345', '12.', '1e3', '0x10',
      '12,34', '1,23,456', '1234,567.89',
      '$12-$15', '12-15', '$12.00-$15.00',
      '£12.00', '€12.00', '5 EUR', 'US$5',
      'USD $12.00', '$12.00 USD', '12.00 USD', '12 USD',
      '$0.00', '0.00', '0', '99999999999999999', '99999999999999999999999',
      12.99, 0, null, undefined, {}, [], true,
    ];
    for (const figure of garbage) {
      const result = orderAmountCents(orderWith(figure));
      expect(result, String(figure)).toBeNull();
    }
  });

  it('is null-safe for missing order/total shapes', () => {
    expect(orderAmountCents(null)).toBeNull();
    expect(orderAmountCents(undefined)).toBeNull();
    expect(orderAmountCents({} as unknown as OrderSummaryData)).toBeNull();
    expect(orderAmountCents({ total: null } as unknown as OrderSummaryData)).toBeNull();
    expect(orderAmountCents({ total: {} } as unknown as OrderSummaryData)).toBeNull();
    expect(orderAmountCents(orderWith(undefined))).toBeNull();
  });

  it('only ever yields null or a positive safe integer', () => {
    for (const figure of ['$.99', '$0.00', 'garbage', '-1', '1,000.00', '99999999999999999', '12.5', '']) {
      const result = orderAmountCents(orderWith(figure));
      expect(result === null || (Number.isSafeInteger(result) && result > 0), figure).toBe(true);
    }
  });
});

describe('panelIcon precedence', () => {
  it('keeps strong symbols authoritative over any title topic', () => {
    for (const symbol of ['drop', 'flame', 'github', 'cart', 'clock', 'checklist', 'target']) {
      expect(panelIconPath('Birthday cake', symbol), symbol).toBe(panelIconPath('Overview', symbol));
      expect(panelIconPath('Workout streak', symbol), symbol).toBe(panelIconPath('Overview', symbol));
    }
    expect(panelIconPath('Reading list', 'flame')).toBe(panelIconPath('Workout streak'));
    expect(panelIconPath('Daily timer', 'DROP')).toBe(panelIconPath('Drink water'));
  });

  it('normalises strong-symbol case and padding', () => {
    expect(panelIconPath('x', ' Cart ')).toBe(panelIconPath('Shopping'));
    expect(panelIconPath('x', 'GITHUB')).toBe(panelIconPath('Overview', 'github'));
    expect(panelIconPath('x', 'Flame')).toBe(panelIconPath('Workout streak'));
  });

  it('lets a topic-named symbol beat title substrings, unlike weak spark', () => {
    // Before the fix the combined title+symbol scan let generic title
    // substrings (plan/cart) beat the explicitly chosen symbol.
    expect(panelIconPath('Workout plan today', 'heart')).toBe(panelIconPath('Heart health'));
    expect(panelIconPath('Cartoon sketches', 'music')).toBe(panelIconPath('Music playlist'));
    expect(panelIconPath('Email inbox', 'music')).toBe(panelIconPath('Music playlist'));
    expect(panelIconPath('Overview', 'heart')).toBe(panelIconPath('Heart health'));
    // 'spark' stays the weak generic default (round-1 contract).
    expect(panelIconPath('Birthday', 'spark')).toBe(panelIconPath('Birthday'));
    expect(panelIconPath('Workout plan', 'spark')).toBe(panelIconPath('Workout streak'));
    expect(panelIconPath('Overview', 'spark')).toBe(panelIconPath('Overview', 'sparkles'));
    expect(panelIconPath('Overview', 'spark')).not.toBe(panelIconPath('Overview'));
  });

  it('prefers specific topics over generic plan/time/checklist substrings', () => {
    expect(panelIconPath('Flight plan')).toBe(panelIconPath('Flight to Paris'));
    expect(panelIconPath('Workout plan')).toBe(panelIconPath('Workout streak'));
    expect(panelIconPath('Meal plan')).toBe(panelIconPath('Coffee orders'));
    expect(panelIconPath('Budget plan')).toBe(panelIconPath('Wallet balance'));
    expect(panelIconPath('Shopping tasks')).toBe(panelIconPath('Groceries'));
    expect(panelIconPath('Time travel journal')).toBe(panelIconPath('Flight to Paris'));
    expect(panelIconPath('Travel checklist')).toBe(panelIconPath('Flight to Paris'));
    // Word-boundary fixes: 'planet' is not a plan, 'cartography' is not a cart.
    expect(panelIconPath('Planet watch')).not.toBe(panelIconPath('Tasks'));
    expect(panelIconPath('Cartography tools')).not.toBe(panelIconPath('Groceries'));
  });

  it('maps github as a topic, not only as an exact strong symbol', () => {
    expect(panelIconPath('GitHub repos')).toBe(panelIconPath('Overview', 'github'));
    expect(panelIconPath('Overview', 'github-actions')).toBe(panelIconPath('Overview', 'github'));
  });

  it('keeps the round-1 topic drawings and generic fallbacks stable', () => {
    expect(panelIconPath('Birthday')).toContain('M3 20h18');
    expect(panelIconPath('Drink water')).toBe('M12 2C10 6 5 10 5 14a7 7 0 0 0 14 0c0-4-5-8-7-12ZM9 14q0 3 3 3');
    expect(panelIconPath('Reading list')).toContain('M12 6Q8 3 2 5v14');
    expect(panelIconPath('Reading plan')).toContain('M12 6Q8 3 2 5v14');
    expect(panelIconPath('Countdown')).toContain('M5 3h14');
    expect(panelIconPath('Tasks')).toBe('M3 6l2 2 4-5M3 17l2 2 4-5M12 6h9M12 17h9');
    expect(panelIconPath('Fitness goal')).toContain('M20 10a8.5 8.5 0 1 1-6-6');
    const cases: Array<[string, string]> = [
      ['Flight to Paris', 'M22 2l-11 11'],
      ['Calendar events', 'M4 5h16v15H4z'],
      ['Groceries', 'M3 4h2l2.5 12.5'],
      ['Wallet balance', 'M12 3a9 9 0 1 0 0 18'],
      ['Workout streak', 'M12 2c1 4-3 5.5-3 9'],
      ['Health check', 'M12 20.5S5 16 3.5 11.5'],
      ['Music playlist', 'M9 18V5l11-2v12'],
      ['Inbox zero', 'M3 6h18v12H3z'],
      ['Phone calls', 'M5 3h4l1.5 4.5'],
      ['House hunt', 'M3 11l9-7 9 7'],
      ['Weekly chart', 'M3 3v17a1 1 0 0 0 1 1h17'],
      ['Holiday photos', 'M4 8h3l2-2.5h6'],
      ['Search notes', 'M11 4a7 7 0 1 0 0 14'],
      ['Vault secrets', 'M6 11V8a6 6 0 0 1 12 0v3'],
      ['Settings', 'M12 3v3M12 18v3'],
      ['Reminders', 'M6 16v-5a6 6 0 0 1 12 0v5'],
      ['Coffee orders', 'M5 10h13v4a5 5 0 0 1-5 5'],
      ['Forecast today', 'M12 7a5 5 0 1 0 0 10'],
      ['Gift ideas', 'M4 11h16v9H4z'],
      ['Favorites', 'M12 3l2.7 5.6 6.1.8'],
      ['Bug fixes', 'M8 6l-5 6 5 6'],
      ['Contacts', 'M12 11a4 4 0 1 0 0-8'],
      ['Website links', 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3.5 12h17'],
    ];
    for (const [title, prefix] of cases) {
      expect(panelIconPath(title), title).toContain(prefix);
    }
  });

  it('is non-string-safe: null/number/object inputs yield a valid fallback drawing', () => {
    for (const junk of [null, undefined, 42, true, {}, []] as unknown[]) {
      const path = panelIconPath(junk as string, junk as string);
      expect(validPanelPath(path), String(junk)).toBe(path);
    }
    expect(panelIconPath(null, null)).toBe(panelIconPath(42, {}));
    expect(validPanelPath(panelIconPath(null, null))).toBe(panelIconPath(null, null));
    expect(panelIconPath('Birthday', 42 as unknown as string)).toBe(panelIconPath('Birthday'));
    expect(panelIconPath(42 as unknown as string, 'cart')).toBe(panelIconPath('Shopping'));
  });
});

describe('validPanelPath trim handling', () => {
  it('trims surrounding whitespace (spaces, tabs, newlines) before validating', () => {
    expect(validPanelPath('  M3 4h18v16H3Z  ')).toBe('M3 4h18v16H3Z');
    expect(validPanelPath('\t\n M3 4h18v16H3Z \n\t')).toBe('M3 4h18v16H3Z');
    expect(validPanelPath(' '.repeat(2048) + 'M3 4h18')).toBe('M3 4h18');
    expect(validPanelPath('M3 4h18\n')).toBe('M3 4h18');
  });

  it('measures the 768-char limit after trimming', () => {
    const exact = 'M1 2' + 'h1'.repeat(382);
    expect(exact.trim().length).toBe(768);
    expect(validPanelPath(exact)).toBe(exact);
    expect(validPanelPath('  ' + exact + '  ')).toBe(exact);
    expect(validPanelPath(exact + '1')).toBeUndefined();
    expect(validPanelPath('M3 4h18' + 'h1'.repeat(400))).toBeUndefined();
  });

  it('rejects non-strings and markup even when padded', () => {
    for (const junk of ['', '   ', 42, 0, true, null, undefined, {}, [], ['M3 4h18'], '<svg/>', '  M3 4h18" onload="x"  ']) {
      expect(validPanelPath(junk), String(junk)).toBeUndefined();
    }
  });
});

describe('wallpaper wire parity (shared/wallpaper.ts vs sky.html/SkyCanvas)', () => {
  it('keeps WALLPAPER_MODES single-sourced with the WallpaperMode union and Settings choices', () => {
    const types = read('shared/types.ts');
    const union = /export type WallpaperMode = ([^;]+);/.exec(types)?.[1] ?? '';
    const unionModes = [...union.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]).sort();
    expect([...WALLPAPER_MODES].sort()).toEqual(unionModes);
    const settings = read('src/components/SettingsView.tsx');
    for (const mode of WALLPAPER_MODES) expect(settings, mode).toContain(`'${mode}'`);
    const canvas = read('src/components/SkyCanvas.tsx');
    expect(canvas).toContain("'sky-night'");
    expect(canvas).toContain("'mountain'");
  });

  it('matches every host command sky.html handles and every command SkyCanvas sends', () => {
    const sky = read('public/wallpaper/sky.html');
    const handled = [...sky.matchAll(/d\.cmd === "(\w+)"/g)].map((m) => m[1]).sort();
    const wallpaper = read('shared/wallpaper.ts');
    const declaredBlock = wallpaper.slice(
      wallpaper.indexOf('export type WallpaperHostCommand'),
      wallpaper.indexOf('export type WallpaperHostMessage'),
    );
    const declared = [...declaredBlock.matchAll(/cmd: '(\w+)'/g)].map((m) => m[1]).sort();
    expect(declared).toEqual(handled);
    expect(handled).toContain('applyScene');
    expect(handled).toContain('refreshWeather');

    const canvas = read('src/components/SkyCanvas.tsx');
    const sent = [...canvas.matchAll(/cmd: '(\w+)'/g)].map((m) => m[1]);
    expect(sent.length).toBeGreaterThan(0);
    for (const cmd of sent) expect(handled, cmd).toContain(cmd);
    expect(canvas).toContain(`target: '${WALLPAPER_HOST_TARGET}'`);
    expect(canvas).toContain("d.source !== 'mark-sky'");
    expect(WALLPAPER_HOST_TARGET).toBe('mark-sky');
    expect(WALLPAPER_FRAME_SOURCE).toBe('mark-sky');

    const hostMessages: WallpaperHostMessage[] = [
      { target: 'mark-sky', cmd: 'ping' },
      { target: 'mark-sky', cmd: 'refreshWeather', appearanceChange: true },
      { target: 'mark-sky', cmd: 'setPaused', value: true },
      { target: 'mark-sky', cmd: 'setFps', value: 20 },
      { target: 'mark-sky', cmd: 'setScale', value: 1 },
      { target: 'mark-sky', cmd: 'setLive', value: true },
      { target: 'mark-sky', cmd: 'setHour', value: 14, fade: true },
      { target: 'mark-sky', cmd: 'setSim', value: null },
      { target: 'mark-sky', cmd: 'setCloud', value: -1 },
      { target: 'mark-sky', cmd: 'setCoords', lat: 19.04, lon: 72.92 },
      { target: 'mark-sky', cmd: 'applyScene', index: 0 },
    ];
    expect(hostMessages.map((m) => m.cmd).sort()).toEqual(handled);
  });

  it('matches every frame message type sky.html posts', () => {
    const sky = read('public/wallpaper/sky.html');
    const posted = [...new Set([...sky.matchAll(/post\(\{\s*(?:\n\s*)?type: '(\w+)'/g)].map((m) => m[1]))].sort();
    expect(posted).toEqual(['config', 'dbltap', 'jserror', 'png', 'pngfail', 'poke', 'results', 'status', 'tap', 'toast']);

    const wallpaper = read('shared/wallpaper.ts');
    // config/status types live on their interfaces above the frame union.
    const declaredTypes = [...new Set([...wallpaper.matchAll(/type: '([a-z]+)'/g)].map((m) => m[1]))].sort();
    // The tap/dbltap/poke union member packs three literals on one line.
    const expected = [...new Set([...declaredTypes, 'dbltap', 'poke', 'tap'])].sort();
    expect(expected).toEqual(posted);

    const frameMessages: WallpaperFrameMessage[] = [
      { source: 'mark-sky', type: 'config', sims: [{ label: 'Clear', code: 0 }], scenes: ['Day'], presets: ['A'] },
      { source: 'mark-sky', type: 'png', name: 'sky', data: 'AA==' },
      { source: 'mark-sky', type: 'pngfail' },
      { source: 'mark-sky', type: 'tap' },
      { source: 'mark-sky', type: 'dbltap' },
      { source: 'mark-sky', type: 'poke' },
      { source: 'mark-sky', type: 'toast', msg: 'hi' },
      { source: 'mark-sky', type: 'results', token: 1, list: [] },
      { source: 'mark-sky', type: 'jserror', msg: 'boom' },
    ];
    expect(new Set(frameMessages.map((m) => m.type))).toEqual(new Set(['config', 'png', 'pngfail', 'tap', 'dbltap', 'poke', 'toast', 'results', 'jserror']));
  });

  it('covers every field of the sky.html status post in the typed status message', () => {
    const sky = read('public/wallpaper/sky.html');
    const start = sky.indexOf("type: 'status',");
    expect(start).toBeGreaterThan(-1);
    const block = sky.slice(start, sky.indexOf('\n  });', start));
    // Keys are 'key: value' lines, except shorthand properties like 'lum,'.
    const postedKeys = [...block.matchAll(/\n    (\w+)(?::|,)/g)].map((m) => m[1]);

    const wallpaper = read('shared/wallpaper.ts');
    const fieldsOf = (from: string, to: string) => {
      const block = wallpaper.slice(wallpaper.indexOf(from), wallpaper.indexOf(to, wallpaper.indexOf(from)));
      return [...block.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]);
    };
    const typedKeys = new Set([
      ...fieldsOf('export interface WallpaperSkyTelemetry', 'export interface WallpaperConfigMessage'),
      ...fieldsOf('export interface WallpaperStatusMessage', 'export type WallpaperFrameMessage'),
    ]);
    typedKeys.add('type');
    for (const key of postedKeys) expect(typedKeys.has(key), key).toBe(true);
    expect(postedKeys).toContain('lum');
    expect(postedKeys).toContain('det');
  });
});

describe('MessagePresentation kind/field parity', () => {
  const GENAI_KINDS: Array<[string, string]> = [
    ['quiz', 'quiz'], ['itinerary', 'itinerary'], ['pros_cons', 'prosCons'],
    ['faq', 'faq'], ['kanban', 'kanban'], ['steps', 'steps'],
    ['countdown', 'countdown'], ['poll', 'poll'], ['rating', 'rating'],
    ['form', 'form'], ['places', 'places'], ['playlist', 'playlist'],
    ['video', 'video'], ['diff', 'diff'], ['quote', 'quote'], ['outline', 'outline'],
  ];

  const presentationBlock = () => {
    const types = read('shared/types.ts');
    const start = types.indexOf('export interface MessagePresentation {');
    return types.slice(start, types.indexOf('\n}\n', start));
  };

  it('types a payload field for every GenAI kind added Dec-15', () => {
    const block = presentationBlock();
    const kindSegment = block.slice(block.indexOf('kind:'), block.indexOf(';', block.indexOf('kind:')));
    for (const [kind, field] of GENAI_KINDS) {
      expect(kindSegment, kind).toContain(`'${kind}'`);
      expect(block, field).toMatch(new RegExp(`^  ${field}\\?:`, 'm'));
    }
  });

  it('types payload fields for the older kinds the dispatcher renders', () => {
    const block = presentationBlock();
    const older: Array<[string, string]> = [
      ['product_grid', 'products'], ['product_list', 'products'],
      ['flight_list', 'flights'], ['table', 'table'], ['calendar', 'event'],
      ['code', 'source'], ['summary', 'markdown'], ['document', 'markdown'],
      ['metrics', 'metrics'], ['timeline', 'timeline'], ['chart', 'chart'],
      ['checklist', 'actionItems'], ['text_template', 'body'],
      ['order_summary', 'order'], ['choices', 'choices'],
      ['action_items', 'actionItems'], ['call_plan', 'callPlan'],
      ['links', 'links'], ['images', 'images'],
      ['website_hero', 'site'], ['site_comments', 'siteComments'],
      ['connect_connector', 'connector'], ['declined', 'declined'],
    ];
    for (const [kind, field] of older) {
      expect(block, kind).toContain(`'${kind}'`);
      expect(block, field).toMatch(new RegExp(`^  ${field}\\?:`, 'm'));
    }
  });

  it('is dispatched and producer-aliased for every GenAI kind', () => {
    const dispatcher = read('src/components/cards/MessageCardDispatcher.tsx');
    const agent = read('server/agent.ts');
    for (const [kind] of GENAI_KINDS) {
      expect(dispatcher, kind).toContain(`case '${kind}':`);
      expect(agent, kind).toContain(`${kind}: '${kind}'`);
    }
  });

  it('admits a fully-typed runtime payload for each GenAI kind', () => {
    const payloads: MessagePresentation[] = [
      { kind: 'quiz', quiz: { title: 'T', questions: [{ question: 'Q?', options: ['a', 'b'], answer: 1, explanation: 'why' }] } },
      { kind: 'itinerary', itinerary: { title: 'T', destination: 'Kyoto', days: [{ day: 'Day 1', date: '2026-01-01', title: 'East', items: [{ time: '09:00', title: 'Shrine', detail: 'go' }] }] } },
      { kind: 'pros_cons', prosCons: { title: 'T', pros: ['fast'], cons: ['pricey'], verdict: 'Worth it' } },
      { kind: 'faq', faq: { title: 'T', items: [{ q: 'Q?', a: 'A.' }] } },
      { kind: 'kanban', kanban: { title: 'T', columns: [{ id: 'todo', title: 'Todo', cards: [{ id: 'c1', title: 'Card', tag: 'urgent' }] }] } },
      { kind: 'steps', steps: { title: 'T', steps: [{ title: 'Step', detail: 'do it', minutes: 5 }] } },
      { kind: 'countdown', countdown: { title: 'T', targetAt: '2026-12-31T00:00:00Z', note: 'soon' } },
      { kind: 'poll', poll: { question: 'Pick', options: [{ label: 'A', votes: 3 }, { label: 'B' }] } },
      { kind: 'rating', rating: { question: 'Rate?', max: 5 } },
      { kind: 'form', form: { title: 'T', fields: [{ name: 'email', label: 'Email', type: 'email', required: true }], submitLabel: 'Send' } },
      { kind: 'places', places: { title: 'T', places: [{ name: 'Cafe', detail: 'near', url: 'https://example.com', rating: '4.5' }] } },
      { kind: 'playlist', playlist: { title: 'T', tracks: [{ title: 'Song', artist: 'Band', duration: '3:12', url: 'https://example.com' }] } },
      { kind: 'video', video: { title: 'T', url: 'https://youtu.be/abcdefgh' } },
      { kind: 'diff', diff: { title: 'T', lines: [{ type: 'add', text: '+new' }, { type: 'del', text: '-old' }, { type: 'ctx', text: ' same' }] } },
      { kind: 'quote', quote: { text: 'Hello', author: 'Ada', source: 'Notes' } },
      { kind: 'outline', outline: { title: 'T', nodes: [{ title: 'Root', children: [{ title: 'Leaf' }] }] } },
    ];
    expect(payloads.map((p) => p.kind)).toEqual(GENAI_KINDS.map(([kind]) => kind));
    for (const [kind, field] of GENAI_KINDS) {
      const payload = payloads.find((p) => p.kind === kind);
      expect(payload?.[field as keyof MessagePresentation], kind).toBeDefined();
    }
  });
});

describe('BillingSummary and ToolRunStep contracts', () => {
  it('widens BillingSummary plan/multiplier to string passthrough, keeping known literals', () => {
    const types = read('shared/types.ts');
    const start = types.indexOf('export interface BillingSummary');
    const block = types.slice(start, types.indexOf('\n}\n', start));
    expect(block).toMatch(/plan:[^;]*string/);
    expect(block).toMatch(/multiplier:[^;]*string/);
    for (const lit of ["'free'", "'pro'", "'pro4'", "'1x'", "'20x'"]) expect(block, lit).toContain(lit);

    const future: BillingSummary = {
      plan: 'pro9', planLabel: 'mark pro9', multiplier: '7x', usagePercent: 10,
      usedCredits: 100, totalCredits: 1000, resetsInDays: 20, resetsInHours: 0,
      autoTopup: false, priceMonthly: 999,
    };
    expect(future.plan).toBe('pro9');
    expect(future.multiplier).toBe('7x');
  });

  it('derives ToolRunStep.tool from TOOL_RUN_TOOLS and keeps the taskRuns allowlist in parity', () => {
    const types = read('shared/types.ts');
    expect(types).toContain('type ToolRunTool = (typeof TOOL_RUN_TOOLS)[number]');
    expect(types).toMatch(/tool: ToolRunTool/);

    const taskRuns = read('server/taskRuns.ts');
    const block = taskRuns.slice(
      taskRuns.indexOf('const ALLOWED_STEP_TOOLS'),
      taskRuns.indexOf(']);', taskRuns.indexOf('const ALLOWED_STEP_TOOLS')),
    );
    const allowlisted = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(allowlisted).toEqual([...TOOL_RUN_TOOLS]);
  });
});
