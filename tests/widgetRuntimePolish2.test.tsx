import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  WidgetCard,
  WidgetErrorBoundary,
  WIDGET_FOLD_FEATHER_PX,
  WIDGET_FOLD_HEIGHT_PX,
  WIDGET_SKELETON_MIN_HEIGHT_PX,
} from '../src/components/WidgetRuntime';
import { DUR, EASE_SCENE } from '../src/lib/motion';
import type { WidgetPresentation } from '../shared/types';

function source(): string {
  return fs.readFileSync(path.join(process.cwd(), 'src/components/WidgetRuntime.tsx'), 'utf8');
}

function tokens(): string {
  return fs.readFileSync(path.join(process.cwd(), 'src/styles/tokens.css'), 'utf8');
}

const presentation: WidgetPresentation = {
  requiredRuntimeVersion: '3.1.0',
  body: '<View><Text>hello widget</Text></View>',
  header: { title: 'Weather Panel' },
  actions: [],
  fallback: { title: 'Weather Panel', text: 'panel fallback text' },
};

function renderBoundaryError(message: string): string {
  const boundary = new WidgetErrorBoundary({ fallbackTitle: 'Panel failed', fallbackText: 'The panel could not render.', children: null });
  boundary.state = { error: new Error(message) };
  return renderToStaticMarkup(<>{boundary.render()}</>);
}

function errorDetailText(html: string): string {
  const match = html.match(/data-testid="widget-error-detail"[^>]*>([^<]*)</);
  return match ? match[1] : '';
}

