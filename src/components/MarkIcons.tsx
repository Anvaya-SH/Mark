import React from 'react';

export interface MarkIconProps extends React.SVGProps<SVGSVGElement> {
  size?: number;
  className?: string;
}

const MARK_ICON_VIEWBOX = '0 0 16 16';

function resolveIconSize(size: number | undefined): number {
  return typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 16;
}

// Box-driving style keys a caller must not use to break the square box:
// CSS width/height beat the width/height attributes, and min/max or
// aspect-ratio can clamp one axis only (asymmetric distortion).
const ICON_SIZE_STYLE_KEYS = new Set([
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'aspectRatio',
]);

function sanitizeIconStyle(style: React.CSSProperties | undefined): React.CSSProperties | undefined {
  if (!style || typeof style !== 'object' || Array.isArray(style)) return undefined;
  const entries = Object.entries(style).filter(([key]) => !ICON_SIZE_STYLE_KEYS.has(key));
  return entries.length > 0 ? (Object.fromEntries(entries) as React.CSSProperties) : undefined;
}

// Tailwind size utilities (w-/h-/size-/min-/max-, incl. variant-prefixed and
// arbitrary-property forms) would override the width/height attributes from
// a stylesheet the class order cannot outrank — strip them so `size` stays
// the single source of truth. Colour/spacing/etc. classes pass through.
const ICON_SIZE_CLASS_RE = /^(size|min-w|max-w|min-h|max-h|w|h)-|^\[(width|height|min-width|max-width|min-height|max-height|aspect-ratio):/;

function sanitizeIconClassName(className: unknown): string {
  if (typeof className !== 'string') return '';
  return className
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => !ICON_SIZE_CLASS_RE.test(token.replace(/^(?:[a-z0-9-]+:)+/, '')))
    .join(' ');
}

// Single source of truth for every 16-unit glyph: fixed square box (no layout
// shift on icon swap), shrink-0 in flex parents, and aria-hidden unless the
// caller supplies an accessible name (then role="img" instead). Caller-passed
// width/height/viewBox/fill, box-driving style keys and size utility classes
// are ignored so one-sided overrides cannot distort or crop the glyph; other
// style/data-*/handlers pass through untouched. Rendered children are the
// glyph paths themselves, so a caller-supplied child is not an accessible
// name and does not un-hide the icon.
function markIconSvgProps(props: MarkIconProps): React.SVGProps<SVGSVGElement> {
  const { size, className, style, width: _width, height: _height, viewBox: _viewBox, fill: _fill, role, 'aria-hidden': _ariaHidden, ...rest } = props;
  const label = rest['aria-label'];
  const labelledBy = rest['aria-labelledby'];
  const labelled =
    (typeof label === 'string' && label.trim() !== '') ||
    (typeof labelledBy === 'string' && labelledBy.trim() !== '');
  const resolved = resolveIconSize(size);
  const cleanClassName = sanitizeIconClassName(className);
  const cleanStyle = sanitizeIconStyle(style);
  return {
    ...rest,
    ...(cleanStyle ? { style: cleanStyle } : {}),
    width: resolved,
    height: resolved,
    viewBox: MARK_ICON_VIEWBOX,
    fill: 'none',
    'data-slot': 'icon',
    focusable: 'false',
    className: cleanClassName ? 'shrink-0 ' + cleanClassName : 'shrink-0',
    ...(labelled
      ? { role: role ?? 'img', 'aria-hidden': undefined }
      : { role: undefined, 'aria-hidden': true }),
  } as unknown as React.SVGProps<SVGSVGElement>;
}

// Captured from the rendered mark.com/chat controls, including their menus.
// Keep the native 16-unit geometry; color follows the surrounding control.
export const MarkHomeIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M10.8 15H5.2c-1.12 0-1.68 0-2.108-.218a2 2 0 0 1-.874-.874C2 13.48 2 12.92 2 11.8V6.831c0-.58 0-.87.075-1.137A2 2 0 0 1 2.4 5.04c.166-.222.396-.398.857-.75l3.947-3.02a1.31 1.31 0 0 1 1.594 0l3.947 3.02c.46.352.691.528.857.75.147.196.257.418.324.654.075.267.075.557.075 1.137V11.8c0 1.12 0 1.68-.218 2.108a2 2 0 0 1-.874.874C12.48 15 11.92 15 10.8 15Z" />
  </svg>
);

