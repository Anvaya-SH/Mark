import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Isolated mocked-Playwright suite: the Mark Browser modules are mocked, so
// no real Firefox, live site, or user profile is ever touched. The profile
// env still points at a throwaway dir under /tmp/opencode, matching the
// real browser's isolation contract.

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
  addLearnRecordingNote,
  cancelLearnRecording,
  getLearnRecordingStatus,
  recordUserBrowserActionFallback,
  replayLearnedBrowserSteps,
  startLearnRecording,
  stopLearnRecording,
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
  getByTestId = vi.fn((id: string) => this.locatorFor(`testid:${id}`));
  getByRole = vi.fn((role: string, opts?: { name?: string }) => this.locatorFor(`role:${role}:${opts?.name ?? ''}`));
  getByLabel = vi.fn((label: string) => this.locatorFor(`label:${label}`));
  getByPlaceholder = vi.fn((placeholder: string) => this.locatorFor(`placeholder:${placeholder}`));
  locator = vi.fn((selector: string) => this.locatorFor(`css:${selector}`));
  exposeFunction = vi.fn(async (name: string, fn: (payload: any) => void) => {
    if (this.exposed.has(name)) throw new Error(`"${name}" has been already exposed`);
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

interface Harness {
  context: FakeContext | null;
  activePage: FakePage | null;
  pageCreatedHandlers: Set<(page: any) => void>;
  emitCreated: (page: FakePage) => void;
}

let harness: Harness;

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
    const page = new FakePage(`tab-${this.pageList.length + 1}`);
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
  return { id: `replay-step-${++stepCounter}`, kind, label: kind, timestamp: 1, ...extra };
}

beforeEach(() => {
  cancelLearnRecording();
  profileDir = fs.mkdtempSync(path.join('/tmp/opencode', 'mark-learn-recorder-test-'));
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
      if (!found) throw new Error(`Mark browser tab "${tabId}" not found among open tabs`);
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

describe('learn recording lifecycle', () => {
  it('starts by launching/attaching the isolated Mark Browser observer, idempotently', async () => {
    const started = await startLearnRecording();
    expect(process.env.MARK_BROWSER_GECKO_PROFILE_DIR).toContain('/tmp/opencode/');
    expect(started.active).toBe(true);
    expect(started.sessionId).toBeTruthy();
    expect(started.tabId).toBe('tab-1');
    expect(started.stepCount).toBe(0);
    expect(context.addInitScript).toHaveBeenCalledTimes(1);
    expect(page1.exposeFunction).toHaveBeenCalledWith('__markLearnRecord', expect.any(Function));
    expect(page1.evaluate).toHaveBeenCalledWith(expect.stringContaining(started.sessionId as string));

    const again = await startLearnRecording();
    expect(again.sessionId).toBe(started.sessionId);
    expect(context.addInitScript).toHaveBeenCalledTimes(1);
  });

  it('records notes, then stop returns steps + suggested instructions and deactivates', async () => {
    await startLearnRecording();
    const noted = addLearnRecordingNote('  Check the totals  ');
    expect(noted.stepCount).toBe(1);
    expect(noted.steps[0]).toMatchObject({ kind: 'agent_note', value: 'Check the totals', label: 'Check the totals' });
    expect(addLearnRecordingNote('   ').stepCount).toBe(1);

    const stopped = await stopLearnRecording();
    expect(stopped.state.active).toBe(false);
    expect(stopped.steps).toHaveLength(1);
    expect(stopped.suggestedInstructions).toContain('1. Note: Check the totals');
    // Post-stop fallback input is ignored.
    recordUserBrowserActionFallback({ kind: 'click', x: 1, y: 2 });
    expect(getLearnRecordingStatus().steps).toHaveLength(1);
  });

  it('cancel discards the recording and disables capture', async () => {
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'click', x: 10, y: 20 });
    addLearnRecordingNote('discard me');
    const cancelled = cancelLearnRecording();
    expect(cancelled).toMatchObject({ active: false, sessionId: null, startedAt: null, tabId: null, stepCount: 0, steps: [] });
    recordUserBrowserActionFallback({ kind: 'click', x: 10, y: 20 });
    expect(getLearnRecordingStatus().stepCount).toBe(0);
  });

  it('fallback is a no-op while not recording, and stop while idle is harmless', async () => {
    recordUserBrowserActionFallback({ kind: 'navigate', url: 'https://example.test/nope' });
    expect(getLearnRecordingStatus()).toMatchObject({ active: false, stepCount: 0 });
    const stopped = await stopLearnRecording();
    expect(stopped).toMatchObject({ steps: [], suggestedInstructions: '' });
    expect(stopped.state.active).toBe(false);
  });

  it('captures new tabs created during recording exactly once', async () => {
    await startLearnRecording();
    const created = await context.newPage();
    await vi.waitFor(() => expect(getLearnRecordingStatus().steps.filter((s) => s.kind === 'new_tab')).toHaveLength(1));
    expect(created.idLabel).toBe('tab-2');
    expect(getLearnRecordingStatus().steps).toHaveLength(1);
  });
});

describe('DOM vs fallback de-duplication', () => {
  it('prefers the rich semantic DOM target over an earlier coordinate fallback', async () => {
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'click', x: 100, y: 200, viewport: { width: 1280, height: 800 } });
    expect(getLearnRecordingStatus().steps[0].target).toMatchObject({ x: 100, y: 200 });

    page1.emitDom({
      kind: 'click', x: 110, y: 210,
      target: { role: 'button', name: 'Save', cssSelector: '#save', tagName: 'BUTTON', x: 110, y: 210, viewport: { width: 1280, height: 800 } },
    });
    const steps = getLearnRecordingStatus().steps;
    expect(steps).toHaveLength(1);
    expect(steps[0].target).toMatchObject({ cssSelector: '#save', role: 'button', name: 'Save' });
    expect(steps[0].label).toContain('Save');

    // A late fallback duplicate of the same click is dropped.
    recordUserBrowserActionFallback({ kind: 'click', x: 999, y: 999 });
    expect(getLearnRecordingStatus().steps).toHaveLength(1);
  });

  it('keeps a coordinate scroll fallback when no DOM event fires (canvas/wheel)', async () => {
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'scroll', x: 10, y: 20, deltaY: 300, viewport: { width: 1280, height: 800 } });
    const steps = getLearnRecordingStatus().steps;
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ kind: 'scroll', deltaY: 300 });
    expect(steps[0].target).toMatchObject({ x: 10, y: 20 });
  });

  it('replaces a fallback navigation with the landed DOM navigation URL', async () => {
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'navigate', url: 'https://example.test/start' });
    page1.emitDom({ kind: 'navigate', url: 'https://example.test/final' });
    const steps = getLearnRecordingStatus().steps;
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ kind: 'navigate', url: 'https://example.test/final' });
  });

  it('collapses a submit event onto the preceding submit-button click', async () => {
    await startLearnRecording();
    const target = { role: 'button', name: 'Send', cssSelector: '#send', tagName: 'BUTTON', x: 10, y: 20, viewport: { width: 1280, height: 800 } };
    page1.emitDom({ kind: 'click', target });
    page1.emitDom({ kind: 'submit', target });
    const steps = getLearnRecordingStatus().steps;
    expect(steps).toHaveLength(1);
    expect(steps[0].kind).toBe('submit');
  });

  it('keeps rapid fills on different fields as separate steps', async () => {
    await startLearnRecording();
    page1.emitDom({ kind: 'fill', value: 'a@b.c', target: { role: 'textbox', name: 'Email', cssSelector: '#email', tagName: 'INPUT', x: 1, y: 2, viewport: { width: 1280, height: 800 } } });
    page1.emitDom({ kind: 'fill', value: 'Ada', target: { role: 'textbox', name: 'Name', cssSelector: '#name', tagName: 'INPUT', x: 3, y: 4, viewport: { width: 1280, height: 800 } } });
    const steps = getLearnRecordingStatus().steps;
    expect(steps.map((s) => s.kind)).toEqual(['fill', 'fill']);
    expect(steps.map((s) => s.value)).toEqual(['a@b.c', 'Ada']);
  });
});

