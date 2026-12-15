import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffAction } from '../shared/types.ts';
import {
  compressActions,
  considerSpecialtyCapture,
  expandActions,
  isCompositeAction,
} from '../server/specialtyLearn.ts';
import { matchWorkflowExecutionIntent } from '../shared/learnIntent.ts';

// ---------------------------------------------------------------------------
// Isolated mocked-Playwright harness for server/learnRecorder.ts (mirrors
// tests/learnRecorder.test.ts): no real Firefox, live site, or user profile.
// ---------------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
  getMarkContext: vi.fn(),
  getMarkPage: vi.fn(),
  getLiveMarkPages: vi.fn(),
  markTabId: vi.fn(),
  onMarkPageCreated: vi.fn(),
  selectMarkPage: vi.fn(),
  guardMarkPage: vi.fn(),
  markPagePaused: vi.fn(),
  noteExternalCursor: vi.fn(),
  getActiveMarkPage: vi.fn(),
  isComputerUseAborted: vi.fn(() => false),
  closeMarkBrowser: vi.fn(async () => {}),
}));

vi.mock('../server/markBrowser', () => ({
  getMarkContext: mocks.getMarkContext,
  getMarkPage: mocks.getMarkPage,
  getLiveMarkPages: mocks.getLiveMarkPages,
  markTabId: mocks.markTabId,
  onMarkPageCreated: mocks.onMarkPageCreated,
  selectMarkPage: mocks.selectMarkPage,
  getActiveMarkPage: mocks.getActiveMarkPage,
  closeMarkBrowser: mocks.closeMarkBrowser,
}));

vi.mock('../server/computerUse', () => ({
  isComputerUseAborted: mocks.isComputerUseAborted,
}));

vi.mock('../server/markHandoff', () => ({
  guardMarkPage: mocks.guardMarkPage,
  markPagePaused: mocks.markPagePaused,
}));

vi.mock('../server/agentBrowser', () => ({
  noteExternalCursor: mocks.noteExternalCursor,
}));

import {
  cancelLearnRecording,
  getLearnRecordingStatus,
  recordUserBrowserActionFallback,
  replayLearnedBrowserSteps,
  startLearnRecording,
} from '../server/learnRecorder';
import type { LearnedWorkflowStep } from '../shared/types';

class FakeLocator {
  box = { x: 0, y: 0, width: 20, height: 10 };
  click = vi.fn(async () => {});
  fill = vi.fn(async () => {});
  selectOption = vi.fn(async () => {});
  press = vi.fn(async () => {});
  scrollIntoViewIfNeeded = vi.fn(async () => {});
  boundingBox = vi.fn(async () => this.box);
  count = vi.fn(async () => this.countValue);
  constructor(public countValue = 0) {}
}

interface Harness {
  context: FakeContext | null;
  activePage: FakePage | null;
  pageCreatedHandlers: Set<(page: any) => void>;
  emitCreated: (page: FakePage) => void;
}

let harness: Harness;

class FakePage {
  closed = false;
  locators = new Map<string, FakeLocator>();
  exposed = new Map<string, (payload: any) => void>();
  listeners = new Map<string, Array<(...args: any[]) => void>>();
  mouse = {
    move: vi.fn(async () => {}),
    down: vi.fn(async () => {}),
    up: vi.fn(async () => {}),
    click: vi.fn(async () => {}),
    wheel: vi.fn(async () => {}),
  };
  keyboard = {
    press: vi.fn(async () => {}),
    type: vi.fn(async () => {}),
    insertText: vi.fn(async () => {}),
  };
  goto = vi.fn(async (url: string) => {
    this._url = url;
    return null;
  });
  getByTestId = vi.fn((id: string) => this.locatorFor('testid:' + id));
  getByRole = vi.fn((role: string, opts?: { name?: string }) => this.locatorFor('role:' + role + ':' + (opts?.name ?? '')));
  getByLabel = vi.fn((label: string) => this.locatorFor('label:' + label));
  getByPlaceholder = vi.fn((placeholder: string) => this.locatorFor('placeholder:' + placeholder));
  locator = vi.fn((selector: string) => this.locatorFor('css:' + selector));
  exposeFunction = vi.fn(async (name: string, fn: (payload: any) => void) => {
    if (this.exposed.has(name)) throw new Error('"' + name + '" has been already exposed');
    this.exposed.set(name, fn);
  });
  evaluate = vi.fn(async (..._args: any[]) => undefined);
  private _frame: { url: () => string };