describe('WidgetRuntime round 2 measured constants', () => {
  it('keeps 360px fold / 36px feather / 96px skeleton and pins the feather class to the constant', () => {
    expect(WIDGET_FOLD_HEIGHT_PX).toBe(360);
    expect(WIDGET_FOLD_FEATHER_PX).toBe(36);
    expect(WIDGET_SKELETON_MIN_HEIGHT_PX).toBe(96);
    // The Tailwind arbitrary class must be a literal, so pin it to the exported constant value.
    expect(source()).toContain(`h-[${WIDGET_FOLD_FEATHER_PX}px]`);
    expect(source()).toContain('data-feather-blur=""');
    expect(source()).toContain('maskImage: isFolded ?');
    expect(source()).toContain('WebkitMaskImage: isFolded ?');
    expect(source()).toContain("WIDGET_FOLD_FEATHER_PX + 'px * var(--peek, 1))");
  });

  it('folds/expands height on the 200ms scene clock with no spring and a reduced-motion zero', () => {
    expect(DUR.scene).toBe(0.2);
    expect(EASE_SCENE).toEqual([0.25, 0.1, 0.35, 0.9]);
    const src = source();
    const start = src.indexOf('Widget TSX Body with feathered fold');
    const end = src.indexOf('aria-busy=', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const foldSegment = src.slice(start, end);
    expect(foldSegment).toContain('height: isFolded ? WIDGET_FOLD_HEIGHT_PX : \'auto\'');
    expect(foldSegment).toContain('transition={reduceMotion ? { duration: 0 } : { duration: DUR.scene, ease: EASE_SCENE }}');
    expect(foldSegment).not.toContain("type: 'spring'");
    expect(foldSegment).not.toContain('stiffness');
    expect(foldSegment).not.toContain('2400');
  });

  it('keeps both theme style maps wired through widgetStyle lookup', () => {
    expect(source()).toContain("theme === 'light' ? STYLES_MAP.light : STYLES_MAP.dark");
  });
});

describe('WidgetRuntime feather blur low-tier fallback', () => {
  it('gates the --fx-glass-feather-blur fallback on reduceTransparency for both vendor properties', () => {
    const src = source();
    const gate = "perf.reduceTransparency ? 'none' : 'var(--fx-glass-feather-blur, blur(1.5px))'";
    expect(src.split(gate).length - 1).toBe(2);
    expect(src).toContain('backdropFilter:');
    expect(src).toContain('WebkitBackdropFilter:');
  });

  it('relies on the undefined-token fallback, with tokens.css dropping feather blur on the low tier', () => {
    const css = tokens();
    // No --fx-glass token is defined (premiumMotion pins this); the var() fallback in WidgetRuntime is the value.
    expect(css).not.toContain('--fx-glass');
    expect(css).toContain("[data-feather-blur] {");
    expect(css).toContain("html[data-perf='low'] [data-feather-blur]");
    expect(css).toContain('backdrop-filter: none');
  });
});

describe('WidgetRuntime error surfacing (cap 300, role=alert, no stack/secret leak)', () => {
  it('caps detail at exactly 300 chars with an ellipsis', () => {
    const html = renderBoundaryError('x'.repeat(400));
    const detail = errorDetailText(html);
    expect(html).toContain('role="alert"');
    expect(detail.length).toBeLessThanOrEqual(300);
    expect(detail.endsWith('…')).toBe(true);
    expect(detail).not.toContain('x'.repeat(400));
  });

  it('shows only the first line, never stack frames', () => {
    const html = renderBoundaryError('widget exploded\n    at Widget (WidgetRuntime.tsx:10:5)\n    at render (internal.ts:1:1)');
    expect(errorDetailText(html)).toBe('widget exploded');
    expect(html).not.toContain('at Widget');
    expect(html).not.toContain('WidgetRuntime.tsx:10');
    expect(html).not.toContain('internal.ts');
  });

  it('redacts secret-shaped values before capping', () => {
    const html = renderBoundaryError('request failed api_key=supersecretvalue Bearer abcdefghijtoken sk-1234567890abcdef');
    const detail = errorDetailText(html);
    expect(detail).toContain('api_key=[redacted]');
    expect(detail).toContain('Bearer [redacted]');
    expect(detail).toContain('[redacted]');
    expect(detail).not.toContain('supersecretvalue');
    expect(detail).not.toContain('abcdefghijtoken');
    expect(detail).not.toContain('sk-1234567890abcdef');
  });

  it('keeps honest plain messages intact, including the bare word token', () => {
    expect(errorDetailText(renderBoundaryError('widget exploded: bad token'))).toBe('widget exploded: bad token');
  });

  it('routes both compile failure paths through the capped detail with role=alert testids', () => {
    const src = source();
    expect((src.match(/setCompileError\(widgetErrorDetail\(err\)/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(src).toContain('role="alert"');
    expect(src).toContain('widget-error-');
    expect(src).toContain('widget-compile-error-');
    expect(src).toContain('const detail = widgetErrorDetail(this.state.error)');
  });
});

describe('WidgetRuntime stale compiled/error clearing', () => {
  it('body-tags compiled and error state so a new body cannot render the previous widget', () => {
    const src = source();
    expect(src).toContain('compiledBody === presentation.body');
    expect(src).toContain('compileErrorBody === presentation.body');
    expect(src).toContain('setCompiled(null)');
    expect(src).toContain('setCompiledBody(null)');
    expect(src).toContain('setCompileErrorBody(null)');
    expect(src).toContain('aria-busy={!ActiveCompiled && !ActiveCompileError');
    expect(src).not.toContain('{Compiled ? (');
    expect(src).not.toContain('compileError ? (');
  });

  it('remounts the error boundary per body so a prior runtime error cannot stick to a new body', () => {
    expect(source()).toContain('key={presentation.body}');
  });

  it('renders an empty body as an immediate alert, never the compiling skeleton', () => {
    const html = renderToStaticMarkup(
      <WidgetCard
        id="w-empty"
        presentation={{ ...presentation, body: '   ' }}
        updatedAt={new Date().toISOString()}
        theme="dark"
        onAction={() => {}}
      />
    );
    expect(html).toContain('data-testid="widget-card-w-empty"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="widget-error-w-empty"');
    expect(html).toContain('Widget body is empty');
    expect(html).not.toContain('widget-skeleton-w-empty');
    expect(html).not.toContain('aria-busy="true"');
  });
});

describe('WidgetRuntime skeleton only while compiling', () => {
  it('shows the 96px skeleton (aria-busy) on first render with no error or action-failure chrome', () => {
    const html = renderToStaticMarkup(
      <WidgetCard
        id="w-loading"
        presentation={presentation}
        updatedAt={new Date().toISOString()}
        theme="light"
        onAction={() => {}}
      />
    );
    expect(html).toContain('data-testid="widget-skeleton-w-loading"');
    expect(html).toContain('min-height:96px');
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('widget-error-w-loading');
    expect(html).not.toContain('widget-action-error-w-loading');
    expect(html).not.toContain('Widget action failed');
  });

  it('orders branches compiled, then error, then skeleton, with the skeleton on the 96px constant', () => {
    const src = source();
    const compiledAt = src.indexOf('{ActiveCompiled ? (');
    const errorAt = src.indexOf('ActiveCompileError ? (', compiledAt);
    const skeletonAt = src.indexOf('widget-skeleton-', errorAt);
    expect(compiledAt).toBeGreaterThan(-1);
    expect(errorAt).toBeGreaterThan(compiledAt);
    expect(skeletonAt).toBeGreaterThan(errorAt);
    expect(src).toContain('style={{ minHeight: WIDGET_SKELETON_MIN_HEIGHT_PX }}');
  });
});

describe('WidgetRuntime fold re-measure without observer loops', () => {
  it('observes inner content and only commits on a changed fold verdict', () => {
    const src = source();
    expect(src).toContain('ro.observe(el)');
    expect(src).toContain('ro.observe(inner)');
    expect(src).toContain('ro.disconnect()');
    expect(src).toContain('(el.scrollHeight || inner?.scrollHeight || 0) > WIDGET_FOLD_HEIGHT_PX');
    expect(src).toContain('needsFoldRef.current === next');
    expect(src).toContain('needsFoldRef.current = next');
    expect(src).not.toContain('const check = () => setNeedsFold(');
    expect(src).toContain('[presentation.body, presentation.foldExempt, ActiveCompiled, ActiveCompileError, localState]');
  });
});

describe('WidgetRuntime action errors are honest', () => {
  it('routes widget and footer actions through a dispatcher that surfaces sync and async failures', () => {
    const src = source();
    expect(src).toContain('onAction={dispatchAction}');
    expect(src).toContain('dispatchAction(act.url');
    expect(src).toContain("dispatchAction('widget_state'");
    expect(src).toContain("typeof maybePromise.catch === 'function'");
    expect(src).toContain('setActionError(widgetErrorDetail(err)');
    expect(src).toContain('Widget action failed');
    expect(src).toContain('widget-action-error-');
    expect(src).not.toContain('onAction={onAction}');
    expect(src).not.toContain('onClick={() => onAction(');
  });

  it('applies widgetState outside the state updater so dispatch is not a double-invoked side effect', () => {
    const src = source();
    expect(src).toContain('updater(localState)');
    expect(src).toContain('setLocalState(next);');
    expect(src).not.toContain("onAction('widget_state'");
  });
});
