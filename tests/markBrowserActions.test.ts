import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getMarkContext: vi.fn(),
  getMarkPage: vi.fn(),
  markBrowserStatus: vi.fn(async () => ({ connected: true, mode: 'mark-firefox', cdpUrl: '', tabs: [] })),
  markTabId: vi.fn(() => 'tab-1'),
  selectMarkPage: vi.fn(),
  guardMarkPage: vi.fn(),
  isComputerUseAborted: vi.fn(() => false),
  noteExternalCursor: vi.fn(),
}));

vi.mock('../server/markBrowser', () => ({
  getMarkContext: mocks.getMarkContext,
  getMarkPage: mocks.getMarkPage,
  markBrowserStatus: mocks.markBrowserStatus,
  markTabId: mocks.markTabId,
  selectMarkPage: mocks.selectMarkPage,
}));

vi.mock('../server/markHandoff', () => ({
  guardMarkPage: mocks.guardMarkPage,
}));

vi.mock('../server/computerUse', () => ({
  isComputerUseAborted: mocks.isComputerUseAborted,
}));

vi.mock('../server/agentBrowser', () => ({
  noteExternalCursor: mocks.noteExternalCursor,
}));

vi.mock('../server/dlp', () => ({
  scrubSensitiveText: (value: string) => value,
}));

import { runMarkAction } from '../server/markBrowserActions';

function makeFakePage(order: string[]) {
  const page: any = {
    _url: 'https://example.com/',
    goto: vi.fn(async (url: string) => {
      order.push('goto');
      page._url = url;
      return null;
    }),
    waitForLoadState: vi.fn(async () => {
      order.push('waitForLoadState');
    }),
    url: vi.fn(() => page._url),
    title: vi.fn(async () => 'Example'),
  };
  return page;
}

let order: string[];
let page: ReturnType<typeof makeFakePage>;

beforeEach(() => {
  order = [];
  page = makeFakePage(order);

  mocks.getMarkContext.mockReset();
  mocks.getMarkContext.mockResolvedValue({
    newPage: vi.fn(async () => {
      order.push('newPage');
      return page;
    }),
  });
  mocks.getMarkPage.mockReset();
  mocks.getMarkPage.mockResolvedValue(page);
  mocks.markBrowserStatus.mockReset();
  mocks.markBrowserStatus.mockResolvedValue({ connected: true, mode: 'mark-firefox', cdpUrl: '', tabs: [] });
  mocks.markTabId.mockReset();
  mocks.markTabId.mockReturnValue('tab-1');
  mocks.selectMarkPage.mockReset();
  mocks.guardMarkPage.mockReset();
  mocks.guardMarkPage.mockImplementation(async () => {
    order.push('guard');
    return { allowed: true };
  });
  mocks.isComputerUseAborted.mockReset();
  mocks.isComputerUseAborted.mockReturnValue(false);
  mocks.noteExternalCursor.mockReset();
});

describe('runMarkAction navigation settling', () => {
  it('navigate waits for load to settle before the post-action guard', async () => {
    const result = await runMarkAction({ action: 'navigate', url: 'https://example.com/next' });

    expect(result.ok).toBe(true);
    expect(page.goto).toHaveBeenCalledWith('https://example.com/next', { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(page.waitForLoadState).toHaveBeenCalledTimes(1);
    expect(page.waitForLoadState).toHaveBeenCalledWith('load', { timeout: 2500 });
    // Pre-action guard, navigation, load settle, then post-action guard:
    // the settling wait must land between goto and the second guard call.
    expect(order).toEqual(['guard', 'goto', 'waitForLoadState', 'guard']);
  });

  it('open_tab waits for load to settle before the post-action guard', async () => {
    const result = await runMarkAction({ action: 'open_tab', url: 'https://example.com/tab' });

    expect(result.ok).toBe(true);
    expect(page.goto).toHaveBeenCalledWith('https://example.com/tab', { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(page.waitForLoadState).toHaveBeenCalledWith('load', { timeout: 2500 });
    expect(order).toEqual(['newPage', 'guard', 'goto', 'waitForLoadState', 'guard']);
  });

  it('still navigates and guards when the page has no waitForLoadState', async () => {
    delete page.waitForLoadState;

    const result = await runMarkAction({ action: 'navigate', url: 'https://example.com/next' });

    expect(result.ok).toBe(true);
    expect(order).toEqual(['guard', 'goto', 'guard']);
  });

  it('proceeds to the post-action guard even if load settling times out', async () => {
    page.waitForLoadState.mockImplementation(async () => {
      order.push('waitForLoadState');
      throw new Error('Timeout 2500ms exceeded');
    });

    const result = await runMarkAction({ action: 'navigate', url: 'https://example.com/next' });

    expect(result.ok).toBe(true);
    expect(order).toEqual(['guard', 'goto', 'waitForLoadState', 'guard']);
  });
});