  constructor(public idLabel: string, private _url = 'https://example.test/form') {
    this._frame = { url: () => this._url };
  }

  url(): string { return this._url; }
  async title(): Promise<string> { return 'Example'; }
  isClosed(): boolean { return this.closed; }
  viewportSize() { return { width: 1280, height: 800 }; }
  mainFrame() { return this._frame; }

  on(event: string, cb: (...args: any[]) => void): this {
    const arr = this.listeners.get(event) ?? [];
    arr.push(cb);
    this.listeners.set(event, arr);
    return this;
  }

  emit(event: string, ...args: any[]): void {
    for (const cb of [...(this.listeners.get(event) ?? [])]) cb(...args);
  }

  locatorFor(key: string): FakeLocator {
    let loc = this.locators.get(key);
    if (!loc) {
      loc = new FakeLocator(0);
      this.locators.set(key, loc);
    }
    return loc;
  }

  register(key: string, box?: { x: number; y: number; width: number; height: number }): FakeLocator {
    const loc = new FakeLocator(1);
    if (box) loc.box = box;
    this.locators.set(key, loc);
    return loc;
  }

  emitDom(payload: Record<string, unknown>): void {
    const fn = this.exposed.get('__markLearnRecord');
    fn?.({ sessionId: getLearnRecordingStatus().sessionId, ...payload });
  }

  close = vi.fn(async (): Promise<void> => {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  });
}

class FakeContext {
  addInitScript = vi.fn(async () => {});
  listeners = new Map<string, Array<(page: any) => void>>();
  removeListener = vi.fn((event: string, cb: (page: any) => void) => {
    const arr = this.listeners.get(event) ?? [];
    this.listeners.set(event, arr.filter((fn) => fn !== cb));
  });

  constructor(public pageList: FakePage[] = []) {}

  pages(): FakePage[] {
    return this.pageList.filter((p) => !p.isClosed());
  }

  newPage = vi.fn(async (): Promise<FakePage> => {
    const page = new FakePage('tab-' + (this.pageList.length + 1));
    this.pageList.push(page);
    harness.activePage = page;
    this.emit('page', page);
    harness.emitCreated(page);
    return page;
  });

  on(event: string, cb: (page: any) => void): this {
    const arr = this.listeners.get(event) ?? [];
    arr.push(cb);
    this.listeners.set(event, arr);
    return this;
  }

  emit(event: string, page: FakePage): void {
    for (const cb of [...(this.listeners.get(event) ?? [])]) cb(page);
  }
}

let page1: FakePage;
let context: FakeContext;
let profileDir = '';
let stepCounter = 0;

function mkStep(kind: LearnedWorkflowStep['kind'], extra: Partial<LearnedWorkflowStep> = {}): LearnedWorkflowStep {
  return { id: 'replay-step-' + (++stepCounter), kind, label: kind, timestamp: 1, ...extra };
}

beforeEach(() => {
  cancelLearnRecording();
  profileDir = fs.mkdtempSync(path.join('/tmp/opencode', 'mark-learn-polish-test-'));
  process.env.MARK_BROWSER_GECKO_PROFILE_DIR = profileDir;

  const pageCreatedHandlers = new Set<(page: any) => void>();
  harness = {
    context: null,
    activePage: null,
    pageCreatedHandlers,
    emitCreated: (page) => {
      for (const cb of [...pageCreatedHandlers]) cb(page);
    },
  };

  page1 = new FakePage('tab-1');
  context = new FakeContext([page1]);
  harness.context = context;
  harness.activePage = page1;

  for (const fn of [
    mocks.getMarkContext, mocks.getMarkPage, mocks.getLiveMarkPages, mocks.markTabId,
    mocks.onMarkPageCreated, mocks.selectMarkPage, mocks.guardMarkPage, mocks.markPagePaused,
    mocks.noteExternalCursor, mocks.getActiveMarkPage, mocks.isComputerUseAborted, mocks.closeMarkBrowser,
  ]) {
    fn.mockReset();
  }
  mocks.getMarkPage.mockImplementation(async (tabId?: string) => {
    if (tabId) {
      const found = context.pageList.find((p) => p.idLabel === tabId && !p.isClosed());
      if (!found) throw new Error('Mark browser tab "' + tabId + '" not found among open tabs');
      harness.activePage = found;
      return found;
    }
    if (!harness.activePage || harness.activePage.isClosed()) {
      harness.activePage = context.pages()[0] ?? null;
    }
    return harness.activePage;
  });
  mocks.getMarkContext.mockResolvedValue(context);
  mocks.getLiveMarkPages.mockImplementation(() => context.pages());
  mocks.markTabId.mockImplementation((page: any) => page?.idLabel ?? '');
  mocks.selectMarkPage.mockImplementation((page: any) => {
    harness.activePage = page;
  });
  mocks.onMarkPageCreated.mockImplementation((cb: (page: any) => void) => {
    pageCreatedHandlers.add(cb);
    return () => { pageCreatedHandlers.delete(cb); };
  });
  mocks.guardMarkPage.mockResolvedValue({ allowed: true });
  mocks.markPagePaused.mockReturnValue(false);
  mocks.isComputerUseAborted.mockReturnValue(false);
  mocks.getActiveMarkPage.mockImplementation(() => (harness.activePage && !harness.activePage.isClosed() ? harness.activePage : null));
  mocks.closeMarkBrowser.mockResolvedValue(undefined);
});

