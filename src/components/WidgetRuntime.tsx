import React, { useCallback, useMemo, useRef, useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import { transform } from 'sucrase';
import widgetStylesJson from '@shared/widget-styles.json';
import type { ResolvedTheme, WidgetPresentation } from '@shared/types';
import { Maximize2, Minimize2, Sparkles, GitBranch, Flame, ShoppingBag, Globe } from 'lucide-react';
import { Squircle } from './Squircle';

const HARK_EASE = [0.2, 0.9, 0.3, 1.08] as const;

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
  // Ensure RN-style flex column defaults when flexDirection is unset and display is not specified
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
>(({ style, onPress, onClick, disabled, children, ...rest }, ref) => {
  const [hovered, setHovered] = useState(false);
  return (
    <motion.button
      ref={ref}
      type="button"
      disabled={disabled}
      whileTap={disabled ? undefined : { scale: 0.97 }}
      transition={{ duration: 0.14, ease: HARK_EASE }}
      onClick={() => (onPress || onClick)?.()}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: 'flex',
        flexDirection: 'column',
        border: 'none',
        background: 'transparent',
        padding: 0,
        textAlign: 'left',
        cursor: disabled ? 'default' : 'pointer',
        opacity: hovered && !disabled ? 0.92 : 1,
        transition: 'opacity 140ms ease, background-color 140ms ease',
        ...adaptRnStyle(style),
      }}
      {...(rest as Record<string, unknown>)}
    >
      {children}
    </motion.button>
  );
});
WidgetPressable.displayName = 'WidgetPressable';

const WidgetScrollView = React.forwardRef<
  HTMLDivElement,
  { style?: unknown; horizontal?: boolean; contentContainerStyle?: unknown; children?: React.ReactNode }
>(({ style, horizontal, contentContainerStyle, children, ...rest }, ref) => (
  <div
    ref={ref}
    className="lark-scroll"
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
    <input type="checkbox" checked={Boolean(value)} onChange={(e) => onValueChange?.(e.target.checked)} />
  ),
  ActivityIndicator: () => <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />,
  StyleSheet: {
    create: <T extends Record<string, unknown>>(obj: T): T => obj,
    flatten: adaptRnStyle,
  },
};

