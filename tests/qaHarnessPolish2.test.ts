/**
 * Round-2 tests for the QA harness + stress harness.
 *
 * Harness part follows qaHarnessPolish.test.ts patterns: guard-logic and
 * source-contract assertions only — nothing here launches the server or a
 * browser. Stress part seeds ONLY the :memory: test DB (MARK_DB_PATH is set
 * by the run command) under a b32-specific prefix and cleans it up.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  STRESS_BASE_KINDS,
  buildDreamEvidenceInput,
  buildStressCorpus,
  cleanupStressData,
  findLeakage,
  seedStressData,
} from '../server/stressHarness.ts';
import { getMessages } from '../server/db.ts';
import { buildDreamEvidence } from '../server/dream.ts';

const harness: any = await import('../scripts/mark-qa-harness.mjs');
const {
  buildServerEnv,
  cleanupTempDirs,
  isValidDreamLast,
  isValidNotifications,
  parseArgs,
  resolveMeasuredTheme,
  resolvePortInput,
} = harness;

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function mkTmp(prefix = 'mark-qa2-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

describe('round2 port refuse-list completeness', () => {
  it('refuses reserved ports in every string form', () => {
    for (const bad of ['3100.0', ' 3101 ', '5173.0', '3100', '3101', '5173']) {
      expect(() => resolvePortInput(bad)).toThrow(/reserved/);
    }
    expect(() => parseArgs(['--port=3100'], {})).toThrow(/reserved/);
    expect(() => parseArgs(['--port', '3101'], {})).toThrow(/reserved/);
    expect(() => parseArgs(['--port', '5173'], {})).toThrow(/reserved/);
  });

  it('refuses negative, zero-ish and out-of-range port inputs', () => {
    for (const bad of ['-1', '-3100', '65536', '99999', 'abc', '3.5', ' 0 ']) {
      expect(() => resolvePortInput(bad)).toThrow();
    }
    expect(() => parseArgs(['--port=-5'], {})).toThrow();
    expect(() => parseArgs(['--port', '0x0'], {})).toThrow();
  });

  it('keeps exact 0 / omitted as ephemeral (null), never a live port', () => {
    expect(resolvePortInput(0)).toBeNull();
    expect(resolvePortInput('0')).toBeNull();
    expect(resolvePortInput(undefined)).toBeNull();
    expect(resolvePortInput(null)).toBeNull();
    expect(parseArgs(['--port', '0'], {}).port).toBeNull();
    expect(parseArgs([], {}).port).toBeNull();
  });

  it('refuses duplicate flags instead of silently taking the first', () => {
    expect(() => parseArgs(['--port', '4599', '--port=3100'], {})).toThrow(/duplicate/);
    expect(() => parseArgs(['--port=4599', '--port', '4600'], {})).toThrow(/duplicate/);
    expect(() => parseArgs(['--db', ':memory:', '--db=data/mark.db'], {})).toThrow(/duplicate/);
    expect(() => parseArgs(['--skip-api', '--skip-api'], {})).toThrow(/duplicate/);
    expect(() => parseArgs(['--cleanup', '--cleanup'], {})).toThrow(/duplicate/);
  });

  it('refuses values on boolean flags instead of treating them as true', () => {
    for (const arg of ['--cleanup=false', '--skip-api=true', '--allow-console-errors=1', '--keep-home=', '--help=false', '--dry-run=x']) {
      expect(() => parseArgs([arg], {})).toThrow(/does not take a value/);
    }
  });

  it('refuses empty joined values instead of degenerating (out-dir must not become cwd)', () => {
    for (const arg of ['--port=', '--db=', '--out-dir=', '--chrome=', '--settle-ms=', '--timeout-ms=']) {
      expect(() => parseArgs([arg], {})).toThrow(/requires a value/);
    }
  });

  it('env cannot smuggle a live port or a file db past the guards', () => {
    // A stray PORT env is ignored by the harness CLI (ephemeral unless --port).
    expect(parseArgs([], { PORT: '3100' }).port).toBeNull();
    expect(() => parseArgs([], { MARK_DB_PATH: '  data/mark.db  ' })).toThrow(/:memory:/);
    expect(parseArgs([], { MARK_DB_PATH: '' }).dbPath).toBe(':memory:');
    const root = mkTmp();
    const env = buildServerEnv({
      home: path.join(root, 'home'),
      port: 4599,
      baseEnv: { PORT: '3100', MARK_DB_PATH: 'data/mark.db' },
    });
    expect(env.PORT).toBe('4599');
    expect(env.MARK_DB_PATH).toBe(':memory:');
  });

  it('refuses the contradictory --cleanup + --keep-home combination', () => {
    expect(() => parseArgs(['--cleanup', '--keep-home'], {})).toThrow(/contradictory/);
    expect(() => parseArgs(['--dry-run', '--cleanup', '--keep-home'], {})).toThrow(/contradictory/);
    expect(parseArgs(['--cleanup'], {}).cleanup).toBe(true);
    expect(parseArgs(['--keep-home'], {}).keepHome).toBe(true);
  });
});

describe('round2 temp-dir cleanup semantics', () => {
  function setupDirs() {
    const root = mkTmp('mark-cleanup2-');
    const home = path.join(root, 'home');
    const profileDir = path.join(root, 'chromium-profile');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'keep.txt'), 'x');
    fs.writeFileSync(path.join(home, 'h.txt'), 'x');
    fs.writeFileSync(path.join(profileDir, 'p.txt'), 'x');
    return { root, home, profileDir };
  }

  it('default phase removes HOME + profile but keeps the work root (report still owed)', () => {
    const { root, home, profileDir } = setupDirs();
    cleanupTempDirs(root, { home, profileDir, keepHome: false, cleanup: false });
    expect(fs.existsSync(home)).toBe(false);
    expect(fs.existsSync(profileDir)).toBe(false);
    expect(fs.existsSync(path.join(root, 'keep.txt'))).toBe(true);
  });

  it('--keep-home preserves HOME + profile', () => {
    const { root, home, profileDir } = setupDirs();
    cleanupTempDirs(root, { home, profileDir, keepHome: true, cleanup: false });
    expect(fs.existsSync(path.join(home, 'h.txt'))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, 'p.txt'))).toBe(true);
  });

  it('cleanup phase removes the whole work root', () => {
    const { root, home } = setupDirs();
    cleanupTempDirs(root, { home, profileDir: path.join(root, 'chromium-profile'), cleanup: true });
    expect(fs.existsSync(root)).toBe(false);
  });
});

describe('round2 theme measurement (actual, not requested echo)', () => {
  it('resolves the measured theme by documented precedence', () => {
    expect(resolveMeasuredTheme({ themeAttr: 'dark', className: 'theme-light' })).toBe('dark');
    expect(resolveMeasuredTheme({ themeAttr: 'light', className: 'theme-dark' })).toBe('light');
    expect(resolveMeasuredTheme({ themeAttr: null, className: 'foo theme-dark bar' })).toBe('dark');
    expect(resolveMeasuredTheme({ className: 'dark' })).toBe('dark');
    expect(resolveMeasuredTheme({ className: 'theme-light' })).toBe('light');
    expect(resolveMeasuredTheme({ inlineColorScheme: 'light', colorScheme: 'dark' })).toBe('light');
    expect(resolveMeasuredTheme({ colorScheme: 'dark' })).toBe('dark');
    expect(resolveMeasuredTheme({ colorScheme: 'light dark', prefersDark: true })).toBe('dark');
    expect(resolveMeasuredTheme({ colorScheme: 'light dark', prefersDark: false })).toBe('light');
    expect(resolveMeasuredTheme({ prefersDark: true })).toBe('dark');
    expect(resolveMeasuredTheme({ prefersDark: false })).toBe('light');
  });

  it('returns null (never an invented/requested scheme) for unmeasured snapshots', () => {
    expect(resolveMeasuredTheme({})).toBeNull();
    expect(resolveMeasuredTheme(null)).toBeNull();
    expect(resolveMeasuredTheme(undefined)).toBeNull();
    expect(resolveMeasuredTheme('dark')).toBeNull();
    expect(resolveMeasuredTheme({ themeAttr: 'sepia', className: '', colorScheme: '' })).toBeNull();
  });

  it('source contract: measurement runs before the theme pin, result is what ships', () => {
    const s = fs.readFileSync(path.join(process.cwd(), 'scripts', 'mark-qa-harness.mjs'), 'utf8');
    const measureIdx = s.indexOf('resolveMeasuredTheme(measuredSnapshot)');
    const pinIdx = s.indexOf("classList.toggle('theme-light'");
    expect(measureIdx).toBeGreaterThan(-1);
    expect(pinIdx).toBeGreaterThan(measureIdx);
    expect(s).not.toContain('measured.theme');
    expect(s).toContain('themeMeasured,');
  });
});

describe('round2 api smoke shape contracts', () => {
  it('dream-last accepts only null or a well-shaped run record', () => {
    expect(isValidDreamLast({ run: null })).toBe(true);
    expect(isValidDreamLast({ run: { id: 'dream-1', ranAt: '2026-01-01T00:00:00.000Z' } })).toBe(true);
    expect(isValidDreamLast({ run: { id: 'dream-1' } })).toBe(false);
    expect(isValidDreamLast({ run: { ranAt: '2026-01-01T00:00:00.000Z' } })).toBe(false);
    expect(isValidDreamLast({ run: { id: '', ranAt: 'x' } })).toBe(false);
    expect(isValidDreamLast({ run: 'latest' })).toBe(false);
    expect(isValidDreamLast({})).toBe(false);
    expect(isValidDreamLast(null)).toBe(false);
    expect(isValidDreamLast(undefined)).toBe(false);
  });

  it('notifications accepts only an id-bearing list with a sane unread count', () => {
    expect(isValidNotifications({ notifications: [], unread: 0 })).toBe(true);
    expect(isValidNotifications({ notifications: [{ id: 'n1', kind: 'system' }], unread: 2 })).toBe(true);
    expect(isValidNotifications({ notifications: [], unread: -1 })).toBe(false);
    expect(isValidNotifications({ notifications: [], unread: 1.5 })).toBe(false);
    expect(isValidNotifications({ notifications: [{ title: 'no id' }], unread: 0 })).toBe(false);
    expect(isValidNotifications({ notifications: [] })).toBe(false);
    expect(isValidNotifications({ unread: 0 })).toBe(false);
    expect(isValidNotifications(null)).toBe(false);
  });
});

describe('round2 harness source contracts (report honesty + failure cleanup)', () => {
  const src = () => fs.readFileSync(path.join(process.cwd(), 'scripts', 'mark-qa-harness.mjs'), 'utf8');

  it('failed-view console errors are carried into the report, not swallowed', () => {
    const s = src();
    expect(s).toContain('err.consoleErrors = [...consoleErrors]');
    expect(s).toContain('err.consoleErrors ?? []');
    expect(s).toContain('[...report.consoleErrors,');
  });

  it('setup failures (no report yet) clean up fully and still refuse loudly', () => {
    const s = src();
    expect(s).toContain('else throw err;');
    expect(s).toContain('cleanup: opts.cleanup');
    expect(s).toContain('cleanup: false');
    expect(s).toContain('keepHome: opts.keepHome');
  });

  it('screenshot failures fail the run (no-data capture is an error, views counted)', () => {
    const s = src();
    expect(s).toContain('Page.captureScreenshot returned no data');
    expect(s).toContain('report.views.length === views.length');
    expect(s).toContain('report.errors.length === 0 && apiOk && shotsOk');
  });
});

describe('round2 stress corpus determinism (pure)', () => {
  it('same seed -> identical corpus incl. timestamps, with actual baseline counts', () => {
    const a = buildStressCorpus({ seed: 0xa23 });
    const b = buildStressCorpus({ seed: 0xa23 });
    expect(b).toEqual(a);
    const messages = a.conversations.flatMap((c) => c.messages);
    expect(a.conversations).toHaveLength(12);
    expect(messages).toHaveLength(358);
    expect(a.memories).toHaveLength(36);
    expect(a.tasks).toHaveLength(12);
    expect(a.conversations.map((c) => c.kind)).toEqual([...STRESS_BASE_KINDS]);
  });

  it('different seed -> same counts and id order, different generated content', () => {
    const a = buildStressCorpus({ seed: 1 });
    const b = buildStressCorpus({ seed: 2 });
    expect(b.conversations.map((c) => c.id)).toEqual(a.conversations.map((c) => c.id));
    const contentsA = a.conversations.flatMap((c) => c.messages).map((m) => m.content);
    const contentsB = b.conversations.flatMap((c) => c.messages).map((m) => m.content);
    expect(contentsB).toHaveLength(contentsA.length);
    expect(contentsB).not.toEqual(contentsA);
  });
});

describe('round2 leakage probe (synthetic getter)', () => {
  const msg = (id: string, conversationId: string) => ({
    id,
    conversationId,
    role: 'user' as const,
    content: 'x ' + id,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const fakeSeed: any = {
    prefix: 'fake-',
    conversations: [
      { kind: 'single', id: 'c1', title: 'C1', messages: [msg('m1', 'c1'), msg('m2', 'c1')] },
      { kind: 'pair', id: 'c2', title: 'C2', messages: [msg('m3', 'c2')] },
    ],
    messages: [],
    memories: [],
    tasks: [],
    totalChars: 0,
    totalBytes: 0,
    timings: {},
  };
  const clean = (id: string) => fakeSeed.conversations.find((c: any) => c.id === id).messages;

  it('clean listing -> no leaks, checked counts every seeded message', () => {
    const { leaks, checked } = findLeakage(fakeSeed, clean);
    expect(checked).toBe(3);
    expect(leaks).toEqual([]);
  });

  it('wrong-conversation listing -> duplicate + owner-mismatch leaks', () => {
    const dirty = (id: string) => (id === 'c2' ? [msg('m3', 'c2'), msg('m1', 'c1')] : clean(id));
    const { leaks } = findLeakage(fakeSeed, dirty);
    expect(leaks.some((l) => l.includes('duplicate m1'))).toBe(true);
    expect(leaks.some((l) => l.includes('in c2'))).toBe(true);
  });

  it('dropped message -> missing leak', () => {
    const short = (id: string) => (id === 'c1' ? [msg('m1', 'c1')] : clean(id));
    const { leaks } = findLeakage(fakeSeed, short);
    expect(leaks.some((l) => l.includes('missing m2 from c1'))).toBe(true);
  });

  it('unknown message id -> unknown-owner leak', () => {
    const ghost = (id: string) => (id === 'c1' ? [...clean(id), msg('ghost', 'c1')] : clean(id));
    const { leaks } = findLeakage(fakeSeed, ghost);
    expect(leaks).toHaveLength(1);
    expect(leaks[0]).toContain('ghost');
    expect(leaks[0]).toContain('unknown');
  });
});

describe('round2 seeded stress: listing timings, byte-exact round-trip, dream invariant', () => {
  const PREFIX = 'stress-b32-';
  let seeded: any;

  beforeAll(async () => {
    cleanupStressData(PREFIX);
    seeded = seedStressData({ prefix: PREFIX, seed: 0xa23 });
  }, 60000);

  afterAll(() => {
    cleanupStressData(PREFIX);
  });

  it('seeds the actual baseline counts and captures listing timings after seeding', () => {
    expect(seeded.messages).toHaveLength(358);
    expect(seeded.conversations).toHaveLength(12);
    expect(seeded.memories).toHaveLength(36);
    expect(seeded.tasks).toHaveLength(12);
    for (const key of ['conversationsListMs', 'messagesListMs', 'totalMs', 'messagesMs'] as const) {
      expect(typeof seeded.timings[key]).toBe('number');
      expect(Number.isFinite(seeded.timings[key])).toBe(true);
      expect(seeded.timings[key]).toBeGreaterThanOrEqual(0);
    }
  });

  it('unicode/emoji and code-fence payloads survive the db round-trip byte-exact', () => {
    const fence = String.fromCharCode(96).repeat(3);
    for (const kind of ['unicode', 'code'] as const) {
      const plan = seeded.conversations.find((c: any) => c.kind === kind);
      const stored = getMessages(plan.id);
      expect(stored.map((m: any) => m.id)).toEqual(plan.messages.map((m: any) => m.id));
      for (let i = 0; i < plan.messages.length; i += 1) {
        expect(stored[i].content).toBe(plan.messages[i].content);
        expect(Buffer.from(stored[i].content, 'utf8').equals(Buffer.from(plan.messages[i].content, 'utf8'))).toBe(true);
      }
    }
    const codeStored = getMessages(seeded.conversations.find((c: any) => c.kind === 'code').id);
    expect(codeStored[0].content).toContain(fence + 'ts');
    expect(codeStored[0].content).toContain('tok-code-1');
    const unicodeStored = getMessages(seeded.conversations.find((c: any) => c.kind === 'unicode').id);
    const joined = unicodeStored.map((m: any) => m.content).join('\n');
    expect(joined).toContain('पुणे');
    expect(joined).toContain('用户');
    expect(joined).toContain('👨‍👩‍👧‍👦');
    expect(joined).toContain('🇮🇳');
  });

  it('leakage probe over the seeded db is clean and checked is exact', () => {
    const { leaks, checked } = findLeakage(seeded, getMessages);
    expect(checked).toBe(358);
    expect(leaks).toEqual([]);
  });

  it('dream evidence stays sensitive-free even though the seed plants a fake secret', () => {
    expect(seeded.memories.some((m: any) => m.content.includes('sk-STRESSFAKE'))).toBe(true);
    const evidence = buildDreamEvidence(buildDreamEvidenceInput(seeded));
    expect(evidence.snapshot).not.toContain('sk-STRESSFAKE');
  });
});
