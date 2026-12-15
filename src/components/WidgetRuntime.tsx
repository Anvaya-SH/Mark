import React, { useCallback, useMemo, useRef, useState, useEffect } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { DUR, EASE_SCENE } from '../lib/motion';
import { usePerf } from '../lib/perf';
// Sucrase (~1.5 MB) is only needed when a widget actually compiles, so it is
// loaded on demand instead of shipping in the initial bundle.
type SucraseTransform = (code: string, options: Record<string, unknown>) => { code: string };
let sucrasePromise: Promise<SucraseTransform> | null = null;
function loadSucraseTransform(): Promise<SucraseTransform> {
  if (!sucrasePromise) {
    sucrasePromise = import('sucrase').then((m) => m.transform as unknown as SucraseTransform);
  }
  return sucrasePromise;
}
import widgetStylesJson from '@shared/widget-styles.json';
import type { ResolvedTheme, WidgetPresentation } from '@shared/types';
import { panelIconPath, validPanelPath } from '@shared/panelIcon';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  FlameIcon,
  GitBranchIcon,
  Globe02Icon,
  Maximize01Icon,
  Minimize01Icon,
  ShoppingBag01Icon,
} from '@hugeicons/core-free-icons';
import { MarkCloseIcon } from './MarkIcons';
import { Button } from './ui/Button';
import { ButtonGroup, ButtonGroupItem } from './ui/Button';
import { Switch } from './ui/fields';

const MARK_EASE = [0.2, 0.9, 0.3, 1.08] as const;

/** Measured fold geometry: 360px clipped body with a 36px feather (DataCards). */
export const WIDGET_FOLD_HEIGHT_PX = 360;
export const WIDGET_FOLD_FEATHER_PX = 36;
/** Skeleton min-height (px) reserved while Sucrase compiles, so loading never collapses to a title-only strip. */
export const WIDGET_SKELETON_MIN_HEIGHT_PX = 96;
const WIDGET_ERROR_DETAIL_MAX = 300;

/** One-line, capped error detail so compile/runtime failures surface honestly without dumping a stack into the card. */
function widgetErrorDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  // First non-empty line only: stack frames and multi-line code frames never reach the card.
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim()) ?? '';
  const text = firstLine
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret|token)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
  if (text.length <= WIDGET_ERROR_DETAIL_MAX) return text;
  return text.slice(0, WIDGET_ERROR_DETAIL_MAX - 1) + '\u2026';
}

type StyleMap = Record<string, Record<string, unknown>>;

const STYLES_MAP = widgetStylesJson.styles as {
  dark: StyleMap;
  light: StyleMap;
};

/**
 * Converts React Native numeric layout style tokens (paddingHorizontal, paddingVertical, gap, etc.)
 * into clean web React CSSProperties.
 */
function adaptRnStyle(input: unknown): React.CSSProperties {
  if (!input) return {};
  if (Array.isArray(input)) {
    return Object.assign({}, ...input.map(adaptRnStyle));
  }
  if (typeof input !== 'object') return {};
  const src = input as Record<string, unknown>;
  const out: Record<string, unknown> = { boxSizing: 'border-box' };
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined || v === null) continue;
    if (k === 'paddingHorizontal') {
      out.paddingLeft = v;
      out.paddingRight = v;
    } else if (k === 'paddingVertical') {
      out.paddingTop = v;
      out.paddingBottom = v;
    } else if (k === 'marginHorizontal') {
      out.marginLeft = v;
      out.marginRight = v;
    } else if (k === 'marginVertical') {
      out.marginTop = v;
      out.marginBottom = v;
    } else if (k === 'lineHeight' && typeof v === 'number') {
      out.lineHeight = `${v}px`;
    } else if (k === 'fontFamily' && typeof v === 'string' && v.startsWith('GTStandard')) {
      out.fontFamily = 'var(--font-sans)';
    } else if (k === 'fontVariant' && Array.isArray(v)) {
      if (v.includes('tabular-nums')) out.fontVariantNumeric = 'tabular-nums';
    } else if (k === 'shadowOffset' || k === 'elevation') {
      continue;
    } else {
      out[k] = v;
    }
  }
  if (out.display === undefined && (out.gap !== undefined || out.alignItems !== undefined || out.justifyContent !== undefined)) {
    out.display = 'flex';
    if (out.flexDirection === undefined) out.flexDirection = 'column';
  }
  return out as React.CSSProperties;
}