function compileWidgetComponent(tsxBody: string): React.ComponentType<Record<string, unknown>> {
  const source = `
    function LarkRemoteWidget(props) {
      const { onAction, environment, contentHorizontalPadding, widgetStyle, widgetState, setWidgetState } = props;
      return (
        ${tsxBody}
      );
    }
  `;
  const compiled = transform(source, {
    filePath: 'LarkRemoteWidget.tsx',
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
  const fn = new Function(...keys, `"use strict";\n${compiled}\nreturn LarkRemoteWidget;`);
  const Comp = fn(...vals);
  if (typeof Comp !== 'function') {
    throw new Error('Widget TSX did not return a component');
  }
  return Comp as React.ComponentType<Record<string, unknown>>;
}

class WidgetErrorBoundary extends React.Component<
  { fallbackTitle: string; fallbackText: string; children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="p-3 text-xs text-[var(--text-secondary)]">
          <div className="font-medium text-[var(--text-primary)]">{this.props.fallbackTitle}</div>
          <div className="mt-1 opacity-80">{this.props.fallbackText}</div>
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

function AttributionIcon({ attr }: { attr: { brand?: string; symbol?: string } }) {
  if (attr.brand === 'GitHub') return <GitBranch className="h-3.5 w-3.5 text-[var(--text-secondary)]" />;
  if (attr.brand === 'Amazon') return <ShoppingBag className="h-3.5 w-3.5 text-[var(--text-secondary)]" />;
  if (attr.symbol === 'flame') return <Flame className="h-3.5 w-3.5 text-orange-400" />;
  if (attr.brand) return <Globe className="h-3.5 w-3.5 text-[var(--text-secondary)]" />;
  return <Sparkles className="h-3.5 w-3.5 text-[var(--text-secondary)]" />;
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
}

export const WidgetCard: React.FC<WidgetCardProps> = ({
  id,
  presentation,
  updatedAt,
  theme,
  onAction,
}) => {
  const [expanded, setExpanded] = useState(Boolean(presentation.openAtStart));
  const [hovered, setHovered] = useState(false);
  const [needsFold, setNeedsFold] = useState(false);
  const [localState, setLocalState] = useState<Record<string, unknown>>(() => presentation.widgetState || {});
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (presentation.widgetState) {
      setLocalState(presentation.widgetState);
    }
  }, [presentation.widgetState]);

  const handleSetWidgetState = useCallback(
    (
      updater:
        | Record<string, unknown>
        | ((prev: Record<string, unknown>) => Record<string, unknown>)
    ) => {
      setLocalState((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
        onAction('widget_state', { cardId: id, state: next });
        return next;
      });
    },
    [id, onAction]
  );

  const Compiled = useMemo(() => {
    try {
      return compileWidgetComponent(presentation.body);
    } catch (err) {
      return () => (
        <div className="p-3 text-xs text-[var(--text-secondary)]">
          <div className="font-medium text-[var(--text-primary)]">{presentation.fallback.title}</div>
          <div className="mt-1">{presentation.fallback.text}</div>
        </div>
      );
    }
  }, [presentation.body, presentation.fallback]);

  const styleLookup = useMemo(() => {
    const palette = theme === 'light' ? STYLES_MAP.light : STYLES_MAP.dark;
    return (key: string) => palette[key] || {};
  }, [theme]);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || presentation.foldExempt) return;
    const check = () => setNeedsFold(el.scrollHeight > 360);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [presentation.body, presentation.foldExempt, localState]);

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
      initial={{ opacity: 0, scale: 0.98, y: 6 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={{ duration: 0.26, ease: HARK_EASE, layout: { type: 'spring', stiffness: 168, damping: 23 } }}
      className="w-full"
    >
      <Squircle
        radius={22}
        className="group/card glass-regular modeT w-full transition-colors duration-150"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        data-testid={`widget-card-${id}`}
        data-folded={isFolded ? 'true' : 'false'}
      >
        {/* Top header */}
        <div className="flex items-center justify-between px-4 pt-3.5 pb-1.5">
          <div className="flex items-center gap-2 min-w-0">
            {presentation.header.attributions?.map((attr, idx) => (
              <span key={idx} className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--fill-tertiary)]">
                <AttributionIcon attr={attr} />
              </span>
            ))}
            {presentation.header.title && (
              <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                {presentation.header.title}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {needsFold && (
              <motion.button
                type="button"
                whileTap={{ scale: 0.92 }}
                onClick={() => setExpanded((e) => !e)}
                aria-label={expanded ? 'Collapse' : 'Expand'}
                data-testid={`widget-expand-${id}`}
                className={`inline-flex h-[28px] w-[28px] items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-opacity duration-[180ms] cursor-pointer ${
                  hovered
                    ? 'opacity-100 pointer-events-auto'
                    : 'opacity-0 pointer-events-none group-hover/card:opacity-100 group-hover/card:pointer-events-auto group-focus-within/card:opacity-100 group-focus-within/card:pointer-events-auto'
                }`}
              >
                {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              </motion.button>
            )}
            {(!needsFold || !hovered) && (
              <span className="text-[11px] text-[var(--text-secondary)]">{relativeTimeLabel(updatedAt)}</span>
            )}
          </div>
        </div>

        {/* Widget TSX Body with Hark 36px feathered fade mask + [data-feather-blur] */}
        <motion.div
          ref={bodyRef}
          layout
          animate={{ maxHeight: isFolded ? 360 : 2400 }}
          transition={{ type: 'spring', stiffness: 168, damping: 23 }}
          className={`relative px-4 pb-3.5 ${isFolded ? 'overflow-hidden' : ''}`}
          style={{
            '--peek': hovered ? 0.76 : 1,
            maskImage: isFolded
              ? 'linear-gradient(to bottom, black 0, black calc(100% - 36px * var(--peek, 1)), rgba(0,0,0,0) 100%)'
              : undefined,
            WebkitMaskImage: isFolded
              ? 'linear-gradient(to bottom, black 0, black calc(100% - 36px * var(--peek, 1)), rgba(0,0,0,0) 100%)'
              : undefined,
          } as React.CSSProperties}
        >
          <WidgetErrorBoundary fallbackTitle={presentation.fallback.title} fallbackText={presentation.fallback.text}>
            <Compiled
              onAction={onAction}
              environment={environment}
              contentHorizontalPadding={16}
              widgetStyle={styleLookup}
              widgetState={localState}
              setWidgetState={handleSetWidgetState}
            />
          </WidgetErrorBoundary>

          {isFolded && (
            <>
              <div
                data-feather-blur=""
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-[36px] backdrop-blur-[1.5px] transition-opacity duration-200 opacity-100"
              />
              <button
                type="button"
                onClick={() => setExpanded(true)}
                aria-label="Expand panel"
                className="absolute inset-x-0 bottom-0 h-[36px] w-full cursor-pointer bg-transparent"
              />
            </>
          )}
        </motion.div>

        {/* Footer actions */}
        {presentation.actions && presentation.actions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--stroke-secondary)] px-4 py-2.5">
            {presentation.actions.map((act) => (
              <motion.button
                key={act.id}
                type="button"
                whileTap={{ scale: 0.97 }}
                onClick={() => onAction(act.url ? 'open_url' : 'prompt', { prompt: act.prompt, url: act.url })}
                className="rounded-lg bg-[var(--fill-tertiary)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer transition-colors duration-150"
              >
                {act.label}
              </motion.button>
            ))}
          </div>
        )}
      </Squircle>
    </motion.div>
  );
};