export const MarkSearchIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <g stroke="currentColor" strokeWidth="2">
      <path d="M6 11A5 5 0 1 0 6 1a5 5 0 0 0 0 10Z" />
      <path strokeLinecap="square" d="m14 14-4-4" />
    </g>
  </svg>
);

export const MarkSparkleIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path d="M8 0C8.9 4.5 11.5 7.1 16 8C11.5 8.9 8.9 11.5 8 16C7.1 11.5 4.5 8.9 0 8C4.5 7.1 7.1 4.5 8 0Z" fill="currentColor" />
  </svg>
);

export const MarkPlusIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M16 8H0m8.005 8.005v-16" />
  </svg>
);

export const MarkCheckIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="m1 7.05 2.709 2.7c.79.787 1.186 1.181 1.642 1.33a2 2 0 0 0 1.233 0c.456-.149.852-.543 1.642-1.33L15 3" />
  </svg>
);

export const MarkShrinkIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M0 6h2.8c1.12 0 1.68 0 2.108-.218a2 2 0 0 0 .874-.874C6 4.48 6 3.92 6 2.8V0m10 10h-2.8c-1.12 0-1.68 0-2.108.218a2 2 0 0 0-.874.874C10 11.52 10 12.08 10 13.2V16" />
  </svg>
);

export const MarkSendIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M16 8a8 8 0 0 1-8-8m0 0a8 8 0 0 1-8 8m8-8v16" />
  </svg>
);

// The Send arrowhead alone, pointing down: the rotated head lifted by 2
// units instead of 4, so it sits 2px below centre (wings y=6, tip y=14).
export const MarkScrollDownIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)} data-scroll-down-icon="true">
    <path stroke="currentColor" strokeWidth="2" d="M0 6a8 8 0 0 1 8 8m0 0a8 8 0 0 1 8-8" />
  </svg>
);

export const MarkCloseIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M13.66 13.658 2.347 2.345m0 11.32L13.66 2.352" />
  </svg>
);

export const MarkCameraIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <g stroke="currentColor" strokeWidth="2">
      <path d="M8 11a3 3 0 1 1 0-6 3 3 0 0 1 0 6Z" />
      <path d="M15 4.2v7.6c0 1.12 0 1.68-.218 2.108a2 2 0 0 1-.874.874C13.48 15 12.92 15 11.8 15H4.2c-1.12 0-1.68 0-2.108-.218a2 2 0 0 1-.874-.874C1 13.48 1 12.92 1 11.8V4.2c0-1.12 0-1.68.218-2.108a2 2 0 0 1 .874-.874C2.52 1 3.08 1 4.2 1h7.6c1.12 0 1.68 0 2.108.218a2 2 0 0 1 .874.874C15 2.52 15 3.08 15 4.2Z" />
    </g>
  </svg>
);

export const MarkExtendIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M8 2H5.2c-1.12 0-1.68 0-2.108.218a2 2 0 0 0-.874.874C2 3.52 2 4.08 2 5.2V8m6 6h2.8c1.12 0 1.68 0 2.108-.218a2 2 0 0 0 .874-.874C14 12.48 14 11.92 14 10.8V8" />
  </svg>
);

export const MarkRefreshIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M8.5 14a6 6 0 1 0-6-6" />
    <path stroke="currentColor" strokeWidth="2" d="M1 2v4.4c0 .56 0 .84.109 1.054a1 1 0 0 0 .437.437C1.76 8 2.04 8 2.6 8H7" />
  </svg>
);

export const MarkEditIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path d="M1.633,12.951 L9.632,4.951 L11.047,6.365 L3.047,14.365 L1.633,12.951 Z" fill="currentColor" />
    <path d="M10.946,3.638 L12.946,1.638 L14.36,3.052 L12.36,5.052 L10.946,3.638 Z" fill="currentColor" />
  </svg>
);

export const MarkForwardChevronIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M6 13a5 5 0 0 1 5-5m0 0a5 5 0 0 1-5-5" />
  </svg>
);

export const MarkUserIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M8 8a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7Zm-7 8a7 7 0 1 1 14 0" />
  </svg>
);

export const MarkClockIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <g stroke="currentColor" strokeWidth="2">
      <path d="M8 4v3.144c0 .313 0 .47.043.611a1 1 0 0 0 .184.345c.095.114.225.201.485.375L11 10" />
      <path d="M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14Z" />
    </g>
  </svg>
);

export const MarkPlugIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M4.95 6.707 2.12 9.536a3 3 0 0 0 4.243 4.242l2.828-2.828m1.759-1.758 2.828-2.828a3 3 0 1 0-4.242-4.243L6.707 4.95M10 6l-4 4" />
  </svg>
);