describe('secret redaction', () => {
  it('records password, OTP, and api-key fields as fill_secret with no stored value', async () => {
    await startLearnRecording();
    page1.emitDom({
      kind: 'fill', value: 'hunter2-secret',
      target: { role: 'textbox', name: 'Password', label: 'Password', cssSelector: '#pw', tagName: 'INPUT', inputType: 'password', x: 1, y: 2, viewport: { width: 1280, height: 800 } },
    });
    page1.emitDom({
      kind: 'fill', value: '918273',
      target: { role: 'textbox', name: 'Code', cssSelector: '#otp', tagName: 'INPUT', inputType: 'text', autocomplete: 'one-time-code', x: 1, y: 2, viewport: { width: 1280, height: 800 } },
    });
    page1.emitDom({
      kind: 'fill', value: 'sk-1234567890abcdefghij',
      target: { role: 'textbox', name: 'API key', cssSelector: '#key', tagName: 'INPUT', inputType: 'text', nameAttr: 'api_key', x: 1, y: 2, viewport: { width: 1280, height: 800 } },
    });
    page1.emitDom({
      kind: 'fill', value: 'a@b.c',
      target: { role: 'textbox', name: 'Email', cssSelector: '#email', tagName: 'INPUT', inputType: 'text', x: 1, y: 2, viewport: { width: 1280, height: 800 } },
    });

    const steps = getLearnRecordingStatus().steps;
    expect(steps.map((s) => s.kind)).toEqual(['fill_secret', 'fill_secret', 'fill_secret', 'fill']);
    expect(steps[0].value).toBeUndefined();
    expect(steps[0].secretHint).toContain('password');
    expect(steps[1].secretHint).toContain('one-time');
    expect(steps[2].secretHint).toContain('api_key');
    expect(steps[3].value).toBe('a@b.c');
    const serialized = JSON.stringify(steps);
    expect(serialized).not.toContain('hunter2-secret');
    expect(serialized).not.toContain('918273');
    expect(serialized).not.toContain('sk-1234567890abcdefghij');
  });

  it('scrubs token-shaped strings from fallback fills and DOM labels', async () => {
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'fill', text: 'paste sk-1234567890abcdefghij here' });
    let steps = getLearnRecordingStatus().steps;
    expect(steps[0].value).toContain('[REDACTED');
    expect(JSON.stringify(steps)).not.toContain('sk-1234567890abcdefghij');

    page1.emitDom({
      kind: 'click',
      target: { role: 'button', name: 'Run sk-1234567890abcdefghij now', cssSelector: '#run', tagName: 'BUTTON', x: 1, y: 2, viewport: { width: 1280, height: 800 } },
    });
    steps = getLearnRecordingStatus().steps;
    expect(JSON.stringify(steps)).not.toContain('sk-1234567890abcdefghij');
    expect(steps[1].label).toContain('[REDACTED');
  });
});

