import { describe, expect, it } from 'vitest';
import { orderAmountCents } from '../shared/order.ts';
import { panelIconPath, validPanelPath } from '../shared/panelIcon.ts';
import {
  WALLPAPER_MODES,
  WALLPAPER_FRAME_SOURCE,
  WALLPAPER_HOST_TARGET,
  fixedWallpaperTheme,
  isWallpaperMode,
  normalizeWallpaperMode,
  type WallpaperFrameMessage,
  type WallpaperHostMessage,
  type WallpaperSkyTelemetry,
} from '../shared/wallpaper.ts';
import { isBrowserTaskRequest, isImplicitCuaRequest } from '../shared/cuaIntent.ts';
import { TOOL_RUN_TOOLS, type BillingSummary, type OrderSummaryData } from '../shared/types.ts';

// Cross-boundary contract invariants for the shared/* slice: values that
// cross the server/frontend/wire boundary must stay admitted, stable and
// safe to consume defensively (stored JSON, model output and frame
// messages are all untrusted shapes at runtime).

describe('wallpaper modes', () => {
  it('lists exactly the selectable modes and recognises only those', () => {
    expect(WALLPAPER_MODES).toEqual(['mountain', 'twilight', 'sky', 'sky-night']);
    for (const mode of WALLPAPER_MODES) expect(isWallpaperMode(mode)).toBe(true);
    for (const junk of ['ambient', 'kerr', 'night', '', null, undefined, 42, {}]) {
      expect(isWallpaperMode(junk)).toBe(false);
    }
  });

  it('keeps every selectable mode regardless of appearance', () => {
    for (const mode of WALLPAPER_MODES) {
      expect(normalizeWallpaperMode(mode, 'light')).toBe(mode);
      expect(normalizeWallpaperMode(mode, 'dark')).toBe(mode);
      expect(normalizeWallpaperMode(mode, undefined)).toBe(mode);
    }
  });

  it('maps legacy ambient and missing modes by appearance, junk to twilight', () => {
    expect(normalizeWallpaperMode('ambient', 'light')).toBe('mountain');
    expect(normalizeWallpaperMode('ambient', 'dark')).toBe('twilight');
    expect(normalizeWallpaperMode('ambient', 'auto')).toBe('twilight');
    expect(normalizeWallpaperMode(null, 'light')).toBe('mountain');
    expect(normalizeWallpaperMode(undefined, 'light')).toBe('mountain');
    expect(normalizeWallpaperMode(undefined, 'dark')).toBe('twilight');
    expect(normalizeWallpaperMode('kerr', 'light')).toBe('twilight');
    expect(normalizeWallpaperMode('obsolete', 'dark')).toBe('twilight');
    expect(normalizeWallpaperMode(42, 'light')).toBe('twilight');
    expect(normalizeWallpaperMode({}, null)).toBe('twilight');
  });

  it('fixes appearance only for Mountain and Live Sky at Night', () => {
    expect(fixedWallpaperTheme('mountain')).toBe('light');
    expect(fixedWallpaperTheme('sky-night')).toBe('dark');
    for (const mode of ['twilight', 'sky', 'ambient', 'junk', null, undefined, 7]) {
      expect(fixedWallpaperTheme(mode)).toBeUndefined();
    }
  });

  it('pins the host/frame wire literals both sides post', () => {
    expect(WALLPAPER_HOST_TARGET).toBe('mark-sky');
    expect(WALLPAPER_FRAME_SOURCE).toBe('mark-sky');
    const hostMessages: WallpaperHostMessage[] = [
      { target: 'mark-sky', cmd: 'ping' },
      { target: 'mark-sky', cmd: 'setPaused', value: true },
      { target: 'mark-sky', cmd: 'setFps', value: 20 },
      { target: 'mark-sky', cmd: 'setScale', value: 1 },
      { target: 'mark-sky', cmd: 'setHour', value: 14, fade: true },
      { target: 'mark-sky', cmd: 'setLive', value: true },
      { target: 'mark-sky', cmd: 'setSim', value: null },
      { target: 'mark-sky', cmd: 'setCloud', value: -1 },
      { target: 'mark-sky', cmd: 'setCoords', lat: 19.04, lon: 72.92 },
      { target: 'mark-sky', cmd: 'applyScene', index: 0 },
      { target: 'mark-sky', cmd: 'refreshWeather', appearanceChange: true },
    ];
    expect(hostMessages.map((m) => m.cmd)).toEqual([
      'ping', 'setPaused', 'setFps', 'setScale', 'setHour', 'setLive',
      'setSim', 'setCloud', 'setCoords', 'applyScene', 'refreshWeather',
    ]);
    const telemetry: WallpaperSkyTelemetry = {
      lum: 0.42, day: true, place: 'Mumbai, IN', cond: 'Haze', tempF: 84, cloud: 25, hour: 9, timeText: '9 AM',
    };
    const frameMessages: WallpaperFrameMessage[] = [
      { source: 'mark-sky', type: 'config', sims: [{ label: 'Clear', code: 0 }], scenes: ['Day'], presets: ['A'] },
      { source: 'mark-sky', type: 'status', ...telemetry, live: true, det: 1 },
      { source: 'mark-sky', type: 'toast', msg: 'hi' },
    ];
    expect(frameMessages.map((m) => m.type)).toEqual(['config', 'status', 'toast']);
  });
});

