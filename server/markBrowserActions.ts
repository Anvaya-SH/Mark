import type { BrowserActionPayload, BrowserActionResult } from '../shared/types.ts';
import { getMarkContext, getMarkPage, markBrowserStatus, markTabId, selectMarkPage } from './markBrowser.ts';
import { guardMarkPage } from './markHandoff.ts';
import { isComputerUseAborted } from './computerUse.ts';
import { noteExternalCursor } from './agentBrowser.ts';
import { scrubSensitiveText } from './dlp.ts';

export async function runMarkAction(input: BrowserActionPayload): Promise<BrowserActionResult> {
  const { action, selector, url, key } = input;
  const fail = (error: string) => ({ ok: false, action, error });
  if (action === 'list_tabs') {
    await getMarkContext();
    const { tabs } = await markBrowserStatus();
    return { ok: true, action, tabs, summary: `${tabs.length} Mark Browser tab(s)` };
  }
  if (action === 'navigate' || (action === 'open_tab' && url)) {
    if (!url || !/^https?:\/\//i.test(url)) return fail('Use an HTTP or HTTPS URL.');
  }
  const page = action === 'open_tab'
    ? await (await getMarkContext()).newPage()
    : await getMarkPage(input.tabId?.trim() || undefined);
  selectMarkPage(page);
  const tabId = markTabId(page);
  const check = async (): Promise<BrowserActionResult | undefined> => {
    const gate = await guardMarkPage(page);
    if (!gate.allowed) return { ...fail(gate.message), verificationRequired: true, data: { tabId } };
    if (isComputerUseAborted()) return fail('Computer Use is paused by Emergency Stop');
  };
  const blocked = await check();
  if (blocked) return blocked;
  const timeout = 8000;
  const data: Record<string, unknown> = { tabId };
  let screenshotBase64: string | undefined;
  switch (action) {
    case 'navigate':
    case 'open_tab':
      if (url) {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        // Let immediate redirects settle before the post-action guard
        // inspects the page, so inspection does not race the navigation.
        await page.waitForLoadState?.('load', { timeout: 2500 }).catch(() => {});
      }
      break;
    case 'click_selector':
    case 'hover_selector':
    case 'fill_selector':
    case 'wait_for_selector': {
      if (!selector) return fail('selector is required');
      const target = page.locator(selector);
      await target.waitFor({ state: 'visible', timeout });
      const gate = await check();
      if (gate) return gate;
      if (action === 'wait_for_selector') break;
      await target.scrollIntoViewIfNeeded({ timeout });
      const box = await target.boundingBox({ timeout });
      if (action === 'hover_selector') {
        await target.hover({ timeout });
      } else if (action === 'fill_selector') {
        await target.fill(input.text ?? '', { timeout });
      } else {
        await target.click({ timeout });
      }
      if (box) noteExternalCursor(box.x + box.width / 2, box.y + box.height / 2, action !== 'hover_selector');
      break;
    }
    case 'cursor_click': {
      const { x, y } = input;
      const size = page.viewportSize();
      if (!size || ![x, y].every(v => typeof v === 'number' && v >= 0 && v <= 1)) {
        return fail('Expected viewport fractions from 0 to 1.');
      }
      const px = Math.min(size.width - 1, Math.floor(x! * size.width));
      const py = Math.min(size.height - 1, Math.floor(y! * size.height));
      await page.mouse.click(px, py);
      noteExternalCursor(px, py, true);
      break;
    }
    case 'cursor_type':
      if (!input.text) return fail('text is required');
      await page.keyboard.insertText(input.text);
      break;
    case 'press_key':
      if (!key) return fail('key is required');
      await page.keyboard.press(key);
      break;
    case 'scroll':
      await page.mouse.wheel(0, input.deltaY ?? 400);
      break;
    case 'aria_snapshot':
      data.ariaSnapshot = scrubSensitiveText((await page.locator('body').ariaSnapshot({ timeout })).slice(0, 6000));
      break;
    case 'extract_page_summary':
      data.excerpt = scrubSensitiveText((await page.locator('body').innerText({ timeout })).slice(0, 2500));
      break;
    case 'screenshot':
      screenshotBase64 = (await page.screenshot({ type: 'jpeg', quality: 80, timeout })).toString('base64');
      break;
    default:
      return fail('Unsupported Mark Browser action');
  }
  const after = await check();
  if (after) return after;
  const title = scrubSensitiveText(await page.title());
  const current = scrubSensitiveText(page.url());
  return {
    ok: true, action, title, url: current, screenshotBase64,
    data: { ...data, title, url: current },
    summary: `${action}: ${title || current}`,
  };
}