const WidgetView = React.forwardRef<HTMLDivElement, { style?: unknown; children?: React.ReactNode; onClick?: () => void }>(
  ({ style, children, ...rest }, ref) => (
    <div ref={ref} style={{ display: 'flex', flexDirection: 'column', ...adaptRnStyle(style) }} {...rest}>
      {children}
    </div>
  )
);
WidgetView.displayName = 'WidgetView';

const WidgetText = React.forwardRef<HTMLSpanElement, { style?: unknown; numberOfLines?: number; children?: React.ReactNode }>(
  ({ style, numberOfLines, children, ...rest }, ref) => {
    const clampStyle: React.CSSProperties =
      numberOfLines && numberOfLines > 0
        ? {
            overflow: 'hidden',
            display: '-webkit-box',
            WebkitLineClamp: numberOfLines,
            WebkitBoxOrient: 'vertical',
          }
        : {};
    return (
      <span ref={ref} style={{ fontFamily: 'var(--font-sans)', ...adaptRnStyle(style), ...clampStyle }} {...rest}>
        {children}
      </span>
    );
  }
);
WidgetText.displayName = 'WidgetText';

const WidgetImage = React.forwardRef<HTMLImageElement, { style?: unknown; source?: { uri?: string } | string; src?: string; alt?: string }>(
  ({ style, source, src, alt = '', ...rest }, ref) => {
    const resolvedSrc = typeof source === 'string' ? source : source?.uri || src || '';
    return <img ref={ref} src={resolvedSrc} alt={alt} style={{ display: 'block', objectFit: 'cover', ...adaptRnStyle(style) }} {...rest} />;
  }
);
WidgetImage.displayName = 'WidgetImage';

const WidgetPressable = React.forwardRef<
  HTMLButtonElement,
  { style?: unknown; onPress?: () => void; onClick?: () => void; disabled?: boolean; children?: React.ReactNode }
>(({ style, onPress, onClick, disabled, children, ...rest }, ref) => (
  <Button
    ref={ref as React.Ref<HTMLButtonElement>}
    type="button"
    size="sm"
    material="clear"
    disabled={disabled}
    onClick={() => (onPress || onClick)?.()}
    className="text-left"
    style={adaptRnStyle(style)}
    {...(rest as Record<string, unknown>)}
  >
    {children}
  </Button>
));
WidgetPressable.displayName = 'WidgetPressable';

const WidgetScrollView = React.forwardRef<
  HTMLDivElement,
  { style?: unknown; horizontal?: boolean; contentContainerStyle?: unknown; children?: React.ReactNode }
>(({ style, horizontal, contentContainerStyle, children, ...rest }, ref) => (
  <div
    ref={ref}
    className="mark-scroll"
    style={{
      overflowX: horizontal ? 'auto' : 'hidden',
      overflowY: horizontal ? 'hidden' : 'auto',
      display: 'flex',
      flexDirection: horizontal ? 'row' : 'column',
      ...adaptRnStyle(style),
      ...adaptRnStyle(contentContainerStyle),
    }}
    {...rest}
  >
    {children}
  </div>
));
WidgetScrollView.displayName = 'WidgetScrollView';

const makeSvgTag = (Tag: string) =>
  function SvgPrimitive({ children, ...props }: Record<string, unknown>) {
    return React.createElement(Tag, props, children as React.ReactNode);
  };

const ReactNativeSvg = {
  Svg: makeSvgTag('svg'),
  Circle: makeSvgTag('circle'),
  Path: makeSvgTag('path'),
  Rect: makeSvgTag('rect'),
  Line: makeSvgTag('line'),
  Polygon: makeSvgTag('polygon'),
  Polyline: makeSvgTag('polyline'),
  LinearGradient: makeSvgTag('linearGradient'),
  RadialGradient: makeSvgTag('radialGradient'),
  Stop: makeSvgTag('stop'),
  G: makeSvgTag('g'),
  Defs: makeSvgTag('defs'),
  ClipPath: makeSvgTag('clipPath'),
  Text: makeSvgTag('text'),
  TSpan: makeSvgTag('tspan'),
};

