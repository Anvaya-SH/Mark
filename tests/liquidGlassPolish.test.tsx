import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decideTier } from '../src/lib/perf';

// A28 liquid-glass scoping contracts (see docs/premium-polish-goal.md):
// animated glass motion must never wrap Settings/Projects/modals or the
// scrolling HomeRail/ChatView surfaces. The liquid-glass library was
// removed outright, so scoping is strongest-form: no provider, no canvas
// glass, flat static surfaces only, and every remaining backdrop blur in
// tokens.css has a measured value with a low-tier / reduced-transparency
// static fallback. New blur sites fail the inventory assertions below.

function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

function walkSrc(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSrc(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function block(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^$()|[]\\]/g, '\\$&');
  const m = css.match(new RegExp(escaped + '\\s*\\{([^}]*)\\}'));
  return m ? m[1] : '';
}

describe('liquid glass scoping: no animated glass anywhere', () => {
  it('ships no liquid-glass library, provider, or glass canvas hook', () => {
    expect(fs.existsSync(path.join(process.cwd(), 'src/components/liquid-glass'))).toBe(false);
    const all = walkSrc(path.join(process.cwd(), 'src'))
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');
    expect(all).not.toMatch(/liquid-glass|GlassMotionProvider|GlassLayer|useGlassCanvas|glass-sweep/);
  });

  it('keeps Settings and Projects on flat static surfaces with no blur glass', () => {
    const css = read('src/styles/tokens.css');
    for (const cls of ['.surface-panel', '.surface-regular', '.surface-solid', '.surface-thin']) {
      const body = block(css, cls);
      expect(body, cls).toContain('background-color: var(');
      expect(body, cls).not.toContain('backdrop-filter');
      expect(body, cls).not.toContain('animation');
      expect(body, cls).not.toContain('transition');
    }
    const settings = read('src/components/SettingsView.tsx');
    expect(settings.match(/surface-panel/g)?.length ?? 0).toBeGreaterThan(20);
    const projects = read('src/components/ProjectsView.tsx');
    expect(projects).toContain('surface-panel');
    expect(projects).toContain('surface-solid');
    for (const src of [settings, projects]) {
      expect(src).not.toContain('lite-blur');
      expect(src).not.toContain('data-feather-blur');
      expect(src).not.toContain('backdropFilter');
    }
  });
});

describe('low-tier and reduced-motion static fallbacks', () => {
  it('probes reduced-motion and weak hardware to the low tier', () => {
    expect(decideTier({ reducedMotion: true, cores: 16, memoryGB: 16 })).toBe('low');
    expect(decideTier({ cores: 2, memoryGB: 16 })).toBe('low');
    expect(decideTier({ cores: 16, memoryGB: 16 })).toBe('high');
    const perf = read('src/lib/perf.ts');
    expect(perf).toContain("low: { skyFps: 20, skyDpr: 1.0, grainBlend: false, reduceTransparency: true, reduceMotion: true }");
  });

  it('drops backdrop blur entirely on the low tier and reduced transparency', () => {
    const css = read('src/styles/tokens.css');
    expect(css).toMatch(/html\[data-perf='low'\] \.lite-blur \{[^}]*backdrop-filter: none;/);
    expect(css).toMatch(/html\[data-perf='low'\] \[data-feather-blur\] \{[^}]*backdrop-filter: none;/);
    expect(css).toMatch(/html\[data-perf='low'\] \.home-header-backdrop \{[^}]*background-color: var\(--regular-solid-bg\);/);
    // Reduced-transparency block covers every remaining blur surface.
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-transparency: reduce)'));
    const head = reduced.slice(0, reduced.indexOf('/* Low tier is no-backdrop-filter'));
    expect(head).toContain('.lite-blur,');
    expect(head).toContain('[data-feather-blur],');
    expect(head).toContain('.creating-panel-stage-blur {');
    expect(head).toContain('backdrop-filter: none;');
  });

  it('freezes scene-glass transitions under reduced motion', () => {
    const css = read('src/styles/tokens.css');
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.home-scene \{ transition: none; \}/);
    expect(css).toContain('html.perf-reduce-motion .creating-panel-stage-blur,');
    expect(css).toContain('html.perf-reduce-motion .stage-blur-transition,');
    const app = read('src/App.tsx');
    expect(app).toContain("<MotionConfig reducedMotion={perf.reduceMotion ? 'always' : 'user'}>");
  });
});

describe('measured blur inventory (token layer only)', () => {
  it('allows only the three measured backdrop blurs in tokens.css', () => {
    const css = read('src/styles/tokens.css');
    const values = [...css.matchAll(/backdrop-filter:\s*blur\(([\d.]+)px\)/g)].map((m) => m[1]);
    expect([...new Set(values)].sort()).toEqual(['1.5', '10', '8']);
    expect(css).toContain('[data-feather-blur] {');
    expect(css).toContain('.creating-panel-stage-blur {');
    expect(css).toContain('.lite-blur {');
  });

  it('allows only the measured inline backdrop sites, perf-gated where tiered', () => {
    const sites: string[] = [];
    for (const file of walkSrc(path.join(process.cwd(), 'src'))) {
      const src = fs.readFileSync(file, 'utf8');
      if (src.includes('backdropFilter')) sites.push(path.relative(process.cwd(), file));
    }
    expect(sites.sort()).toEqual(['src/components/WidgetRuntime.tsx', 'src/components/ui/overlays.tsx']);
    const widget = read('src/components/WidgetRuntime.tsx');
    expect(widget).toContain("perf.reduceTransparency ? 'none' : 'var(--fx-glass-feather-blur, blur(1.5px))'");
    // Dialog scrim measured value (full-screen modal only, never a scrolling surface).
    expect(read('src/components/ui/overlays.tsx')).toContain("backdropFilter: 'blur(6px)'");
  });
});
