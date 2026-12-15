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

const presentation: WidgetPresentation = {
  requiredRuntimeVersion: '3.1.0',
  body: '<View><Text>hello widget</Text></View>',
  header: { title: 'Weather Panel' },
  actions: [],
  fallback: { title: 'Weather Panel', text: 'panel fallback text' },
};


describe('WidgetRuntime measured constants', () => {
  it('keeps the 360px fold, 36px feather and 96px skeleton reserve', () => {
    expect(WIDGET_FOLD_HEIGHT_PX).toBe(360);
    expect(WIDGET_FOLD_FEATHER_PX).toBe(36);
    expect(WIDGET_SKELETON_MIN_HEIGHT_PX).toBe(96);
  });

  it('folds on the 200ms scene clock', () => {
    expect(DUR.scene).toBe(0.2);
    expect(EASE_SCENE).toEqual([0.25, 0.1, 0.35, 0.9]);
  });
});

describe('WidgetCard loading skeleton (no title-only collapse)', () => {
  it('reserves skeleton height while Sucrase compiles and does not show fallback text', () => {
    const html = renderToStaticMarkup(
      <WidgetCard
        id="w-skeleton"
        presentation={presentation}
        updatedAt={new Date().toISOString()}
        theme="dark"
        onAction={() => {}}
      />
    );
    expect(html).toContain('data-testid="widget-card-w-skeleton"');
    expect(html).toContain('data-folded="false"');
    expect(html).toContain('data-testid="widget-skeleton-w-skeleton"');
    expect(html).toContain('min-height:96px');
    expect(html).toContain('mark-shimmer-surface');
    expect(html).toContain('--panel-skeleton-fill');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('Weather Panel');
    expect(html).not.toContain('panel fallback text');
    expect(html).not.toContain('widget-error-w-skeleton');
  });
});

describe('WidgetErrorBoundary honest errors', () => {
  // React's server renderer rethrows instead of invoking class boundaries, so drive render() with derived state directly (same branch the client hits via getDerivedStateFromError).
  function renderBoundaryError(message: string): string {
    const boundary = new WidgetErrorBoundary({ fallbackTitle: 'Panel failed', fallbackText: 'The panel could not render.', children: null });
    boundary.state = { error: new Error(message) };
    return renderToStaticMarkup(<>{boundary.render()}</>);
  }

  it('surfaces the actual runtime error instead of a blank/generic card', () => {
    const html = renderBoundaryError('widget exploded: bad token');
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="widget-runtime-error"');
    expect(html).toContain('Panel failed');
    expect(html).toContain('The panel could not render.');
    expect(html).toContain('data-testid="widget-error-detail"');
    expect(html).toContain('widget exploded: bad token');
  });

  it('caps error detail at 300 chars with an ellipsis', () => {
    const html = renderBoundaryError('x'.repeat(400));
    expect(html).toContain('…');
    expect(html).not.toContain('x'.repeat(400));
  });
});

describe('WidgetRuntime source contracts', () => {
  it('animates fold height on the scene clock and respects reduced motion', () => {
    const src = source();
    expect(src).toContain("animate={{ height: isFolded ? WIDGET_FOLD_HEIGHT_PX : 'auto' }}");
    expect(src).toContain('transition={reduceMotion ? { duration: 0 } : { duration: DUR.scene, ease: EASE_SCENE }}');
    expect(src).toContain('useReducedMotion');
    expect(src).toContain('perf.reduceMotion');
    expect(src).not.toContain('animate={{ maxHeight: isFolded ? 360 : 2400 }}');
  });

  it('fixes the feather class and gates its blur on the perf tier', () => {
    const src = source();
    expect(src).toContain('h-[36px]');
    expect(src).not.toContain('h-[36px]-[1.5px]');
    expect(src).toContain("WIDGET_FOLD_FEATHER_PX + 'px * var(--peek, 1)),");
    expect(src).toContain("perf.reduceTransparency ? 'none' : 'var(--fx-glass-feather-blur, blur(1.5px))'");
    expect(src).toContain("from '../lib/perf'");
  });

  it('measures unfolded content on resize and contains overflow', () => {
    const src = source();
    expect(src).toContain('contentRef');
    expect(src).toContain('ro.observe(inner)');
    expect(src).toContain("window.addEventListener('resize', check)");
    expect(src).toContain('el.scrollHeight || inner?.scrollHeight');
    expect(src).toContain('min-w-0 max-w-full overflow-hidden px-4 pb-3.5');
    expect(src).toContain('className="min-w-0 max-w-full"');
  });

  it('surfaces compile errors honestly and clears stale widgets on body change', () => {
    const src = source();
    expect(src).toContain('setCompiled(null)');
    expect(src).toContain("setCompileError('Widget body is empty')");
    expect(src).toContain('setCompileError(widgetErrorDetail(err)');
    expect(src).toContain('widget-compile-error-');
    expect(src).toContain('role="alert"');
    expect(src).toContain('const detail = widgetErrorDetail(this.state.error)');
    expect(src).not.toContain('compileFailed');
  });

  it('keeps the outer 450ms panel reveal asserted by premiumMotion', () => {
    const src = source();
    expect(src).toContain('duration: 0.45');
    expect(src).toContain("filter: 'blur(4px)'");
  });
});