const ReactNative = {
  View: WidgetView,
  Text: WidgetText,
  Image: WidgetImage,
  Pressable: WidgetPressable,
  ScrollView: WidgetScrollView,
  Switch: ({ value, onValueChange }: { value?: boolean; onValueChange?: (v: boolean) => void }) => (
    <Switch
      checked={Boolean(value)}
      onChange={(next) => onValueChange?.(next)}
      size="sm"
      aria-label="Toggle setting"
    />
  ),
  ActivityIndicator: () => <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />,
  StyleSheet: {
    create: <T extends Record<string, unknown>>(obj: T): T => obj,
    flatten: adaptRnStyle,
  },
};

function compileWidgetComponent(
  tsxBody: string,
  transformFn: SucraseTransform
): React.ComponentType<Record<string, unknown>> {
  const source = `
    function MarkRemoteWidget(props) {
      const { onAction, environment, contentHorizontalPadding, widgetStyle, widgetState, setWidgetState } = props;
      return (
        ${tsxBody}
      );
    }
  `;
  const compiled = transformFn(source, {
    filePath: 'MarkRemoteWidget.tsx',
    jsxRuntime: 'classic',
    production: true,
    transforms: ['typescript', 'jsx'],
  }).code;

  const scope = {
    React,
    ReactNative,
    ReactNativeSvg,
    View: WidgetView,
    Text: WidgetText,
    Image: WidgetImage,
    Pressable: WidgetPressable,
    ScrollView: WidgetScrollView,
  };
  const keys = Object.keys(scope);
  const vals = Object.values(scope);
  const fn = new Function(...keys, `"use strict";\n${compiled}\nreturn MarkRemoteWidget;`);
  const Comp = fn(...vals);
  if (typeof Comp !== 'function') {
    throw new Error('Widget TSX did not return a component');
  }
  return Comp as React.ComponentType<Record<string, unknown>>;
}