describe('order amounts', () => {
  const orderWith = (figure: unknown) =>
    ({ total: { label: 'Total', figure } }) as unknown as OrderSummaryData;

  it('reads unambiguous USD display totals to cents', () => {
    expect(orderAmountCents(orderWith('$1,234.56'))).toBe(123456);
    expect(orderAmountCents(orderWith('USD 12.5'))).toBe(1250);
    expect(orderAmountCents(orderWith('12'))).toBe(1200);
    expect(orderAmountCents(orderWith('0.99'))).toBe(99);
    expect(orderAmountCents(orderWith('.99'))).toBe(99);
    expect(orderAmountCents(orderWith('$.99'))).toBe(99);
    expect(orderAmountCents(orderWith('0007.05'))).toBe(705);
  });

  it('never infers cents from ambiguous or missing totals', () => {
    for (const figure of ['', ' ', 'abc', '£12.00', '-5.00', '12.345', '12.', '12,34', '1,23,456', 'USD $12.00', '$12-$15', '99999999999999999']) {
      expect(orderAmountCents(orderWith(figure)), figure).toBeNull();
    }
    expect(orderAmountCents(orderWith(12.99))).toBeNull();
    expect(orderAmountCents(orderWith(undefined))).toBeNull();
    expect(orderAmountCents({} as unknown as OrderSummaryData)).toBeNull();
    expect(orderAmountCents({ total: null } as unknown as OrderSummaryData)).toBeNull();
    expect(orderAmountCents(null)).toBeNull();
    expect(orderAmountCents(undefined)).toBeNull();
  });
});