export const MarkPreferencesIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeLinejoin="round" strokeWidth="2" d="m8 1.7 5.46 3.15v6.3L8 14.3l-5.46-3.15v-6.3z" /><circle cx="8" cy="8" r="1.75" stroke="currentColor" strokeWidth="2" />
  </svg>
);

export const MarkSecurityIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M5.2 1h5.6c1.12 0 1.68 0 2.108.218a2 2 0 0 1 .874.874C14 2.52 14 3.08 14 4.2v4.969c0 .58 0 .87-.075 1.137a2 2 0 0 1-.324.654c-.166.222-.396.398-.857.75l-3.947 3.02a1.31 1.31 0 0 1-1.594 0l-3.947-3.02c-.46-.352-.691-.528-.857-.75a2 2 0 0 1-.324-.654C2 10.039 2 9.749 2 9.169V4.2c0-1.12 0-1.68.218-2.108a2 2 0 0 1 .874-.874C3.52 1 4.08 1 5.2 1Z" />
  </svg>
);

export const MarkFeedbackIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M15 4.2v4.1c0 1.12 0 1.68-.218 2.108a2 2 0 0 1-.874.874c-.428.218-.988.218-2.108.218H6.923c-.546 0-.82 0-1.073.068a2 2 0 0 0-.627.29c-.215.15-.392.36-.744.776l-.657.777c-.87 1.03-1.306 1.545-1.685 1.597a1 1 0 0 1-.88-.322C1 14.401 1 13.726 1 12.38V4.2c0-1.12 0-1.68.218-2.108a2 2 0 0 1 .874-.874C2.52 1 3.08 1 4.2 1h7.6c1.12 0 1.68 0 2.108.218a2 2 0 0 1 .874.874C15 2.52 15 3.08 15 4.2Z" />
  </svg>
);

export const MarkInfoIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M8 11.5v-4m0-3v2M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14Z" />
  </svg>
);

export const MarkSignOutIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M7 15H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5" />
    <path stroke="currentColor" strokeWidth="2" d="m11 4 4 4-4 4M15 8H6" />
  </svg>
);

export const MarkBackIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M10 0a8 8 0 0 1-8 8m0 0a8 8 0 0 1 8 8" />
  </svg>
);

export const MarkThemeIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path fill="currentColor" transform="translate(0 -0.2)" d="M4.65039 8.50376C6.16026 8.42399 7.66986 9.68408 7.83984 11.204C7.92962 11.9838 7.35027 12.7739 6.86035 13.2938L6.84961 13.3036C5.05959 15.1834 1.62998 15.8836 0 14.0038C0.89 13.6838 1.53012 13.1736 1.87012 12.3436L2.79004 10.0731C3.08015 9.36319 3.80056 8.54375 4.65039 8.50376ZM15.293 0.292824C15.6835 -0.097608 16.3165 -0.097608 16.707 0.292824C17.0975 0.683325 17.0975 1.31636 16.707 1.70689L10.207 8.20689C9.81651 8.59741 9.18349 8.59741 8.79297 8.20689C8.40251 7.81636 8.40247 7.18332 8.79297 6.79282L15.293 0.292824Z" />
  </svg>
);

export const MarkGlobeIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <g stroke="currentColor" strokeWidth="2">
      <path d="M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14Zm7-7H1" />
      <path d="M8.071 1c-3.905 3.905-3.905 10.237 0 14.142m0-14.071c3.905 3.905 3.905 10.237 0 14.142" />
    </g>
  </svg>
);

export const MarkDataIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <g stroke="currentColor" strokeWidth="2">
      <path d="M15 7.2v4.6c0 1.12 0 1.68-.218 2.108a2 2 0 0 1-.874.874C13.48 15 12.92 15 11.8 15H4.2c-1.12 0-1.68 0-2.108-.218a2 2 0 0 1-.874-.874C1 13.48 1 12.92 1 11.8V4.2c0-1.12 0-1.68.218-2.108a2 2 0 0 1 .874-.874C2.52 1 3.08 1 4.2 1h1.087c.627 0 .94 0 1.224.086a2 2 0 0 1 .689.369c.229.188.403.449.75.97l.1.15c.347.521.521.782.75.97a2 2 0 0 0 .69.369C9.772 4 10.085 4 10.712 4H11.8c1.12 0 1.68 0 2.108.218a2 2 0 0 1 .874.874C15 5.52 15 6.08 15 7.2Z" />
      <path d="M15 7.2v4.6c0 1.12 0 1.68-.218 2.108a2 2 0 0 1-.874.874C13.48 15 12.92 15 11.8 15H4.2c-1.12 0-1.68 0-2.108-.218a2 2 0 0 1-.874-.874C1 13.48 1 12.92 1 11.8V7.2c0-1.12 0-1.68.218-2.108a2 2 0 0 1 .874-.874C2.52 4 3.08 4 4.2 4h7.6c1.12 0 1.68 0 2.108.218a2 2 0 0 1 .874.874C15 5.52 15 6.08 15 7.2Z" />
    </g>
  </svg>
);