export class WidgetErrorBoundary extends React.Component<
  { fallbackTitle: string; fallbackText: string; children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      const detail = widgetErrorDetail(this.state.error);
      return (
        <div role="alert" data-testid="widget-runtime-error" className="min-w-0 p-3 text-xs text-[var(--text-secondary)]">
          <div className="font-medium text-[var(--text-primary)]">{this.props.fallbackTitle}</div>
          {this.props.fallbackText && <div className="mt-1 break-words opacity-80">{this.props.fallbackText}</div>}
          {detail && (
            <div data-testid="widget-error-detail" className="mt-1 break-words font-mono text-[11px] leading-[16px]">
              {detail}
            </div>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}

function relativeTimeLabel(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'Now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const d = Math.floor(hr / 24);
  return `${d}d ago`;
}

function AttributionIcon({ attr, title, path }: {
  attr: { brand?: string; symbol?: string };
  title: string;
  path?: string;
}) {
  const drawing = validPanelPath(path);
  if (drawing || (!attr.brand && attr.symbol !== 'flame')) {
    return (
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
        className="text-[var(--text-primary)]">
        <path d={drawing ?? panelIconPath(title, attr.symbol)} />
      </svg>
    );
  }
  if (attr.brand === 'GitHub') return <HugeiconsIcon icon={GitBranchIcon} className="size-3.5 text-[var(--text-secondary)]" />;
  if (attr.brand === 'Amazon') return <HugeiconsIcon icon={ShoppingBag01Icon} className="size-3.5 text-[var(--text-secondary)]" />;
  if (attr.symbol === 'flame') return <HugeiconsIcon icon={FlameIcon} className="size-3.5 text-orange-400" />;
  return <HugeiconsIcon icon={Globe02Icon} className="size-3.5 text-[var(--text-secondary)]" />;
}

interface WidgetCardProps {
  id: string;
  presentation: WidgetPresentation & { widgetState?: Record<string, unknown> };
  updatedAt: string;
  theme: ResolvedTheme;
  onAction: (
    kind: string,
    payload?: { prompt?: string; url?: string; cardId?: string; state?: Record<string, unknown> }
  ) => void;
  onDismiss?: (id: string) => void;
  /** Whether the panel header shows a dismiss (×) button. Defaults to true when onDismiss is provided. */
  dismissible?: boolean;
}

export const WidgetCard: React.FC<WidgetCardProps> = ({
  id,
  presentation,
  updatedAt,
  theme,
  onAction,
  onDismiss,
  dismissible = true,
}) => {
  const perf = usePerf();
  const prefersReducedMotion = useReducedMotion();
  const reduceMotion = perf.reduceMotion || Boolean(prefersReducedMotion);
  const [expanded, setExpanded] = useState(Boolean(presentation.openAtStart));
  const [hovered, setHovered] = useState(false);
  const [needsFold, setNeedsFold] = useState(false);
  const [localState, setLocalState] = useState<Record<string, unknown>>(
    () => presentation.widgetState || presentation.initialState || {}
  );
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const needsFoldRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (presentation.widgetState) {
      setLocalState(presentation.widgetState);
    }
  }, [presentation.widgetState]);

  // Widget actions never fail silently: sync throws and returned-promise rejections surface in the card (capped detail) instead of an unhandled rejection or a fake success.
  const dispatchAction = useCallback(
    (kind: string, payload?: Parameters<WidgetCardProps['onAction']>[1]) => {
      setActionError(null);
      try {
        const result = onAction(kind, payload) as unknown;
        const maybePromise = result as { catch?: unknown } | null;
        if (maybePromise && typeof maybePromise.catch === 'function') {
          void (result as Promise<unknown>).catch((err: unknown) => {
            setActionError(widgetErrorDetail(err) || 'Widget action failed');
          });
        }
      } catch (err) {
        setActionError(widgetErrorDetail(err) || 'Widget action failed');
      }
    },
    [onAction]
  );

  const handleSetWidgetState = useCallback(
    (
      updater:
        | Record<string, unknown>
        | ((prev: Record<string, unknown>) => Record<string, unknown>)
    ) => {
      const next = typeof updater === 'function' ? updater(localState) : { ...localState, ...updater };
      setLocalState(next);
      dispatchAction('widget_state', { cardId: id, state: next });
    },
    [id, dispatchAction, localState]
  );

  const [Compiled, setCompiled] = useState<React.ComponentType<Record<string, unknown>> | null>(null);
  const [compiledBody, setCompiledBody] = useState<string | null>(null);
  const [compileError, setCompileError] = useState<string | null>(null);
  const [compileErrorBody, setCompileErrorBody] = useState<string | null>(null);
  // Tag compiled/error state with the body it belongs to: a new body renders its own skeleton/error, never the previous body, even for the frame before the compile effect runs.
  const ActiveCompiled = Compiled && compiledBody === presentation.body ? Compiled : null;
  const ActiveCompileError = !presentation.body?.trim()
    ? 'Widget body is empty'
    : compileErrorBody === presentation.body
      ? compileError
      : null;

  useEffect(() => {
    let cancelled = false;
    // Clear the previous widget first: a stale body must never mask a new body that fails to compile.
    setCompiled(null);
    setCompiledBody(null);
    setCompileError(null);
    setCompileErrorBody(null);
    setActionError(null);
    if (!presentation.body?.trim()) {
      setCompileError('Widget body is empty');
      setCompileErrorBody(presentation.body);
      return;
    }
    loadSucraseTransform()
      .then((transformFn) => {
        if (cancelled) return;
        try {
          const Comp = compileWidgetComponent(presentation.body, transformFn);
          if (!cancelled) {
            setCompiledBody(presentation.body);
            setCompiled(() => Comp);
          }
        } catch (err) {
          if (!cancelled) {
            setCompileErrorBody(presentation.body);
            setCompileError(widgetErrorDetail(err) || 'Widget failed to compile');
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setCompileErrorBody(presentation.body);
          setCompileError(widgetErrorDetail(err) || 'Widget compiler failed to load');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [presentation.body]);

  const styleLookup = useMemo(() => {
    const palette = theme === 'light' ? STYLES_MAP.light : STYLES_MAP.dark;
    return (key: string) => palette[key] || {};
  }, [theme]);

  useEffect(() => {
    if (presentation.foldExempt) {
      needsFoldRef.current = false;
      setNeedsFold(false);
      return;
    }
    const el = bodyRef.current;
    const inner = contentRef.current;
    if (!el) return;
    // scrollHeight stays the unconstrained content height even while the wrapper is clamped to the fold,
    // and observing the inner content catches height changes (images, state) that never resize the clamped wrapper.
    // The ref guard only commits on an actual change, so a fold-driven resize of the wrapper cannot loop the observer.
    const check = () => {
      const next = (el.scrollHeight || inner?.scrollHeight || 0) > WIDGET_FOLD_HEIGHT_PX;
      if (needsFoldRef.current === next) return;
      needsFoldRef.current = next;
      setNeedsFold(next);
    };
    check();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', check);
      return () => window.removeEventListener('resize', check);
    }
    const ro = new ResizeObserver(check);
    ro.observe(el);
    if (inner) ro.observe(inner);
    window.addEventListener('resize', check);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', check);
    };
  }, [presentation.body, presentation.foldExempt, ActiveCompiled, ActiveCompileError, localState]);

  const environment = useMemo(
    () => ({
      colorScheme: theme,
      variables: {
        panelOpen: expanded,
      },
    }),
    [theme, expanded]
  );

  const isFolded = !expanded && needsFold;

  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.99, y: 6, filter: 'blur(4px)' }}
      animate={{ opacity: 1, scale: 1, y: 0, filter: 'blur(0px)' }}
      transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1], layout: { type: 'spring', stiffness: 168, damping: 23 } }}
      className="w-full"
    >
      <div
        className="group/card w-full rounded-[24px] surface-panel transition-colors duration-150"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        data-testid={`widget-card-${id}`}
        data-folded={isFolded ? 'true' : 'false'}
      >
        {/* Top header */}
        <div className="flex items-center justify-between gap-2 px-4 pt-3.5 pb-1.5">
          <div className="flex items-center gap-2 min-w-0">
            {(presentation.header.attributions?.length ? presentation.header.attributions : [{}]).map((attr, idx) => (
              <span key={idx} className="inline-flex size-5 items-center justify-center rounded-full bg-[var(--fill-tertiary)]">
                <AttributionIcon attr={attr} title={presentation.header.title || id} path={idx === 0 ? presentation.header.iconPath : undefined} />
              </span>
            ))}
            {presentation.header.title && (
              <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                {presentation.header.title}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {needsFold && (
              <Button
                type="button"
                size="sm"
                material="clear"
                className="w-8 !px-0"
                onClick={() => setExpanded((e) => !e)}
                aria-label={expanded ? 'Collapse panel' : 'Expand panel'}
                data-testid={`widget-expand-${id}`}
                icon={<HugeiconsIcon icon={expanded ? Minimize01Icon : Maximize01Icon} />}
              />
            )}
            <span className="text-[11px] text-[var(--text-secondary)]">{relativeTimeLabel(updatedAt)}</span>
            {onDismiss && dismissible && (
              <Button
                type="button"
                size="sm"
                material="clear"
                className="w-8 !px-0"
                onClick={() => onDismiss(id)}
                aria-label="Dismiss panel"
                data-testid={`widget-dismiss-${id}`}
                icon={<MarkCloseIcon size={14} />}
              />
            )}
          </div>
        </div>

        {/* Widget TSX Body with feathered fold: height animates on the 200ms scene clock, not a spring. */}
        <motion.div
          ref={bodyRef}
          initial={false}
          animate={{ height: isFolded ? WIDGET_FOLD_HEIGHT_PX : 'auto' }}
          transition={reduceMotion ? { duration: 0 } : { duration: DUR.scene, ease: EASE_SCENE }}
          className="relative min-w-0 max-w-full overflow-hidden px-4 pb-3.5"
          aria-busy={!ActiveCompiled && !ActiveCompileError ? true : undefined}
          style={{
            '--peek': hovered ? 0.76 : 1,
            maskImage: isFolded ? 'linear-gradient(to bottom, black 0, black calc(100% - ' + WIDGET_FOLD_FEATHER_PX + 'px * var(--peek, 1)), rgba(0,0,0,0) 100%)' : undefined,
            WebkitMaskImage: isFolded ? 'linear-gradient(to bottom, black 0, black calc(100% - ' + WIDGET_FOLD_FEATHER_PX + 'px * var(--peek, 1)), rgba(0,0,0,0) 100%)' : undefined,
          } as React.CSSProperties}
        >
          <div ref={contentRef} className="min-w-0 max-w-full">
            <WidgetErrorBoundary key={presentation.body} fallbackTitle={presentation.fallback.title} fallbackText={presentation.fallback.text}>
              {ActiveCompiled ? (
                <ActiveCompiled
                  onAction={dispatchAction}
                  environment={environment}
                  contentHorizontalPadding={16}
                  widgetStyle={styleLookup}
                  widgetState={localState}
                  setWidgetState={handleSetWidgetState}
                />
              ) : ActiveCompileError ? (
                <div role="alert" data-testid={`widget-error-${id}`} className="min-w-0 p-3 text-xs text-[var(--text-secondary)]">
                  <div className="font-medium text-[var(--text-primary)]">{presentation.fallback.title}</div>
                  <div className="mt-1 break-words">{presentation.fallback.text}</div>
                  <div data-testid={`widget-compile-error-${id}`} className="mt-1 break-words font-mono text-[11px] leading-[16px]">
                    {ActiveCompileError}
                  </div>
                </div>
              ) : (
                <div role="status" data-testid={`widget-skeleton-${id}`} aria-label="Loading widget" className="space-y-2 p-3" style={{ minHeight: WIDGET_SKELETON_MIN_HEIGHT_PX }}>
                  <div className="mark-shimmer-surface relative h-4 w-3/4 overflow-hidden rounded-md bg-[var(--panel-skeleton-fill)]" />
                  <div className="mark-shimmer-surface relative h-12 w-full overflow-hidden rounded-[12px] bg-[var(--panel-skeleton-fill)]" />
                </div>
              )}
            </WidgetErrorBoundary>
          </div>

          {isFolded && (
            <div
              data-feather-blur=""
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[36px]"
              style={{
                // Low tier drops backdrop blur entirely (perf.ts reduceTransparency); otherwise the shared --fx-glass feather token, 1.5px fallback.
                backdropFilter: perf.reduceTransparency ? 'none' : 'var(--fx-glass-feather-blur, blur(1.5px))',
                WebkitBackdropFilter: perf.reduceTransparency ? 'none' : 'var(--fx-glass-feather-blur, blur(1.5px))',
              } as React.CSSProperties}
            />
          )}
        </motion.div>

        {actionError && (
          <div role="alert" data-testid={`widget-action-error-${id}`} className="border-t border-[var(--stroke-secondary)] px-4 py-2 text-xs text-[var(--text-secondary)]">
            <span className="font-medium text-[var(--text-primary)]">Widget action failed.</span>{' '}
            <span className="break-words">{actionError}</span>
          </div>
        )}

        {/* Footer actions */}
        {(isFolded || (presentation.actions && presentation.actions.length > 0)) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--stroke-secondary)] px-4 py-2.5">
            {presentation.actions && presentation.actions.length > 1 ? (
              <ButtonGroup size="sm" material="clear" aria-label="Panel actions">
                {presentation.actions.map((act) => (
                  <ButtonGroupItem
                    key={act.id}
                    onClick={() => dispatchAction(act.url ? 'open_url' : 'prompt', { prompt: act.prompt, url: act.url })}
                  >
                    {act.label}
                  </ButtonGroupItem>
                ))}
              </ButtonGroup>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {presentation.actions?.map((act) => (
                  <Button
                    key={act.id}
                    type="button"
                    size="sm"
                    material="clear"
                    onClick={() => dispatchAction(act.url ? 'open_url' : 'prompt', { prompt: act.prompt, url: act.url })}
                  >
                    {act.label}
                  </Button>
                ))}
              </div>
            )}

            {isFolded && (
              <Button
                type="button"
                size="sm"
                material="clear"
                icon={<HugeiconsIcon icon={Maximize01Icon} />}
                onClick={() => setExpanded(true)}
                aria-label="Expand panel content"
              >
                Expand
              </Button>
            )}
          </div>
        )}
      </div>
    </motion.div>
  );
};