describe('verification handling while recording', () => {
  it('appends a pause_for_verification step when the page hits a gate', async () => {
    mocks.guardMarkPage.mockResolvedValue({ allowed: false, message: 'Verification needed', reason: 'challenge' });
    await startLearnRecording();
    page1.emitDom({ kind: 'navigate', url: 'https://example.test/gated' });
    await vi.waitFor(() => {
      expect(getLearnRecordingStatus().steps.some((s) => s.kind === 'pause_for_verification')).toBe(true);
    });
    const status = getLearnRecordingStatus();
    expect(status.pausedForVerification).toBe(true);
    expect(status.steps.map((s) => s.kind)).toEqual(['navigate', 'pause_for_verification']);
  });

  it('stop performs a final verification probe before returning steps', async () => {
    mocks.guardMarkPage.mockResolvedValue({ allowed: false, message: 'Verification needed', reason: 'challenge' });
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'navigate', url: 'https://example.test/gated' });
    await vi.waitFor(() => {
      expect(getLearnRecordingStatus().steps.some((s) => s.kind === 'pause_for_verification')).toBe(true);
    });
    const stopped = await stopLearnRecording();
    expect(stopped.steps[stopped.steps.length - 1].kind).toBe('pause_for_verification');
    expect(stopped.suggestedInstructions).toContain('Pause and complete verification manually');
  });
});

