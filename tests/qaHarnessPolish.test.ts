import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// Guard-logic tests only: nothing here launches the server or a browser.
// The harness module is .mjs; load it dynamically so no type resolution of
// the script is needed (tsconfig does not include tests/).
const harness: any = await import('../scripts/mark-qa-harness.mjs');

const {
  API_SMOKE_STEPS,
  DEFAULT_HEALTH_TIMEOUT_MS,
  DEFAULT_SETTLE_MS,
  FORBIDDEN_PORTS,
  TOUR_VIEWS,
  assertPortNotForbidden,
  buildServerEnv,
  findChromium,
  parseArgs,
  pickEphemeralPort,
  resolveChromium,
  resolveDbPath,
  resolvePortInput,
  runApiSmoke,
  validateIsolatedHome,
} = harness;

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function mkTmp(prefix = 'mark-qa-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

describe('port guards', () => {
  it('reserves exactly the live ports 3100 / 3101 / 5173', () => {
    expect([...FORBIDDEN_PORTS]).toEqual([3100, 3101, 5173]);
  });

  it('refuses each reserved port, numerically and as a string', () => {
    for (const port of [3100, 3101, 5173]) {
      expect(() => assertPortNotForbidden(port)).toThrow(/reserved/);
      expect(() => assertPortNotForbidden(String(port))).toThrow(/reserved/);
    }
  });

  it('refuses non-integer and out-of-range ports, accepts ordinary ones', () => {
    for (const bad of [0, -1, 65536, 3.5, 'abc', '', null, undefined, NaN]) {
      expect(() => assertPortNotForbidden(bad as never)).toThrow();
    }
    expect(assertPortNotForbidden(8080)).toBe(8080);
    expect(assertPortNotForbidden(1)).toBe(1);
    expect(assertPortNotForbidden(65535)).toBe(65535);
  });

  it('treats omitted / 0 port input as ephemeral (null) and still refuses reserved', () => {
    expect(resolvePortInput(undefined)).toBeNull();
    expect(resolvePortInput(null)).toBeNull();
    expect(resolvePortInput(0)).toBeNull();
    expect(resolvePortInput('0')).toBeNull();
    expect(resolvePortInput(4567)).toBe(4567);
    expect(() => resolvePortInput(3100)).toThrow(/reserved/);
    expect(() => resolvePortInput(5173)).toThrow(/reserved/);
  });

  it('picks a real ephemeral loopback port that is never reserved', async () => {
    const port = await pickEphemeralPort();
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThan(0);
    expect([...FORBIDDEN_PORTS]).not.toContain(port);
  }, 10000);
});

describe('db guards', () => {
  it('defaults to :memory: and accepts explicit :memory: (incl. env)', () => {
    expect(resolveDbPath(undefined, undefined)).toBe(':memory:');
    expect(resolveDbPath(':memory:', undefined)).toBe(':memory:');
    expect(resolveDbPath(undefined, ':memory:')).toBe(':memory:');
    expect(resolveDbPath('  :memory:  ', undefined)).toBe(':memory:');
    expect(resolveDbPath('', '')).toBe(':memory:');
  });

  it('refuses every non-:memory: db, via flag or env, incl. the live data path', () => {
    const live = path.join('data', 'mark.db');
    for (const bad of [live, '/tmp/some.db', 'sqlite://x', ':file:x']) {
      expect(() => resolveDbPath(bad, undefined)).toThrow(/:memory:/);
      expect(() => resolveDbPath(undefined, bad)).toThrow(/:memory:/);
    }
    // Explicit :memory: flag wins over a stray env value by precedence, but
    // a non-memory flag is refused even when the env is clean.
    expect(resolveDbPath(':memory:', '/tmp/some.db')).toBe(':memory:');
    expect(() => resolveDbPath('/tmp/some.db', ':memory:')).toThrow();
  });
});

describe('parseArgs', () => {
  it('defaults: ephemeral port, :memory:, screenshots + api on, measured settle/health defaults', () => {
    const opts = parseArgs([], {});
    expect(opts.port).toBeNull();
    expect(opts.dbPath).toBe(':memory:');
    expect(opts.skipScreenshots).toBe(false);
    expect(opts.skipApi).toBe(false);
    expect(opts.settleMs).toBe(DEFAULT_SETTLE_MS);
    expect(opts.timeoutMs).toBe(DEFAULT_HEALTH_TIMEOUT_MS);
    expect(opts.allowConsoleErrors).toBe(false);
  });

  it('parses --flag value and --flag=value forms', () => {
    const opts = parseArgs(['--port', '4599', '--settle-ms=250', '--skip-api', '--out-dir', '/tmp/mark-qa-out'], {});
    expect(opts.port).toBe(4599);
    expect(opts.settleMs).toBe(250);
    expect(opts.skipApi).toBe(true);
    expect(opts.outDir).toBe(path.resolve('/tmp/mark-qa-out'));
  });

  it('refuses reserved ports and non-:memory: dbs at parse time', () => {
    expect(() => parseArgs(['--port', '3100'], {})).toThrow(/reserved/);
    expect(() => parseArgs(['--port=3101'], {})).toThrow(/reserved/);
    expect(() => parseArgs(['--port', '5173'], {})).toThrow(/reserved/);
    expect(() => parseArgs(['--db', 'data/mark.db'], {})).toThrow(/:memory:/);
    expect(() => parseArgs(['--db=/tmp/x.db'], {})).toThrow(/:memory:/);
    expect(() => parseArgs([], { MARK_DB_PATH: 'data/mark.db' })).toThrow(/:memory:/);
  });

  it('rejects unknown flags, positionals, missing values, and bad numbers', () => {
    expect(() => parseArgs(['--nope'], {})).toThrow(/unknown flag/);
    expect(() => parseArgs(['hello'], {})).toThrow(/positional/);
    expect(() => parseArgs(['--port'], {})).toThrow(/requires a value/);
    expect(() => parseArgs(['--settle-ms', '-5'], {})).toThrow(/requires a value|--settle-ms/);
    expect(() => parseArgs(['--settle-ms=banana'], {})).toThrow(/--settle-ms/);
    expect(() => parseArgs(['--timeout-ms=10'], {})).toThrow(/--timeout-ms/);
  });

  it('reports --help without launching anything', () => {
    expect(parseArgs(['--help'], {}).help).toBe(true);
    expect(parseArgs(['-h'], {}).help).toBe(true);
  });
});

describe('isolated home + server env', () => {
  it('accepts a temp HOME inside os.tmpdir()', () => {
    const root = mkTmp();
    const home = path.join(root, 'home');
    expect(validateIsolatedHome(home, { tmpRoot: root })).toBe(path.resolve(home));
  });

  it('refuses the real HOME, the repo root, and homes outside the temp dir', () => {
    const root = mkTmp();
    expect(() => validateIsolatedHome(os.homedir(), { tmpRoot: root, realHome: os.homedir() })).toThrow(/real HOME/);
    expect(() => validateIsolatedHome(path.join(root, '..', 'elsewhere'), { tmpRoot: root, realHome: '/nonexistent-home' })).toThrow(/temp dir/);
    expect(() => validateIsolatedHome('/data/Desktop/Mark', { tmpRoot: root, realHome: '/nonexistent-home', rootDir: '/somewhere/else' })).toThrow(/temp dir/);
  });

  it('builds a :memory: env with temp HOME/XDG and strips live-core selectors', () => {
    const root = mkTmp();
    const home = path.join(root, 'home');
    const env = buildServerEnv({
      home,
      port: 4599,
      baseEnv: { PATH: '/usr/bin', MARK_CORE_URL: 'http://127.0.0.1:3101', VITEST: 'true', MARK_DB_PATH: 'data/mark.db', MARK_BACKEND_DIR: '/live/backend' },
    });
    expect(env.MARK_DB_PATH).toBe(':memory:');
    expect(env.PORT).toBe('4599');
    expect(env.HOME).toBe(path.resolve(home));
    expect(env.XDG_CONFIG_HOME).toBe(path.join(path.resolve(home), '.config'));
    expect(env.MARK_CORE_URL).toBeUndefined();
    expect(env.VITEST).toBeUndefined();
    expect(env.MARK_BACKEND_DIR).toBeUndefined();
    expect(env.MARK_BROWSER_GECKO_PROFILE_DIR).toContain(path.resolve(home));
  });

  it('refuses to build an env for a reserved port', () => {
    const root = mkTmp();
    expect(() => buildServerEnv({ home: path.join(root, 'home'), port: 3100, baseEnv: {} })).toThrow(/reserved/);
    expect(() => buildServerEnv({ home: path.join(root, 'home'), port: 3101, baseEnv: {} })).toThrow(/reserved/);
  });
});

describe('chromium discovery', () => {
  it('finds an executable chromium in injected PATH dirs, ignores non-executables first', () => {
    const dir = mkTmp();
    const fake = path.join(dir, 'chromium');
    fs.writeFileSync(fake, '#!/bin/sh\n', { mode: 0o644 });
    expect(findChromium({ pathDirs: [dir] })).toBeNull();
    fs.chmodSync(fake, 0o755);
    expect(findChromium({ pathDirs: [dir] })).toBe(fake);
    expect(resolveChromium({ pathDirs: [dir] })).toBe(fake);
  });

  it('treats explicit/env chromium as assertions: missing binary is an error, not a fallback', () => {
    const dir = mkTmp();
    const fake = path.join(dir, 'chromium');
    fs.writeFileSync(fake, '#!/bin/sh\n', { mode: 0o755 });
    expect(findChromium({ explicit: fake, pathDirs: [] })).toBe(fake);
    expect(() => findChromium({ explicit: path.join(dir, 'nope'), pathDirs: [dir] })).toThrow(/not found/);
    expect(() => resolveChromium({ envValue: path.join(dir, 'nope'), pathDirs: [] })).toThrow(/not found/);
  });

  it('resolveChromium fails loudly when nothing is on the injected PATH', () => {
    const empty = mkTmp('mark-qa-empty-');
    expect(findChromium({ pathDirs: [empty] })).toBeNull();
    expect(() => resolveChromium({ pathDirs: [empty] })).toThrow(/no chromium/);
  });
});

describe('tour + api smoke contracts', () => {
  it('tours exactly desktop-dark / desktop-light / mobile at the measured geometries', () => {
    expect(TOUR_VIEWS.map((v: any) => v.name)).toEqual(['desktop-dark', 'desktop-light', 'mobile']);
    const byName = Object.fromEntries(TOUR_VIEWS.map((v: any) => [v.name, v]));
    expect(byName['desktop-dark']).toMatchObject({ width: 1440, height: 900, colorScheme: 'dark', mobile: false });
    expect(byName['desktop-light']).toMatchObject({ width: 1440, height: 900, colorScheme: 'light', mobile: false });
    expect(byName['mobile']).toMatchObject({ width: 390, height: 844, mobile: true });
    for (const view of TOUR_VIEWS as any[]) {
      expect(view.width).toBeGreaterThan(0);
      expect(view.height).toBeGreaterThan(0);
      expect(['dark', 'light']).toContain(view.colorScheme);
    }
  });

  it('smoke covers health, conversation create/list/rename/messages, dream-last, notifications in order', () => {
    expect([...API_SMOKE_STEPS]).toEqual([
      'health',
      'conversations.create',
      'conversations.list',
      'conversations.rename',
      'conversations.messages',
      'dream-last',
      'notifications',
    ]);
  });

  it('runApiSmoke reports every step as failed (never hangs/throws) when the server is unreachable', async () => {
    const steps = await runApiSmoke('http://127.0.0.1:1');
    expect(steps.map((s: any) => s.name)).toEqual([...API_SMOKE_STEPS]);
    expect(steps.every((s: any) => s.ok === false)).toBe(true);
  }, 15000);
});

describe('harness source contracts', () => {
  const src = () => fs.readFileSync(path.join(process.cwd(), 'scripts', 'mark-qa-harness.mjs'), 'utf8');

  it('forces :memory:, an ephemeral debug port, temp profiles, and CDP screenshots', () => {
    const s = src();
    expect(s).toContain("':memory:'");
    expect(s).toContain('--remote-debugging-port=0');
    expect(s).toContain('DevToolsActivePort');
    expect(s).toContain('Page.captureScreenshot');
    expect(s).toContain('mkdtempSync');
    expect(s).toContain('Runtime.exceptionThrown');
  });

  it('smokes the real routes and never references the live db as a default', () => {
    const s = src();
    expect(s).toContain('/api/health');
    expect(s).toContain('/api/conversations');
    expect(s).toContain('/api/memory/dream/last');
    expect(s).toContain('/api/notifications');
    expect(s).not.toContain("path.join('data', 'mark.db')");
    expect(s).not.toContain('"data/mark.db"');
    // No reserved port is ever hardcoded as a listen/connect target; every
    // concrete port goes through assertPortNotForbidden.
    expect(s).not.toMatch(/listen\(\s*(3100|3101|5173)\b/);
    expect(s).not.toMatch(/(localhost|127\.0\.0\.1):(3100|3101|5173)\b/);
    expect(s).toContain('assertPortNotForbidden(port');
    expect(s).toContain('assertPortNotForbidden(debugPort');
  });

  it('never kills by port/name and never drives real OS input', () => {
    const s = src();
    expect(s).not.toMatch(/pkill|fuser|killall/);
    expect(s).not.toContain('ydotool');
    expect(s).not.toContain('wtype');
  });
});