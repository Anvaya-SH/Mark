import { describe, expect, it } from 'vitest';
import { detectCaptchaText, runBrowserAction, runComputerUseAction, selectPageByTabId } from '../server/computerUse';

describe('browser CDP computer-use actions', () => {
  it.each([
    { action: 'click' as const, x: 100, y: 100 },
    { action: 'type' as const, text: 'hello' },
    { action: 'key' as const },
    { action: 'browser_action' as const },
  ])('rejects unsupported or incomplete $action instead of reporting tab-list success', async (payload) => {
    const result = await runComputerUseAction({ mode: 'browser-cdp', ...payload });
    expect(result).toMatchObject({ ok: false, mode: 'browser-cdp', action: payload.action, statusCode: 400 });
    expect(result.error).toMatch(/not supported|missing required arguments/);
  });

  describe('exact tabId page selection (fail closed, never pages[0])', () => {
    const pageA = { label: 'a' };
    const pageB = { label: 'b' };
    const pages = [pageA, pageB];
    const targets = [
      { id: 'TARGET-A', type: 'page', url: 'http://127.0.0.1/one' },
      { id: 'TARGET-B', type: 'page', url: 'http://127.0.0.1/two' },
    ];
    const targetIdOf = async (page: any) => (page === pageA ? 'TARGET-A' : page === pageB ? 'TARGET-B' : null);
    const listTargets = async () => targets;

    it('selects the exact matching page, not the first page', async () => {
      await expect(selectPageByTabId(pages, 'TARGET-B', { listTargets, targetIdOf })).resolves.toEqual({ page: pageB });
      await expect(selectPageByTabId(pages, 'TARGET-A', { listTargets, targetIdOf })).resolves.toEqual({ page: pageA });
    });

    it('fails closed for a stale tabId', async () => {
      const sel = await selectPageByTabId(pages, 'STALE-ID', { listTargets, targetIdOf });
      expect(sel).toHaveProperty('error');
      expect((sel as { error: string }).error).toMatch(/not found.*refusing to fall back/);
    });

    it('fails closed when the id matches multiple CDP targets', async () => {
      const sel = await selectPageByTabId(pages, 'TARGET-B', {
        listTargets: async () => [...targets, { id: 'TARGET-B', type: 'page', url: 'http://127.0.0.1/two-again' }],
        targetIdOf,
      });
      expect((sel as { error: string }).error).toMatch(/multiple CDP targets/);
    });

    it('fails closed when the id is not a page target', async () => {
      const sel = await selectPageByTabId(pages, 'TARGET-B', {
        listTargets: async () => [{ id: 'TARGET-B', type: 'background_page', url: 'chrome-extension://x/bg.html' }],
        targetIdOf,
      });
      expect((sel as { error: string }).error).toMatch(/not a page/);
    });

    it('fails closed when no page in the context matches the target', async () => {
      const sel = await selectPageByTabId(pages, 'TARGET-B', {
        listTargets,
        targetIdOf: async () => null,
      });
      expect((sel as { error: string }).error).toMatch(/no page in this browser context/);
    });

    it('fails closed when two pages claim the same target id', async () => {
      const sel = await selectPageByTabId(pages, 'TARGET-B', {
        listTargets,
        targetIdOf: async () => 'TARGET-B',
      });
      expect((sel as { error: string }).error).toMatch(/matches multiple pages/);
    });

    it('fails closed when CDP targets cannot be listed', async () => {
      const sel = await selectPageByTabId(pages, 'TARGET-B', {
        listTargets: async () => { throw new Error('connection refused'); },
        targetIdOf,
      });
      expect((sel as { error: string }).error).toMatch(/could not list CDP targets.*refusing to fall back/);
    });
  });

  it('refuses a tabId on the Zen (user browser) engine without sending a Zen command', async () => {
    const result = await runBrowserAction({ action: 'navigate', engine: 'zen', url: 'http://127.0.0.1/', tabId: 'TARGET-X' });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/refusing to route it to the Zen\/user browser/);
  });

  it('refuses tabId with open_tab before any browser launch or bridge fallback', async () => {
    const result = await runBrowserAction({ action: 'open_tab', url: 'http://127.0.0.1/', tabId: 'TARGET-X' });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/cannot be used with open_tab/);
  });

  it('still recognizes common verification gates for user intervention', () => {
    expect(detectCaptchaText('Verify you are human')).toBe(true);
    expect(detectCaptchaText('', '<div class="cf-turnstile"></div>')).toBe(true);
    expect(detectCaptchaText('A normal page')).toBe(false);
  });
});