describe('semantic replay', () => {
  it('replays navigate/fill/click/press/scroll/select/submit in order with cursor updates', async () => {
    const emailLoc = page1.register('testid:email');
    const saveLoc = page1.register('role:button:Save', { x: 100, y: 40, width: 20, height: 10 });
    const countryLoc = page1.register('css:#country');
    const submitLoc = page1.register('testid:submit-btn');

    const calls: Array<{ index: number; status: string }> = [];
    const steps: LearnedWorkflowStep[] = [
      mkStep('navigate', { url: 'https://example.test/form' }),
      mkStep('fill', { value: 'a@b.c', target: { testId: 'email', role: 'textbox', name: 'Email', tagName: 'INPUT' } }),
      mkStep('click', { target: { role: 'button', name: 'Save', tagName: 'BUTTON' } }),
      mkStep('press', { key: 'Enter' }),
      mkStep('scroll', { deltaY: 250, target: { x: 300, y: 200, viewport: { width: 1280, height: 800 } } }),
      mkStep('select', { value: 'CA', target: { cssSelector: '#country', role: 'combobox', name: 'Country', tagName: 'SELECT' } }),
      mkStep('submit', { target: { testId: 'submit-btn', role: 'button', name: 'Send' } }),
      mkStep('agent_note', { label: 'done', value: 'done' }),
    ];

    const result = await replayLearnedBrowserSteps(steps, {
      onStep: (index, _step, status) => calls.push({ index, status }),
    });

    expect(result.ok).toBe(true);
    expect(result.completedCount).toBe(steps.length);
    expect(calls.map((c) => c.status)).toEqual(steps.map(() => 'ok'));
    expect(page1.goto).toHaveBeenCalledWith('https://example.test/form', { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(emailLoc.fill).toHaveBeenCalledWith('a@b.c', { timeout: 5000 });
    expect(saveLoc.click).toHaveBeenCalled();
    expect(page1.keyboard.press).toHaveBeenCalledWith('Enter');
    expect(page1.mouse.wheel).toHaveBeenCalledWith(0, 250);
    expect(countryLoc.selectOption).toHaveBeenCalledWith('CA', { timeout: 5000 });
    expect(submitLoc.click).toHaveBeenCalled();
    // Locator click without recorded coords updates the agent cursor from
    // the live bounding box (100 + 20/2, 40 + 10/2); scroll also moves it.
    expect(mocks.noteExternalCursor).toHaveBeenCalledWith(110, 45, true);
    expect(mocks.noteExternalCursor).toHaveBeenCalledWith(300, 200, false);
  });

  it('substitutes {{parameter}} placeholders in fills and navigations', async () => {
    const emailLoc = page1.register('testid:email');
    const result = await replayLearnedBrowserSteps([
      mkStep('navigate', { url: 'https://example.test/users/{{userId}}' }),
      mkStep('fill', { value: '{{email}}', target: { testId: 'email' } }),
    ], { parameters: { userId: '42', email: 'x@y.z' } });
    expect(result.ok).toBe(true);
    expect(page1.goto).toHaveBeenCalledWith('https://example.test/users/42', expect.anything());
    expect(emailLoc.fill).toHaveBeenCalledWith('x@y.z', { timeout: 5000 });
  });

  it('falls back to scaled coordinates only when no semantic locator resolves', async () => {
    const result = await replayLearnedBrowserSteps([
      mkStep('click', { target: { x: 100, y: 50, viewport: { width: 640, height: 400 } } }),
    ]);
    expect(result.ok).toBe(true);
    expect(page1.mouse.click).toHaveBeenCalledWith(200, 100);
    expect(mocks.noteExternalCursor).toHaveBeenCalledWith(200, 100, true);
  });

  it('fails cleanly when a click target cannot be located and has no coordinates', async () => {
    const calls: string[] = [];
    const result = await replayLearnedBrowserSteps([
      mkStep('click', { target: { cssSelector: '#missing', tagName: 'BUTTON' } }),
    ], { onStep: (_i, _s, status) => calls.push(status) });
    expect(result.ok).toBe(false);
    expect(result.failedStepIndex).toBe(0);
    expect(result.error).toMatch(/Could not locate click target/);
    expect(calls).toEqual(['failed']);
  });

  it('opens a new tab, navigates it, then switches back for later steps', async () => {
    const saveLoc = page1.register('role:button:Save');
    const result = await replayLearnedBrowserSteps([
      mkStep('new_tab', { url: 'https://example.test/new' }),
      mkStep('tab_switch', { tabId: 'tab-1' }),
      mkStep('click', { target: { role: 'button', name: 'Save' } }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.completedCount).toBe(3);
    expect(context.newPage).toHaveBeenCalledTimes(1);
    const newPage = context.pageList[1];
    expect(newPage.goto).toHaveBeenCalledWith('https://example.test/new', expect.anything());
    expect(mocks.getMarkPage).toHaveBeenCalledWith('tab-1');
    expect(saveLoc.click).toHaveBeenCalled();
  });
});

describe('replay pauses', () => {
  it('always pauses on fill_secret even when parameters supply a value, and never types it', async () => {
    const pwLoc = page1.register('testid:pw');
    const calls: Array<{ index: number; status: string }> = [];
    const result = await replayLearnedBrowserSteps([
      mkStep('fill_secret', { secretHint: 'password', value: 'should-never-be-typed', target: { testId: 'pw' } }),
      mkStep('navigate', { url: 'https://example.test/after' }),
    ], { parameters: { password: 's3cr3t-value' }, onStep: (index, _s, status) => calls.push({ index, status }) });
    expect(result.ok).toBe(false);
    expect(result.completedCount).toBe(0);
    expect(result.pausedReason).toBe('Secret field requires manual entry in Mark Browser.');
    expect(result.pausedForVerification).toBe(true);
    expect(result.pausedForSecret).toBe(true);
    expect(calls).toEqual([{ index: 0, status: 'paused' }]);
    expect(pwLoc.fill).not.toHaveBeenCalled();
    expect(page1.keyboard.type).not.toHaveBeenCalled();
    expect(page1.goto).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('s3cr3t-value');
    expect(JSON.stringify(result)).not.toContain('should-never-be-typed');
  });

  it('pauses on a recorded pause_for_verification step', async () => {
    const result = await replayLearnedBrowserSteps([
      mkStep('navigate', { url: 'https://example.test/a' }),
      mkStep('pause_for_verification', { label: 'Pause for verification: Turnstile' }),
      mkStep('navigate', { url: 'https://example.test/b' }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.pausedForVerification).toBe(true);
    expect(result.pausedReason).toContain('Turnstile');
    expect(result.completedCount).toBe(1);
    expect(page1.goto).toHaveBeenCalledTimes(1);
  });

  it('pauses immediately when the live page is verification-gated', async () => {
    mocks.guardMarkPage.mockResolvedValue({ allowed: false, message: 'Verification needed', reason: 'challenge' });
    const calls: string[] = [];
    const result = await replayLearnedBrowserSteps([
      mkStep('navigate', { url: 'https://example.test/gated' }),
    ], { onStep: (_i, _s, status) => calls.push(status) });
    expect(result.ok).toBe(false);
    expect(result.pausedForVerification).toBe(true);
    expect(result.pausedReason).toContain('Verification needed');
    expect(result.completedCount).toBe(0);
    expect(calls).toEqual(['paused']);
    expect(page1.goto).not.toHaveBeenCalled();
  });

  it('aborts cleanly on an aborted signal and handles an empty step list without launching', async () => {
    const empty = await replayLearnedBrowserSteps([]);
    expect(empty).toMatchObject({ ok: true, completedCount: 0 });
    expect(mocks.getMarkPage).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    const aborted = await replayLearnedBrowserSteps([
      mkStep('navigate', { url: 'https://example.test/a' }),
    ], { signal: controller.signal });
    expect(aborted.ok).toBe(false);
    expect(aborted.aborted).toBe(true);
    expect(aborted.error).toMatch(/aborted/i);
    expect(page1.goto).not.toHaveBeenCalled();
  });
});

describe('session/tab/frame isolation', () => {
  it('rejects DOM payloads with omitted, empty, or forged sessionId', async () => {
    await startLearnRecording();
    const fn = page1.exposed.get('__markLearnRecord');
    expect(fn).toBeTypeOf('function');
    const target = { cssSelector: '#x', tagName: 'BUTTON', x: 1, y: 2, viewport: { width: 1280, height: 800 } };
    fn?.({ kind: 'click', target });
    fn?.({ kind: 'click', sessionId: '', target });
    fn?.({ kind: 'click', sessionId: 'forged-session-id', target });
    expect(getLearnRecordingStatus().steps).toHaveLength(0);

    fn?.({ kind: 'click', sessionId: getLearnRecordingStatus().sessionId, target });
    expect(getLearnRecordingStatus().steps).toHaveLength(1);
  });

  it('server-binds the tab, and ignores subframes, cross-origin frames, background and archived tabs', async () => {
    await startLearnRecording();
    const fn = page1.exposed.get('__markLearnRecord');
    const sessionId = getLearnRecordingStatus().sessionId as string;
    const base = { tagName: 'BUTTON', x: 1, y: 2, viewport: { width: 1280, height: 800 } };
    // A forged tab claim cannot redirect the event: the tab is bound by
    // the server-side page closure, not by the payload.
    fn?.({ kind: 'click', sessionId, tabId: 'tab-2', target: { ...base, cssSelector: '#bound' } });
    let steps = getLearnRecordingStatus().steps;
    expect(steps).toHaveLength(1);
    expect(steps[0].tabId).toBe('tab-1');

    page1.emitDom({ kind: 'click', mainFrame: false, target: { ...base, cssSelector: '#sub' } });
    page1.emitDom({ kind: 'click', target: { ...base, cssSelector: '#evil', frameUrl: 'https://evil.example/frame' } });
    page1.emit('framenavigated', { url: () => 'https://example.test/subframe' });
    expect(getLearnRecordingStatus().steps).toHaveLength(1);

    // A background tab that was never the primary is never even attached.
    const bg = new FakePage('tab-2');
    expect(bg.exposed.size).toBe(0);
    bg.emitDom({ kind: 'click', target: { ...base, cssSelector: '#bg' } });
    expect(getLearnRecordingStatus().steps).toHaveLength(1);

    // Creating a tab adopts it as primary; the archived tab's events are
    // then rejected while the new primary tab's events are accepted.
    const created = await context.newPage();
    await vi.waitFor(() => {
      expect(getLearnRecordingStatus().steps.some((s) => s.kind === 'new_tab')).toBe(true);
    });
    const before = getLearnRecordingStatus().steps.length;
    page1.emitDom({ kind: 'click', target: { ...base, cssSelector: '#old-tab' } });
    expect(getLearnRecordingStatus().steps).toHaveLength(before);
    created.emitDom({ kind: 'click', target: { ...base, cssSelector: '#new-tab' } });
    steps = getLearnRecordingStatus().steps;
    expect(steps).toHaveLength(before + 1);
    expect(steps[steps.length - 1].tabId).toBe('tab-2');
  });
});

describe('flood and size caps', () => {
  it('caps recorded events at 25 per second', async () => {
    await startLearnRecording();
    for (let i = 0; i < 60; i++) {
      page1.emitDom({
        kind: 'click',
        target: { role: 'button', name: 'B' + i, cssSelector: '#flood-' + i, tagName: 'BUTTON', x: 1, y: 2, viewport: { width: 1280, height: 800 } },
      });
    }
    expect(getLearnRecordingStatus().steps).toHaveLength(25);
  });

  it('caps total recorded steps at MAX_LEARN_STEPS (250)', async () => {
    await startLearnRecording();
    vi.useFakeTimers();
    try {
      let now = Date.now();
      for (let i = 0; i < 280; i++) {
        page1.emitDom({
          kind: 'click',
          target: { role: 'button', name: 'B' + i, cssSelector: '#cap-' + i, tagName: 'BUTTON', x: 1, y: 2, viewport: { width: 1280, height: 800 } },
        });
        now += 50;
        vi.setSystemTime(now);
      }
    } finally {
      vi.useRealTimers();
    }
    const status = getLearnRecordingStatus();
    expect(status.steps).toHaveLength(250);
    expect(status.error).toContain('step limit');
  });

  it('bounds oversized fields before scrubbing/storage', async () => {
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'fill', text: 'a'.repeat(5000) });
    page1.emitDom({
      kind: 'click',
      target: { role: 'button', name: 'x'.repeat(5000), cssSelector: '#big', tagName: 'BUTTON', x: 1, y: 2, viewport: { width: 1280, height: 800 } },
    });
    const steps = getLearnRecordingStatus().steps;
    expect(steps[0].value?.length).toBeLessThanOrEqual(2000);
    expect(steps[1].target?.name?.length).toBeLessThanOrEqual(120);
    expect(steps[1].label.length).toBeLessThan(500);
  });
});

describe('expanded secret redaction', () => {
  it('treats PIN (tel), verification code (number), card (contentEditable), and expiry fields as secrets', async () => {
    await startLearnRecording();
    const vp = { width: 1280, height: 800 };
    page1.emitDom({ kind: 'fill', value: '135790', target: { role: 'textbox', label: 'PIN', cssSelector: '#pin', tagName: 'INPUT', inputType: 'tel', x: 1, y: 2, viewport: vp } });
    page1.emitDom({ kind: 'fill', value: '246810', target: { role: 'textbox', label: 'Verification code', cssSelector: '#vcode', tagName: 'INPUT', inputType: 'number', x: 1, y: 2, viewport: vp } });
    page1.emitDom({ kind: 'fill', value: '4111111111111111', target: { role: 'textbox', label: 'Card number', cssSelector: '#cc', tagName: 'DIV', contentEditable: true, x: 1, y: 2, viewport: vp } });
    page1.emitDom({ kind: 'fill', value: '12/30', target: { role: 'textbox', label: 'Expiry', cssSelector: '#exp', tagName: 'INPUT', inputType: 'text', autocomplete: 'cc-exp', x: 1, y: 2, viewport: vp } });

    const steps = getLearnRecordingStatus().steps;
    expect(steps.map((s) => s.kind)).toEqual(['fill_secret', 'fill_secret', 'fill_secret', 'fill_secret']);
    for (const step of steps) expect(step.value).toBeUndefined();
    expect(steps[0].secretHint?.toLowerCase()).toContain('pin');
    expect(steps[1].secretHint?.toLowerCase()).toContain('verification');
    expect(steps[2].secretHint?.toLowerCase()).toContain('card');
    expect(steps[3].secretHint?.toLowerCase()).toMatch(/card|expir/);
    const serialized = JSON.stringify(steps);
    expect(serialized).not.toContain('135790');
    expect(serialized).not.toContain('246810');
    expect(serialized).not.toContain('4111111111111111');
    expect(serialized).not.toContain('12/30');
  });

  it('records a flagged sensitive fallback fill as fill_secret without its text', async () => {
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'fill', text: '975310', sensitive: true, secretHint: 'PIN' });
    const steps = getLearnRecordingStatus().steps;
    expect(steps).toHaveLength(1);
    expect(steps[0].kind).toBe('fill_secret');
    expect(steps[0].value).toBeUndefined();
    expect(steps[0].secretHint).toBe('PIN');
    expect(steps[0].label).not.toContain('975310');
    expect(JSON.stringify(steps)).not.toContain('975310');
  });
});

describe('URL scrubbing', () => {
  it('scrubs sensitive query params, hash tokens, and JWT-like segments in DOM navigations', async () => {
    await startLearnRecording();
    page1.emitDom({
      kind: 'navigate',
      url: 'https://example.test/cb?pin=918273&code=abc123&session=sess99&sig=zzz999&api_key=key123&state=ok#access_token=tok123secret&id_token=eyJaaaaaaaa.bbbbbbbb.cccccccc&code=code123&next=/home',
    });
    const url = getLearnRecordingStatus().steps[0].url ?? '';
    expect(url).toContain('state=ok');
    expect(url).toMatch(/REDACTED/);
    for (const raw of ['918273', 'abc123', 'sess99', 'zzz999', 'key123', 'tok123secret', 'eyJaaaaaaaa', 'code123']) {
      expect(url).not.toContain(raw);
    }
  });

  it('scrubs password params in fallback navigations', async () => {
    await startLearnRecording();
    recordUserBrowserActionFallback({ kind: 'navigate', url: 'https://example.test/login?password=hunter2&next=/home' });
    const url = getLearnRecordingStatus().steps[0].url ?? '';
    expect(url).not.toContain('hunter2');
    expect(url).toContain('next');
    expect(url).toMatch(/REDACTED/);
  });
});

describe('replay emergency stop, abort racing, and origin checks', () => {
  it('returns aborted:true without acting when Emergency Stop is active', async () => {
    mocks.isComputerUseAborted.mockReturnValue(true);
    const calls: string[] = [];
    const result = await replayLearnedBrowserSteps([
      mkStep('navigate', { url: 'https://example.test/a' }),
    ], { onStep: (_i, _s, status) => calls.push(status) });
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(result.completedCount).toBe(0);
    expect(calls).toEqual(['failed']);
    expect(page1.goto).not.toHaveBeenCalled();
  });

  it('aborts promptly when the signal fires during a long goto', async () => {
    page1.goto.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = replayLearnedBrowserSteps([
      mkStep('navigate', { url: 'https://example.test/slow' }),
    ], { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(page1.goto).toHaveBeenCalledTimes(1);
    // The in-flight goto was actively cancelled, not abandoned.
    expect(page1.close).toHaveBeenCalled();
  });

  it('aborts after a step during which Emergency Stop engages, before the next step', async () => {
    const saveLoc = page1.register('role:button:Save');
    saveLoc.click.mockImplementation(async () => {
      mocks.isComputerUseAborted.mockReturnValue(true);
    });
    const result = await replayLearnedBrowserSteps([
      mkStep('click', { target: { role: 'button', name: 'Save' } }),
      mkStep('navigate', { url: 'https://example.test/after' }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    // The click completed before the stop was polled; the post-step abort
    // check then stops replay before the navigate step runs.
    expect(result.completedCount).toBe(1);
    expect(saveLoc.click).toHaveBeenCalledTimes(1);
    expect(page1.goto).not.toHaveBeenCalled();
  });

  it('refuses a click recorded on a different origin, and allows a same-origin one', async () => {
    const payLoc = page1.register('css:#pay');
    const blocked = await replayLearnedBrowserSteps([
      mkStep('click', { target: { cssSelector: '#pay', tagName: 'BUTTON', frameUrl: 'https://evil.example/pay' } }),
    ]);
    expect(blocked.ok).toBe(false);
    expect(blocked.failedStepIndex).toBe(0);
    expect(blocked.error).toContain('Refusing to replay click');
    expect(blocked.error).toContain('evil.example');
    expect(payLoc.click).not.toHaveBeenCalled();

    const allowed = await replayLearnedBrowserSteps([
      mkStep('click', { target: { cssSelector: '#pay', tagName: 'BUTTON', frameUrl: 'https://example.test/other' } }),
    ]);
    expect(allowed.ok).toBe(true);
    expect(payLoc.click).toHaveBeenCalledTimes(1);
  });
});

describe('active cancellation of in-flight replay operations', () => {
  it('stops loading and closes the page when AbortSignal fires during an in-flight goto', async () => {
    page1.goto.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = replayLearnedBrowserSteps([
      mkStep('navigate', { url: 'https://example.test/slow' }),
    ], { signal: controller.signal });
    await vi.waitFor(() => expect(page1.goto).toHaveBeenCalledTimes(1));
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    // Cancellation hooks actually ran (not just a raced/abandoned promise):
    // window.stop via evaluate, then page.close().
    expect(page1.evaluate).toHaveBeenCalledWith(expect.any(Function));
    expect(page1.close).toHaveBeenCalled();
    expect(page1.isClosed()).toBe(true);
  });

  it('tears down the whole Mark Browser when Emergency Stop fires during an in-flight click', async () => {
    const saveLoc = page1.register('role:button:Save');
    saveLoc.click.mockImplementation(() => new Promise(() => {}));
    const pending = replayLearnedBrowserSteps([
      mkStep('click', { target: { role: 'button', name: 'Save' } }),
    ]);
    await vi.waitFor(() => expect(saveLoc.click).toHaveBeenCalledTimes(1));
    mocks.isComputerUseAborted.mockReturnValue(true);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(mocks.closeMarkBrowser).toHaveBeenCalled();
    expect(page1.evaluate).toHaveBeenCalledWith(expect.any(Function));
    expect(page1.close).toHaveBeenCalled();
  });

  it('never starts click/scroll when abort trips during locator resolution', async () => {
    const saveLoc = page1.register('role:button:Save');
    const controller = new AbortController();
    saveLoc.count.mockImplementation(async () => {
      controller.abort();
      return 1;
    });
    const result = await replayLearnedBrowserSteps([
      mkStep('click', { target: { role: 'button', name: 'Save' } }),
    ], { signal: controller.signal });
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(saveLoc.scrollIntoViewIfNeeded).not.toHaveBeenCalled();
    expect(saveLoc.click).not.toHaveBeenCalled();
    expect(page1.mouse.click).not.toHaveBeenCalled();
  });
});