afterEach(() => {
  cancelLearnRecording();
  delete process.env.MARK_BROWSER_GECKO_PROFILE_DIR;
  if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// specialtyLearn: lossless fuzz + stored-draft scrubbing
// ---------------------------------------------------------------------------

describe('specialtyLearn polish', () => {
  const navigate = (url: string): HandoffAction => ({ type: 'navigate', url });
  const fill = (selector: string, value: string): HandoffAction => ({ type: 'fill', selector, value });
  const click = (selector: string): HandoffAction => ({ type: 'click', selector });
  const secret: HandoffAction = { type: 'fill_vault_secret', selector: '#pw', secretId: 'vault-9' };
  const approval: HandoffAction = { type: 'pause_for_approval', approvalKind: 'payment_challenge' };

  it('round-trips seeded random batches and never places a boundary inside a composite', () => {
    let seed = 123456789;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const alphabet: HandoffAction[] = [
      navigate('https://example.com/a'),
      navigate('https://example.com/b'),
      fill('#q', 'one'),
      fill('#q', 'two'),
      fill('#city', 'Lisbon'),
      click('#go'),
      click('#save'),
      { type: 'press', key: 'Enter' },
      { type: 'wait', ms: 100 },
      { type: 'wait', ms: 250 },
      { type: 'scroll', deltaY: 300 },
      { type: 'extract' },
      secret,
      approval,
    ];
    for (let trial = 0; trial < 300; trial++) {
      const len = Math.floor(rand() * 18);
      const actions: HandoffAction[] = [];
      for (let i = 0; i < len; i++) actions.push({ ...alphabet[Math.floor(rand() * alphabet.length)] });
      const compressed = compressActions(actions);
      expect(expandActions(compressed)).toEqual(actions);
      for (const c of compressed) {
        if (!isCompositeAction(c)) continue;
        expect(c.composite.steps.length).toBeGreaterThanOrEqual(2);
        for (const s of c.composite.steps) {
          expect(s.type).not.toBe('fill_vault_secret');
          expect(s.type).not.toBe('pause_for_approval');
        }
      }
    }
  });

  it('scrubs token-shaped secrets from stored draft steps, name, and description', () => {
    const actions: HandoffAction[] = [
      navigate('https://example.com/cb?token=tok-secret-value-123&next=/home'),
      fill('#note', 'paste sk-1234567890abcdefghij and Bearer abcdefgh12345678 here'),
      { ...click('#go'), label: 'Run AKIAIOSFODNN7EXAMPLE now' },
    ];
    const result = considerSpecialtyCapture({
      actions,
      ok: true,
      explicitName: 'Deploy sk-1234567890abcdefghij',
      description: 'Uses eyJaaaaaaaaaa.bbbbbbbbbb.cccccccccc',
    });
    if (!result.draft) throw new Error('expected a draft');
    const stored = JSON.stringify(result.draft);
    expect(stored).not.toContain('sk-1234567890abcdefghij');
    expect(stored).not.toContain('abcdefgh12345678');
    expect(stored).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(stored).not.toContain('eyJaaaaaaaaaa');
    expect(stored).not.toContain('tok-secret-value-123');
    expect(result.draft.steps).toHaveLength(3);
    // Ordinary values survive untouched, and a vault ref (not secret
    // material) is preserved so replay can detokenize at execution time.
    const plain = considerSpecialtyCapture({
      actions: [navigate('https://example.com/trips'), fill('#dest', 'Lisbon'), click('#book')],
      ok: true,
      explicitName: 'Book a trip',
    });
    if (!plain.draft) throw new Error('expected a draft');
    expect(JSON.parse(plain.draft.steps[1]).value).toBe('Lisbon');
    const withSecret = considerSpecialtyCapture({
      actions: [navigate('https://example.com/login'), secret, click('#signin')],
      ok: true,
      explicitName: 'Sign in',
    });
    if (!withSecret.draft) throw new Error('expected a draft');
    expect(JSON.parse(withSecret.draft.steps[1]).secretId).toBe('vault-9');
  });
});

// ---------------------------------------------------------------------------
// learnIntent polish
// ---------------------------------------------------------------------------

describe('learnIntent polish', () => {
  it('matches first-person want/need requests naming a workflow', () => {
    expect(matchWorkflowExecutionIntent('I want to run the Client Response workflow')).toEqual({
      matched: true, query: 'Client Response', args: '',
    });
    expect(matchWorkflowExecutionIntent('I need to execute workflow Client Response for Acme')).toEqual({
      matched: true, query: 'Client Response', args: 'for Acme',
    });
  });

  it('matches underscore workflow names in both forms', () => {
    expect(matchWorkflowExecutionIntent('run the client_response workflow')).toEqual({
      matched: true, query: 'client_response', args: '',
    });
    expect(matchWorkflowExecutionIntent('run workflow client_response')).toEqual({
      matched: true, query: 'client_response', args: '',
    });
  });

  it('still rejects reported desire, generic runs, and word-boundary traps', () => {
    const unmatched = { matched: false, query: '', args: '' };
    expect(matchWorkflowExecutionIntent('She wants to run the Client Response workflow tomorrow')).toEqual(unmatched);
    expect(matchWorkflowExecutionIntent('I want to run the tests')).toEqual(unmatched);
    expect(matchWorkflowExecutionIntent('I want to execute this script')).toEqual(unmatched);
  });
});

// ---------------------------------------------------------------------------
// learnRecorder polish: classification accuracy + replay honesty
// ---------------------------------------------------------------------------

describe('learnRecorder classification polish', () => {
  const vp = { width: 1280, height: 800 };

  it('keeps ordinary shipping fields as plain fills (pin is a word, not a substring)', async () => {
    await startLearnRecording();
    page1.emitDom({
      kind: 'fill', value: '90210',
      target: { role: 'textbox', label: 'Shipping ZIP', name: 'Shipping ZIP', id: 'shipping-zip', cssSelector: '#shipzip', tagName: 'INPUT', inputType: 'text', x: 1, y: 2, viewport: vp },
    });
    const steps = getLearnRecordingStatus().steps;
    expect(steps).toHaveLength(1);
    expect(steps[0].kind).toBe('fill');
    expect(steps[0].value).toBe('90210');
  });

  it('records passphrase, private-key, and seed-phrase fields as fill_secret with no stored value', async () => {
    await startLearnRecording();
    page1.emitDom({
      kind: 'fill', value: 'correct horse battery staple',
      target: { role: 'textbox', label: 'Passphrase', cssSelector: '#passphrase', tagName: 'INPUT', inputType: 'text', x: 1, y: 2, viewport: vp },
    });
    page1.emitDom({
      kind: 'fill', value: '-----BEGIN PRIVATE KEY----- abc',
      target: { role: 'textbox', name: 'Private key', cssSelector: '#privkey', tagName: 'TEXTAREA', x: 1, y: 2, viewport: vp },
    });
    page1.emitDom({
      kind: 'fill', value: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
      target: { role: 'textbox', label: 'Seed phrase', cssSelector: '#seed', tagName: 'TEXTAREA', x: 1, y: 2, viewport: vp },
    });
    const steps = getLearnRecordingStatus().steps;
    expect(steps.map((s) => s.kind)).toEqual(['fill_secret', 'fill_secret', 'fill_secret']);
    for (const s of steps) expect(s.value).toBeUndefined();
    const serialized = JSON.stringify(steps);
    expect(serialized).not.toContain('correct horse');
    expect(serialized).not.toContain('BEGIN PRIVATE KEY');
    expect(serialized).not.toContain('legal winner');
    expect(steps[0].secretHint?.toLowerCase()).toContain('passphrase');
  });

  it('still records a standalone PIN field as fill_secret', async () => {
    await startLearnRecording();
    page1.emitDom({
      kind: 'fill', value: '135790',
      target: { role: 'textbox', label: 'PIN', cssSelector: '#pin', tagName: 'INPUT', inputType: 'tel', x: 1, y: 2, viewport: vp },
    });
    const steps = getLearnRecordingStatus().steps;
    expect(steps[0].kind).toBe('fill_secret');
    expect(steps[0].value).toBeUndefined();
  });

  it('records a sensitive select as fill_secret without its value', async () => {
    await startLearnRecording();
    page1.emitDom({
      kind: 'select', value: '4111111111111111',
      target: { role: 'combobox', label: 'Card number', cssSelector: '#ccsel', tagName: 'SELECT', x: 1, y: 2, viewport: vp },
    });
    const steps = getLearnRecordingStatus().steps;
    expect(steps[0].kind).toBe('fill_secret');
    expect(JSON.stringify(steps)).not.toContain('4111111111111111');
  });

  it('does not collapse a submit on a different button onto the preceding click', async () => {
    await startLearnRecording();
    const clickTarget = { role: 'button', name: 'Save draft', cssSelector: '#save-draft', tagName: 'BUTTON', x: 1, y: 2, viewport: vp };
    const submitTarget = { role: 'button', name: 'Send', cssSelector: '#send', tagName: 'BUTTON', x: 3, y: 4, viewport: vp };
    page1.emitDom({ kind: 'click', target: clickTarget });
    page1.emitDom({ kind: 'submit', target: submitTarget });
    const steps = getLearnRecordingStatus().steps;
    expect(steps.map((s) => s.kind)).toEqual(['click', 'submit']);
    expect(steps[0].target?.cssSelector).toBe('#save-draft');
    expect(steps[1].target?.cssSelector).toBe('#send');
  });

  it('rejects data: and javascript: fallback navigations instead of storing them', async () => {
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'navigate', url: 'data:text/html,<script>1</script>' });
    recordUserBrowserActionFallback({ kind: 'navigate', url: 'javascript:alert(1)' });
    expect(getLearnRecordingStatus().steps).toHaveLength(0);
  });
});

