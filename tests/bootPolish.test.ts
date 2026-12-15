import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// A43 boot + first paint contracts (src/main.tsx + index.html only):
//  - initPerf() runs before createRoot/render, so data-perf / perf-* classes
//    are on <html> before first React paint (AGENTS.md perf-tier rules).
//  - The pre-paint theme script mirrors the SkyCanvas class contract
//    (theme-light/theme-dark/dark + dataset.theme + style.colorScheme),
//    defaulting to the server default 'dark' (server/db.ts preferences
//    theme) and the tokens.css :root dark values (--bg #000000 dark /
//    #ffffff light), so boot never flashes white or the wrong theme.
//  - An app-level error boundary covers the blank-screen path; a static
//    fallback inside #root covers a failed JS bundle load.
//  - Fonts: preconnected, display=swap, and non-render-blocking
//    (media="print" swap on load, with a <noscript> stylesheet).

function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}
function indexHtml(): string { return read('index.html'); }
function mainTsx(): string { return read('src/main.tsx'); }

function bootScript(): string {
  const html = indexHtml();
  const match = html.match(/<script>\s*([\s\S]*?)<\/script>/);
  expect(match, 'inline boot script present').toBeTruthy();
  return match![1];
}

interface BootEnv { classes: Set<string>; dataset: Record<string, string>; style: Record<string, string>; }

function runBootScript(stored: string | null, throws = false): BootEnv {
  const classes = new Set<string>();
  const dataset: Record<string, string> = {};
  const style: Record<string, string> = {};
  const documentStub = {
    documentElement: {
      classList: { toggle: (cls: string, force?: boolean) => { if (force) classes.add(cls); else classes.delete(cls); } },
      dataset, style,
    },
  };
  const localStorageStub = { getItem: () => { if (throws) throw new Error('storage unavailable'); return stored; } };
  new Function('document', 'localStorage', bootScript())(documentStub, localStorageStub);
  return { classes, dataset, style };
}

describe('boot: pre-paint theme script (logic)', () => {
  it('defaults to dark when no theme is stored (server default)', () => {
    const env = runBootScript(null);
    expect([...env.classes].sort()).toEqual(['dark', 'theme-dark']);
    expect(env.dataset.theme).toBe('dark');
    expect(env.style.colorScheme).toBe('dark');
  });
  it('applies a stored light theme before paint', () => {
    const env = runBootScript('light');
    expect([...env.classes]).toEqual(['theme-light']);
    expect(env.dataset.theme).toBe('light');
    expect(env.style.colorScheme).toBe('light');
  });
  it('applies a stored dark theme before paint', () => {
    const env = runBootScript('dark');
    expect([...env.classes].sort()).toEqual(['dark', 'theme-dark']);
    expect(env.dataset.theme).toBe('dark');
  });
  it('rejects invalid stored values and falls back to dark', () => {
    for (const bad of ['', 'system', 'auto', 'blue', 'LIGHT']) {
      const env = runBootScript(bad);
      expect(env.dataset.theme).toBe('dark');
      expect(env.classes.has('theme-dark')).toBe(true);
    }
  });
  it('never throws when storage is unavailable (private mode)', () => {
    expect(() => runBootScript('light', true)).not.toThrow();
  });
  it('runs before the font stylesheet and the module entry', () => {
    const html = indexHtml();
    const bootAt = html.indexOf("localStorage.getItem('mark.theme')");
    const fontsAt = html.indexOf('fonts.googleapis.com/css2');
    const entryAt = html.indexOf('/src/main.tsx');
    expect(bootAt).toBeGreaterThan(-1);
    expect(bootAt).toBeLessThan(fontsAt);
    expect(bootAt).toBeLessThan(entryAt);
  });
});

describe('boot: index.html first-paint hygiene', () => {
  it('keeps a correct viewport and charset', () => {
    const html = indexHtml();
    expect(html).toContain('<meta charset="UTF-8" />');
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />');
  });
  it('declares color-scheme and theme-color matching tokens --bg (#000/#fff)', () => {
    const html = indexHtml();
    const tokens = read('src/styles/tokens.css');
    expect(tokens).toContain('--bg: #000000;');
    expect(tokens).toContain('--bg: #ffffff;');
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    expect(html).toContain('media="(prefers-color-scheme: dark)" content="#000000"');
    expect(html).toContain('media="(prefers-color-scheme: light)" content="#ffffff"');
  });
  it('paints the --bg color before CSS/JS loads (no white flash)', () => {
    const html = indexHtml();
    expect(html).toMatch(/html \{ background-color: #000; \}/);
    expect(html).toMatch(/html\.theme-light \{ background-color: #fff; \}/);
    expect(html.indexOf('background-color: #000')).toBeLessThan(html.indexOf('/src/main.tsx'));
  });
  it('ships a static fallback in #root and a noscript message', () => {
    const html = indexHtml();
    expect(html).toMatch(/<div id="root">\s*<div class="boot-fallback" role="status">Loading Mark…<\/div>/);
    expect(html).toMatch(/<noscript>[\s\S]*Mark needs JavaScript to run\.[\s\S]*<\/noscript>/);
  });
  it('loads fonts non-blocking: preconnect + display=swap + print-media swap + noscript', () => {
    const html = indexHtml();
    expect(html).toContain('<link rel="preconnect" href="https://fonts.googleapis.com" />');
    expect(html).toContain('<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />');
    expect(html).toContain('&display=swap');
    expect(html).toMatch(/rel="stylesheet"\s+media="print"\s+onload="this\.media='all'"/);
    expect(html).toMatch(/<noscript>\s*<link[^>]*fonts\.googleapis\.com\/css2/);
  });
  it('keeps lang, title and favicon', () => {
    const html = indexHtml();
    expect(html).toContain('<html lang="en"');
    expect(html).toContain('<title>Mark — The operating system for your life</title>');
    expect(html).toContain('href="/icons/mark.svg"');
  });
});

describe('boot: main.tsx ordering and blank-screen guard', () => {
  it('calls initPerf() before createRoot/render, guarded so a probe failure cannot abort boot', () => {
    const main = mainTsx();
    const initAt = main.indexOf('initPerf();');
    const rootAt = main.indexOf('createRoot');
    expect(initAt).toBeGreaterThan(-1);
    expect(rootAt).toBeGreaterThan(initAt);
    expect(main).toMatch(/try \{\s*initPerf\(\);\s*\} catch/);
  });
  it('wraps App in a boot error boundary with a reload fallback', () => {
    const main = mainTsx();
    expect(main).toContain('class BootErrorBoundary extends React.Component');
    expect(main).toContain('static getDerivedStateFromError(error: Error)');
    expect(main).toContain('componentDidCatch(error: Error)');
    expect(main).toMatch(/<BootErrorBoundary>\s*<App \/>\s*<\/BootErrorBoundary>/);
    expect(main).toContain('window.location.reload()');
    expect(main).toContain('role="alert"');
  });
  it('clears the static boot fallback and guards a missing #root', () => {
    const main = mainTsx();
    expect(main).toContain('rootEl.replaceChildren()');
    expect(main).toMatch(/if \(rootEl\) \{[\s\S]*createRoot\(rootEl\)/);
    expect(main).toContain('#root element not found');
    expect(main).not.toContain("getElementById('root')!");
  });
  it('keeps StrictMode', () => {
    expect(mainTsx()).toContain('<React.StrictMode>');
  });
});