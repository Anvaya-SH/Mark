import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bubbleTransition, EASE_SCENE } from '../src/lib/motion';

// Source-level premium-motion contracts from docs/mark-premium-audit.md
// (measured on mark.com/chat: mode .8s cubic-bezier(.45,0,.55,1),
// secondary text .5, agent bubble .7 alpha, composer .618, skeleton .05,
// narration text swap ~467ms, panel reveal ~.45s ease-out).

function css(): string {
  return fs.readFileSync(path.join(process.cwd(), 'src/styles/tokens.css'), 'utf8');
}

describe('Mark premium motion & tokens (audit implementation)', () => {
  it('adopts Mark mode timing tokens', () => {
    const t = css();
    expect(t).toContain('--mode-dur: .8s;');
    expect(t).toContain('--mode-ease: cubic-bezier(0.45, 0, 0.55, 1);');
  });

  it('aligns dark text/bubble/composer alphas with Mark measured values', () => {
    const t = css();
    expect(t).toContain('--text-secondary: rgba(245, 245, 247, 0.5);');
    expect(t).toContain('--text-tertiary: rgba(245, 245, 247, 0.3);');
    expect(t).toContain('--bubble-agent-bg: rgba(29, 29, 31, 0.7);');
    expect(t).toContain('--bubble-user-bg: rgba(29, 29, 31, 0.38);');
    expect(t).toContain('--composer-bg: rgba(29, 29, 31, 0.62);');
    expect(t).toContain('--panel-skeleton-fill: rgba(255, 255, 255, 0.05);');
  });

  it('puts the soft book serif first for document headings', () => {
    expect(css()).toContain('--font-serif: "Newsreader", "Instrument Serif", Georgia, serif;');
  });

  it('times panel reveal at Mark-like .45s ease-out with blur', () => {
    const t = css();
    expect(t).toContain('animation: mark-panel-reveal 450ms cubic-bezier(0.22, 1, 0.36, 1) both;');
    const widget = fs.readFileSync(path.join(process.cwd(), 'src/components/WidgetRuntime.tsx'), 'utf8');
    expect(widget).toContain('duration: 0.45');
    expect(widget).toContain("filter: 'blur(4px)'");
  });

  it('keeps the split-tile animation outside the narration swap and respects motion preferences', () => {
    const chat = fs.readFileSync(path.join(process.cwd(), 'src/components/ChatView.tsx'), 'utf8');
    expect(chat).toMatch(/className="mark-work-tiles"[\s\S]+className="mark-work-piece"[\s\S]+key=\{activityLabel\}/);
    expect(chat).toContain('className="mark-work-piece mark-work-piece--trailing"');
    expect(chat).toContain("'Working…'");
    expect(chat).toContain('mode="wait"');
    expect(chat).toContain('DUR.narration');
    expect(chat).toContain('setInspectedRuns(activity.steps)');
    expect(chat).not.toContain('mark-shimmer-surface');
    const styles = css();
    expect(styles).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{\s*html:not\(\[data-perf='low'\]\) \.mark-work-tiles \{\s*--work-cycle: 2200ms;/);
    expect(styles).toContain('animation: mark-work-rock var(--work-cycle) var(--mode-ease) infinite;');
    expect(styles).toContain('animation: mark-work-hop var(--work-cycle) var(--ease-scene) infinite both;');
    expect(styles).toMatch(/& \.mark-work-piece--trailing \{\s*animation-delay: 120ms;/);
  });

  it('renders the Mark-style in-stream computer preview card', () => {
    const chat = fs.readFileSync(path.join(process.cwd(), 'src/components/ChatView.tsx'), 'utf8');
    expect(chat).toContain('computer-preview-card');
    expect(chat).toContain('browserSummary');
    expect(chat).toContain('Dismiss computer preview');
    expect(chat).toContain('Expand computer preview');
    const agent = fs.readFileSync(path.join(process.cwd(), 'server/agent.ts'), 'utf8');
    expect(agent).toContain('captureAgentBrowserPreview');
    expect(agent).toContain('computerUseScreenshot:');
    const db = fs.readFileSync(path.join(process.cwd(), 'server/db.ts'), 'utf8');
    expect(db).toContain("ensureColumn('messages', 'metadataJson', 'TEXT')");
  });

  it('applies Mark serif display treatment to Plans tiers and prices', () => {
    const settings = fs.readFileSync(path.join(process.cwd(), 'src/components/SettingsView.tsx'), 'utf8');
    expect(settings).toContain("fontFamily: 'var(--font-serif)'");
    expect(settings).toContain('text-[44px]');
    expect(settings).toContain('/ month');
    expect(settings).toContain('more usage');
    expect(settings).toContain('italic text-[var(--text-secondary)]">pro');
  });

  it('centers the Chat/Projects slider in the remaining section beside Home', () => {
    const topbar = fs.readFileSync(path.join(process.cwd(), 'src/components/TopBar.tsx'), 'utf8');
    expect(topbar).toContain('-translate-x-1/2');
    expect(topbar).toContain('calc(50%+180px)');
    expect(topbar).toContain('calc(50%+210px)');
    expect(topbar).toContain('topbar-chat-session');
  });

  it('guards message cards against malformed presentations and offers slash commands', () => {
    const metrics = fs.readFileSync(path.join(process.cwd(), 'src/components/cards/MetricAndVisualCards.tsx'), 'utf8');
    expect(metrics).toContain('Array.isArray(metrics)');
    expect(metrics).toContain('?.items');
    const chat = fs.readFileSync(path.join(process.cwd(), 'src/components/ChatView.tsx'), 'utf8');
    expect(chat).toContain('WidgetErrorBoundary');
    expect(chat).toContain('slash-command-menu');
    expect(chat).toContain('SLASH_COMMANDS');
    expect(chat).toContain('Commands — type /');
  });

  it('removes the Zen companion card and extends the browser preview to fill the pane', () => {
    const modal = fs.readFileSync(path.join(process.cwd(), 'src/components/SovereignWorkspaceModal.tsx'), 'utf8');
    expect(modal).not.toContain('Zen Browser Companion');
    expect(modal).toContain('flex flex-1 min-h-0 flex-col gap-4 overflow-hidden p-5');
    const view = fs.readFileSync(path.join(process.cwd(), 'src/components/AgentBrowserView.tsx'), 'utf8');
    expect(view).toContain('flex min-h-0 flex-1 flex-col');
  });

  it('renders slash command names without a stray dollar sign', () => {
    const chat = fs.readFileSync(path.join(process.cwd(), 'src/components/ChatView.tsx'), 'utf8');
    expect(chat).toContain("{'/' + cmd.name}");
    expect(chat).not.toContain('>/$');
  });


  it('ships the Mark scene clock as shared motion tokens', () => {
    const motion = fs.readFileSync(path.join(process.cwd(), 'src/lib/motion.ts'), 'utf8');
    expect(motion).toContain('export const EASE_SCENE');
    expect(motion).toContain('[0.25, 0.1, 0.35, 0.9]');
    expect(motion).toContain('scene: 0.2');
    expect(motion).toContain('placeholderOut: 0.7');
    const t = css();
    expect(t).toContain('--dur-scene: .2s;');
    expect(t).toContain('--ease-scene: linear(0 0%, 0.009 3.125%');
  });

  it('has no liquid-glass library left (flat premium surfaces only)', () => {
    expect(fs.existsSync(path.join(process.cwd(), 'src/components/liquid-glass'))).toBe(false);
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    expect(pkg.dependencies?.['@ui-sdk/core']).toBeUndefined();
    expect(pkg.dependencies?.['@ui-sdk/react']).toBeUndefined();
    const button = fs.readFileSync(path.join(process.cwd(), 'src/components/ui/Button.tsx'), 'utf8');
    expect(button).not.toContain('backdrop-blur');
    expect(button).not.toContain('GlassLayer');
    const t = css();
    expect(t).not.toContain('--fx-glass');
    expect(t).toContain('.surface-panel');
    expect(t).not.toContain('.glass-regular');
  });

  it('drives rail, chat offset and topbar from the one 200ms scene clock', () => {
    const topbar = fs.readFileSync(path.join(process.cwd(), 'src/components/TopBar.tsx'), 'utf8');
    expect(topbar).toContain('duration-200');
    expect(topbar).toContain('var(--ease-scene)');
    const home = fs.readFileSync(path.join(process.cwd(), 'src/components/HomeRail.tsx'), 'utf8');
    expect(home).toContain('transition-[translate] duration-200');
    expect(home).toContain('var(--ease-scene)');
    expect(home).toContain('sceneTransition()');
    expect(css()).toContain('html.perf-reduce-motion .home-scene');
    const chat = fs.readFileSync(path.join(process.cwd(), 'src/components/ChatView.tsx'), 'utf8');
    expect(chat).toContain('transition-[padding] duration-200');
    expect(chat).toContain('var(--ease-scene)');
  });

  it('fades new bubbles on the shared curve and keeps a stable composer action', () => {
    const chat = fs.readFileSync(path.join(process.cwd(), 'src/components/ChatView.tsx'), 'utf8');
    expect(chat).toContain('bubbleTransition(isUser)');
    expect(chat).toContain('PLACEHOLDER_SUGGESTIONS');
    expect(chat).toContain('DUR.placeholderOut');
    expect(bubbleTransition(true)).toEqual({ duration: 0.4, ease: EASE_SCENE });
    expect(bubbleTransition(false)).toEqual({ duration: 0.5, ease: EASE_SCENE });
    expect(chat).toContain('chat-composer-action !size-9');
    expect(chat).toContain('mode="popLayout"');
    expect(css()).not.toContain('mark-sending-sweep');
  });


  it('drives the browser with a physical cursor, never DOM clicks', () => {
    const cu = fs.readFileSync(path.join(process.cwd(), 'server/computerUse.ts'), 'utf8');
    expect(cu).not.toContain('.first().click(');
    expect(cu).not.toContain('.first().fill(');
    expect(cu).toContain('physicalClickAt');
    expect(cu).toContain('page.mouse.move');
    expect(cu).toContain('keyboard.type');
    const ab = fs.readFileSync(path.join(process.cwd(), 'server/agentBrowser.ts'), 'utf8');
    expect(ab).not.toContain('history.go(');
    expect(ab).toContain('noteCursorPressed');
    expect(ab).toContain('keyEventBase');
    expect(ab).toContain('cursorPressedAt');
  });

  it('shows the live cursor in chat browser previews', () => {
    const chat = fs.readFileSync(path.join(process.cwd(), 'src/components/ChatView.tsx'), 'utf8');
    expect(chat).toContain('LiveBrowserPreview');
    const live = fs.readFileSync(path.join(process.cwd(), 'src/components/LiveBrowserPreview.tsx'), 'utf8');
    expect(live).toContain('getAgentBrowserPreview');
    expect(live).toContain('AgentCursorArrow');
    const cursor = fs.readFileSync(path.join(process.cwd(), 'src/components/AgentCursor.tsx'), 'utf8');
    expect(cursor).toContain('cursor-press-pulse');
  });


  it('routes cursor control through the CUA/OS driver with CDP fallback', () => {
    const driver = fs.readFileSync(path.join(process.cwd(), 'server/cursorDriver.ts'), 'utf8');
    expect(driver).toContain('CUA_DRIVER_RS_ENABLE_WAYLAND');
    expect(driver).toContain('cuaClickViewport');
    expect(driver).toContain('ydotool');
    expect(driver).toContain('detectWindowOriginViaGrim');
    expect(driver).toContain("MARK_CURSOR_OS !== '1'");
    const bridge = fs.readFileSync(path.join(process.cwd(), 'backend/computer_use_bridge.py'), 'utf8');
    expect(bridge).toContain('--force-renderer-accessibility');
    expect(bridge).toContain('--disable-blink-features=AutomationControlled');
    expect(bridge).toContain('--use-angle=gl-egl');
    expect(bridge).not.toContain('HeadlessChrome');
    expect(bridge).toContain('Chrome/155.0.0.0 Safari/537.36');
    const cu = fs.readFileSync(path.join(process.cwd(), 'server/computerUse.ts'), 'utf8');
    expect(cu).toContain('noteExternalCursor');
    expect(cu).toContain("MARK_AGENT_BROWSER_HEADED === '1'");
  });


  it('pins CUA cursor motion to the mark session over one MCP connection', () => {
    const driver = fs.readFileSync(path.join(process.cwd(), 'server/cursorDriver.ts'), 'utf8');
    expect(driver).toContain("CUA_SESSION = 'mark'");
    expect(driver).toContain('set_agent_cursor_motion');
    expect(driver).toContain("style: 'magnetic'");
    expect(driver).toContain("timing: 'fitts'");
    expect(driver).toContain('ensureMcp');
  });

  it('records the audit document', () => {
    const audit = fs.readFileSync(path.join(process.cwd(), 'docs/mark-premium-audit.md'), 'utf8');
    expect(audit).toContain('1450ms');
    expect(audit).toContain('Crafting your panel');
    expect(audit).toContain('--mode-dur');
  });
});