describe('panel icons', () => {
  it('accepts plain stroke path data, including close-only and padded', () => {
    expect(validPanelPath('M3 4h18v16H3ZM3 9h18')).toBe('M3 4h18v16H3ZM3 9h18');
    expect(validPanelPath('M5 5Z')).toBe('M5 5Z');
    expect(validPanelPath('  M3 4h18v16H3Z  ')).toBe('M3 4h18v16H3Z');
    expect(validPanelPath(' '.repeat(800) + 'M3 4h18v16H3Z')).toBe('M3 4h18v16H3Z');
    expect(validPanelPath('m3 4l5 5')).toBe('m3 4l5 5');
  });

  it('rejects markup, scripts, non-strings and overlong drawings', () => {
    for (const junk of ['', '   ', '<svg onload="x"/>', 'M1 2L3 4" onload="alert(1)', 'M3 4h18;alert(1)', 42, null, undefined, {}]) {
      expect(validPanelPath(junk), String(junk)).toBeUndefined();
    }
    expect(validPanelPath('M3 4h18' + 'h1'.repeat(400))).toBeUndefined();
  });

  it('keeps the established topic drawings stable', () => {
    expect(panelIconPath('Birthday')).toContain('M3 20h18');
    expect(panelIconPath('Drink water')).toBe('M12 2C10 6 5 10 5 14a7 7 0 0 0 14 0c0-4-5-8-7-12ZM9 14q0 3 3 3');
    expect(panelIconPath('Reading list')).toContain('M12 6Q8 3 2 5v14');
    expect(panelIconPath('Countdown')).toContain('M5 3h14');
    expect(panelIconPath('Tasks')).toBe('M3 6l2 2 4-5M3 17l2 2 4-5M12 6h9M12 17h9');
    expect(panelIconPath('Fitness goal')).toContain('M20 10a8.5 8.5 0 1 1-6-6');
  });

  it('treats an explicit symbol as authoritative, spark as weak default', () => {
    expect(panelIconPath('Books', 'cart')).toBe(panelIconPath('Shopping'));
    expect(panelIconPath('Books', 'checklist')).toBe(panelIconPath('Tasks'));
    expect(panelIconPath('Anything', 'flame')).toBe(panelIconPath('Workout streak'));
    expect(panelIconPath('Anything', 'github')).toContain('M7 4 4 3v4');
    expect(panelIconPath('Anything', 'clock')).toBe(panelIconPath('Countdown'));
    expect(panelIconPath('Birthday', 'spark')).toBe(panelIconPath('Birthday'));
    expect(panelIconPath('Overview', 'spark')).toBe(panelIconPath('Overview', 'sparkles'));
    expect(panelIconPath('Overview', 'spark')).not.toBe(panelIconPath('Overview'));
  });

  it('draws a recognisable mark for the common panel topics', () => {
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

  it('always generates a validPanelPath-acceptable drawing', () => {
    const titles = ['Birthday', 'Drink water', 'Reading list', 'Countdown', 'Tasks', 'Fitness goal',
      'Flight to Paris', 'Calendar events', 'Groceries', 'Wallet balance', 'Workout streak', 'Health check',
      'Music playlist', 'Inbox zero', 'Phone calls', 'House hunt', 'Weekly chart', 'Photo album',
      'Search notes', 'Vault secrets', 'Settings', 'Reminders', 'Coffee orders', 'Weather today',
      'Gift ideas', 'Bookmarks', 'Bug fixes', 'Contacts', 'Website links', 'Overview', 'Zqxjk', ''];
    for (const title of titles) {
      const path = panelIconPath(title);
      expect(validPanelPath(path), title).toBe(path);
    }
    for (const symbol of ['drop', 'spark', 'flame', 'github', 'cart', 'clock', 'checklist', 'target']) {
      const path = panelIconPath('Overview', symbol);
      expect(validPanelPath(path), symbol).toBe(path);
    }
  });

  it('survives non-string titles and symbols from untrusted rows', () => {
    for (const junk of [undefined, null, 42, {}] as unknown[]) {
      const path = panelIconPath(junk as string, junk as string);
      expect(validPanelPath(path)).toBe(path);
    }
    expect(panelIconPath('Alpha title')).toBe(panelIconPath('Alpha title'));
    expect(panelIconPath('Alpha title')).not.toBe(panelIconPath('Beta title'));
  });
});

describe('cua intent entry points', () => {
  it('accepts unknown input at both classifiers (runtime guards decide)', () => {
    for (const junk of [null, undefined, 42, {}, []]) {
      expect(isImplicitCuaRequest(junk)).toBe(false);
      expect(isBrowserTaskRequest(junk)).toBe(false);
    }
  });

  it('keeps the desktop/browser surface split', () => {
    expect(isImplicitCuaRequest('take a screenshot of my desktop')).toBe(true);
    expect(isImplicitCuaRequest('list my open windows')).toBe(true);
    expect(isImplicitCuaRequest('hello there')).toBe(false);
    expect(isImplicitCuaRequest('/cua take a screenshot of my desktop')).toBe(false);
    expect(isBrowserTaskRequest('Open example.com in my browser.')).toBe(true);
    expect(isBrowserTaskRequest('take a screenshot of my desktop')).toBe(false);
  });
});

describe('shared type lists', () => {
  it('pins the checkpoint-safe tool list taskRuns sanitises to', () => {
    expect(TOOL_RUN_TOOLS).toEqual([
      'web_search', 'browse_page', 'terminal', 'generate_widget', 'create_page',
      'memory', 'call', 'calendar', 'connector',
    ]);
  });

  it('admits the metered Mark plan ids in BillingSummary', () => {
    const billing: BillingSummary = {
      plan: 'pro4', planLabel: 'mark pro4', multiplier: '2x', usagePercent: 0,
      usedCredits: 0, totalCredits: 20000, resetsInDays: 29, resetsInHours: 0,
      autoTopup: false, priceMonthly: 200,
    };
    expect(billing.plan).toBe('pro4');
    const free: BillingSummary = { ...billing, plan: 'free', multiplier: '1x', priceMonthly: 0 };
    expect(free.plan).toBe('free');
  });
});