export const MarkMailIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <g stroke="currentColor" strokeWidth="2">
      <path d="m1.5 3 5.086 5.086a2 2 0 0 0 2.828 0L14.5 3" />
      <path d="M15 5.7v4.6c0 1.12 0 1.68-.218 2.108a2 2 0 0 1-.874.874c-.428.218-.988.218-2.108.218H4.2c-1.12 0-1.68 0-2.108-.218a2 2 0 0 1-.874-.874C1 11.98 1 11.42 1 10.3V5.7c0-1.12 0-1.68.218-2.108a2 2 0 0 1 .874-.874C2.52 2.5 3.08 2.5 4.2 2.5h7.6c1.12 0 1.68 0 2.108.218a2 2 0 0 1 .874.874C15 4.02 15 4.58 15 5.7Z" />
    </g>
  </svg>
);

export const MarkLoadingDotsIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <g fill="currentColor" fillOpacity="0.5">
      <circle cx="8" cy="1.5" r="1.5" transform="rotate(90 8 1.5)" />
      <circle cx="8" cy="14.5" r="1.5" transform="rotate(90 8 14.5)" />
      <circle cx="14.5" cy="8" r="1.5" transform="rotate(-180 14.5 8)" />
      <circle cx="1.5" cy="8" r="1.5" transform="rotate(-180 1.5 8)" />
      <circle cx="12.596" cy="3.404" r="1.5" transform="rotate(135 12.596 3.404)" />
      <circle cx="3.404" cy="12.596" r="1.5" transform="rotate(135 3.404 12.596)" />
      <circle cx="12.596" cy="12.596" r="1.5" transform="rotate(-135 12.596 12.596)" />
      <circle cx="3.404" cy="3.404" r="1.5" transform="rotate(-135 3.404 3.404)" />
    </g>
  </svg>
);

export const MarkDownloadIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M14.5 15h-13m1.248-8.747 2.99 2.99c.791.791 1.187 1.187 1.644 1.336a2 2 0 0 0 1.236 0c.457-.149.853-.545 1.645-1.337l2.99-2.99M8 0v10" />
  </svg>
);

export const MarkDeleteIcon: React.FC<MarkIconProps> = (props) => (
  <svg {...markIconSvgProps(props)}>
    <path stroke="currentColor" strokeWidth="2" d="M14 5v6.8c0 1.12 0 1.68-.218 2.108a2 2 0 0 1-.874.874C12.48 15 11.92 15 10.8 15H5.2c-1.12 0-1.68 0-2.108-.218a2 2 0 0 1-.874-.874C2 13.48 2 12.92 2 11.8V5m14-2.75H0M10 1H6m0 11V5m4 7V5" />
  </svg>
);

export const MarkCircleLoader: React.FC<{ size?: number; className?: string; label?: string }> = ({
  size = 16,
  className = '',
  label = 'Working',
}) => {
  const resolved = resolveIconSize(size);
  const name = typeof label === 'string' && label.trim() !== '' ? label : undefined;
  return (
  <svg
    width={resolved}
    height={resolved}
    viewBox="0 0 100 100"
    role={name ? 'img' : undefined}
    aria-label={name}
    aria-hidden={name ? undefined : true}
    focusable="false"
    data-circle-loader=""
    className={`shrink-0 ${sanitizeIconClassName(className)}`.trim()}
  >
    <g className="mark-circle-spin">
      <circle
        cx="50"
        cy="50"
        r="38"
        pathLength={100}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.18}
        strokeWidth={11}
      />
      <circle
        className="mark-circle-arc"
        cx="50"
        cy="50"
        r="38"
        pathLength={100}
        fill="none"
        stroke="currentColor"
        strokeWidth={11}
        strokeLinecap="round"
      />
    </g>
  </svg>
  );
};