describe('learnRecorder replay honesty polish', () => {
  it('reports a completed step ok (once) when a gate appears right after it, and still pauses', async () => {
    const saveLoc = page1.register('role:button:Save');
    let gateOpen = true;
    saveLoc.click.mockImplementation(async () => {
      gateOpen = false;
    });
    mocks.guardMarkPage.mockImplementation(async () => (gateOpen ? { allowed: true } : { allowed: false, message: 'Verification needed' }));

    const calls: Array<{ index: number; status: string }> = [];
    const result = await replayLearnedBrowserSteps([
      mkStep('click', { target: { role: 'button', name: 'Save' } }),
      mkStep('navigate', { url: 'https://example.test/after' }),
    ], { onStep: (index, _s, status) => calls.push({ index, status }) });

    expect(result.ok).toBe(false);
    expect(result.pausedForVerification).toBe(true);
    expect(result.completedCount).toBe(1);
    expect(result.failedStepIndex).toBeUndefined();
    // The click succeeded: exactly one ok report for step 0, never ok+paused.
    expect(calls).toEqual([{ index: 0, status: 'ok' }]);
    expect(page1.goto).not.toHaveBeenCalled();
  });

  it('fails a submit whose target cannot be located instead of blindly pressing Enter', async () => {
    const calls: string[] = [];
    const result = await replayLearnedBrowserSteps([
      mkStep('submit', { target: { cssSelector: '#missing-submit', tagName: 'BUTTON' } }),
    ], { onStep: (_i, _s, status) => calls.push(status) });
    expect(result.ok).toBe(false);
    expect(result.failedStepIndex).toBe(0);
    expect(calls).toEqual(['failed']);
    expect(page1.keyboard.press).not.toHaveBeenCalled();
  });

  it('reports a malformed object step as failed via onStep', async () => {
    const calls: Array<{ index: number; status: string }> = [];
    const result = await replayLearnedBrowserSteps([
      { id: 'bad-1' } as unknown as LearnedWorkflowStep,
    ], { onStep: (index, _s, status) => calls.push({ index, status }) });
    expect(result.ok).toBe(false);
    expect(result.failedStepIndex).toBe(0);
    expect(result.error).toMatch(/malformed|Unsupported/i);
    expect(calls).toEqual([{ index: 0, status: 'failed' }]);
  });
});
