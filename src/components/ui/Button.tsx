import React, { Children, cloneElement, createContext, forwardRef, isValidElement, useContext, useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { EASE_ENTER } from '../../lib/motion';

/**
 * Flat premium buttons, sized/placed like Mark's (measured on mark.com):
 * 48px circles/pills, transparent ghost with a hover wash, white primary,
 * press = scale .97 in 120ms. No glass, no backdrop blur, no shadows.
 */

export type ButtonSize = 'sm' | 'md' | 'lg' | 'xl';
export type ButtonMaterial = 'clear' | 'tinted';

const buttonSizes: Record<ButtonSize, string> = {
  sm: 'h-8 gap-1.5 px-4 text-[13px] [&_svg]:size-3.5',
  md: 'h-10 gap-2 px-5 text-sm [&_svg]:size-4',
  lg: 'h-12 gap-2 px-6 text-[15px] [&_svg]:size-[18px]',
  xl: 'h-16 gap-2.5 px-8 text-lg [&_svg]:size-5',
};

export type ButtonProps = {
  children?: ReactNode;
  /** `clear` = ghost (default). `tinted` = flat fill. */
  material?: ButtonMaterial;
  size?: ButtonSize;
  icon?: ReactNode;
  iconPosition?: 'start' | 'end';
  /** Transparent glyph-only (inside a filled container like the composer). No fill, no ring. */
  bare?: boolean;
  /** Legacy glass knob — accepted and ignored. */
  tint?: number;
  pull?: boolean;
  asChild?: boolean;
  tempo?: string;
  className?: string;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>;

const ButtonGroupContext = createContext<ButtonGroupSize>('md');

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  children,
  material = 'clear',
  bare = false,
  size = 'md',
  icon,
  iconPosition = 'end',
  tint: _tint,
  pull: _pull,
  tempo: _tempo,
  className = '',
  type = 'button',
  asChild = false,
  ...rest
}: ButtonProps, ref) {
  const hasOwnBg = /(^|\s)(bg-|!bg-)/.test(className);
  const look =
    material === 'tinted' && !hasOwnBg
      ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)] hover:opacity-90'
      : bare
        ? 'hover:bg-[var(--hover-wash)]'
        : hasOwnBg
          ? ''
          : 'bg-[var(--fill-tertiary)] text-[var(--text-primary)] ring-1 ring-[var(--stroke-secondary)] hover:bg-[var(--text-10)]';
  const classes = `press-scale inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full font-medium whitespace-nowrap select-none transition-[background-color,color,opacity] duration-150 disabled:pointer-events-none disabled:opacity-40 ${buttonSizes[size]} ${look} ${className}`;

  if (asChild && isValidElement(children)) {
    const child = Children.only(children) as ReactElement<{ className?: string; onClick?: React.MouseEventHandler }>;
    return cloneElement(child, {
      className: `${child.props.className ?? ''} ${classes}`.trim(),
      onClick: (e: React.MouseEvent) => {
        child.props.onClick?.(e);
        rest.onClick?.(e as unknown as React.MouseEvent<HTMLButtonElement>);
      },
    });
  }

  const glyph = icon ? <span className="inline-flex shrink-0 items-center justify-center">{icon}</span> : null;
  return (
    <button ref={ref} type={type} className={classes} {...rest}>
      {iconPosition === 'start' ? glyph : null}
      {children}
      {iconPosition === 'end' ? glyph : null}
    </button>
  );
});

/* ---------------------------------- ButtonGroup ---------------------------------- */

export type ButtonGroupSize = 'sm' | 'md' | 'lg';
export type ButtonGroupProps = {
  children?: ReactNode;
  size?: ButtonGroupSize;
  orientation?: 'horizontal' | 'vertical';
  material?: ButtonMaterial;
  tint?: number;
  className?: string;
  'aria-label'?: string;
} & Omit<React.HTMLAttributes<HTMLDivElement>, 'children' | 'className'>;

const groupItemSizes: Record<ButtonGroupSize, string> = {
  sm: 'h-7 min-w-7 px-2 [&_svg]:size-3.5',
  md: 'h-8 min-w-8 px-2.5 [&_svg]:size-4',
  lg: 'h-10 min-w-10 px-3 [&_svg]:size-[18px]',
};

export function ButtonGroup({
  children,
  size = 'md',
  orientation = 'horizontal',
  material: _material,
  tint: _tint,
  className = '',
  ...rest
}: ButtonGroupProps) {
  const hasOwnBg = /(^|\s)bg-/.test(className);
  return (
    <div
      role="toolbar"
      data-button-group-size={size}
      className={`inline-flex shrink-0 select-none items-center rounded-full p-1 ${
        hasOwnBg ? '' : 'bg-[var(--fill-tertiary)]'
      } ${orientation === 'vertical' ? 'flex-col items-stretch' : ''} ${className}`}
      {...rest}
    >
      <ButtonGroupContext.Provider value={size}>{children}</ButtonGroupContext.Provider>
    </div>
  );
}

export type ButtonGroupItemProps = {
  children?: ReactNode;
  asChild?: boolean;
  /** Icon-only item: the word that slides in beside the icon on hover/focus. */
  reveal?: string;
  className?: string;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>;

export function ButtonGroupItem({ children, reveal, className = '', type = 'button', asChild = false, ...rest }: ButtonGroupItemProps) {
  const groupSize = useContext(ButtonGroupContext);
  const sizeClasses = groupItemSizes[groupSize];
  if (asChild && isValidElement(children)) {
    const child = Children.only(children) as ReactElement<{ className?: string; onClick?: React.MouseEventHandler }>;
    return cloneElement(child, {
      className: `${child.props.className ?? ''} press-scale inline-flex shrink-0 cursor-pointer items-center justify-center gap-1 rounded-full font-medium whitespace-nowrap text-[var(--text-secondary)] transition-[background-color,color] duration-200 hover:bg-[var(--hover-wash)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-40 ${sizeClasses} ${className}`.trim(),
      onClick: (e: React.MouseEvent) => {
        child.props.onClick?.(e);
        rest.onClick?.(e as unknown as React.MouseEvent<HTMLButtonElement>);
      },
    });
  }
  return (
    <button
      type={type}
      className={`group/item press-scale inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-full font-medium whitespace-nowrap text-[var(--text-secondary)] transition-[background-color,color,max-width] duration-200 hover:bg-[var(--hover-wash)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-40 ${sizeClasses} text-[13px] ${className}`}
      {...rest}
    >
      {children}
      {reveal ? (
        <span className="grid max-w-0 grid-cols-[0fr] opacity-0 transition-[max-width,opacity] duration-200 group-hover/item:grid-cols-[1fr] group-hover/item:max-w-[90px] group-hover/item:opacity-100 group-focus-within/item:grid-cols-[1fr] group-focus-within/item:max-w-[90px] group-focus-within/item:opacity-100">
          <span className="overflow-hidden whitespace-nowrap">{reveal}</span>
        </span>
      ) : null}
    </button>
  );
}

export function ButtonGroupSeparator({ className = '' }: { className?: string }) {
  return <span aria-hidden="true" className={`mx-1 h-4 w-px shrink-0 bg-[var(--stroke-primary)] ${className}`} />;
}

export function ButtonGroupText({ children, className = '' }: { children?: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex items-center px-2 text-[13px] font-medium text-[var(--text-secondary)] ${className}`}>
      {children}
    </span>
  );
}

/* ---------------------------------- ActionButton ---------------------------------- */

export type ActionState = 'idle' | 'pending' | 'success';
export type ActionSweep = {
  change?: () => unknown;
  from?: string;
  colors?: readonly string[] | null;
  tune?: Record<string, unknown>;
};

export type ActionButtonProps = {
  children: ReactNode;
  onAction: () => unknown;
  onActionError?: (error: unknown) => void;
  pendingLabel?: ReactNode;
  successLabel?: ReactNode;
  errorLabel?: ReactNode;
  resetAfter?: number;
  resetKey?: unknown;
  icon?: ReactNode;
  sweep?: boolean | ActionSweep;
  material?: ButtonMaterial;
  size?: 'sm' | 'md' | 'lg';
  tint?: number;
  className?: string;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className' | 'onClick'>;

function SpinnerGlyph() {
  return <span className="inline-block size-4 animate-spin rounded-full border-2 border-current border-t-transparent opacity-80" aria-hidden="true" />;
}

function CheckGlyph() {
  return (
    <svg viewBox="0 0 16 16" className="size-4" fill="none" aria-hidden="true">
      <motion.path
        d="M3 8.5 6.2 11.5 13 4.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={{ pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={{ duration: 0.3, ease: EASE_ENTER }}
      />
    </svg>
  );
}

export function ActionButton({
  children,
  onAction,
  onActionError,
  pendingLabel,
  successLabel,
  errorLabel,
  resetAfter = 0,
  resetKey,
  icon,
  sweep,
  material = 'tinted',
  size = 'md',
  className = '',
  disabled,
  ...rest
}: ActionButtonProps) {
  const [state, setState] = useState<'idle' | 'pending' | 'success' | 'error'>('idle');
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setState('idle');
    if (resetTimer.current) clearTimeout(resetTimer.current);
  }, [resetKey]);

  useEffect(() => () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
  }, []);

  const label =
    state === 'pending'
      ? (pendingLabel ?? children)
      : state === 'success'
        ? (successLabel ?? children)
        : state === 'error'
          ? (errorLabel ?? children)
          : children;

  const handleClick = async () => {
    if (state === 'pending') return;
    setState('pending');
    try {
      await onAction();
      setState('success');
      if (sweep && typeof sweep === 'object') {
        try {
          await sweep.change?.();
        } catch {
          // navigation errors surface in their own surface
        }
      }
      if (resetAfter > 0) {
        resetTimer.current = setTimeout(() => setState('idle'), resetAfter);
      }
    } catch (err) {
      onActionError?.(err);
      setState('error');
      resetTimer.current = setTimeout(() => setState('idle'), 2200);
    }
  };

  return (
    <Button
      material={material}
      size={size}
      className={className}
      disabled={disabled || state === 'pending'}
      onClick={() => void handleClick()}
      aria-busy={state === 'pending'}
      {...rest}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={String(label)}
          className="inline-flex items-center gap-2"
          initial={{ opacity: 0, y: 6, filter: 'blur(4px)' }}
          animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
          exit={{ opacity: 0, y: -4, filter: 'blur(2px)' }}
          transition={{ duration: 0.28, ease: EASE_ENTER }}
        >
          <span>{label}</span>
          {state === 'pending' ? <SpinnerGlyph /> : state === 'success' ? <CheckGlyph /> : icon}
        </motion.span>
      </AnimatePresence>
    </Button>
  );
}

/* ---------------------------------- Badge ---------------------------------- */

export type BadgeProps = {
  children: ReactNode;
  dotColor?: string;
  speed?: number;
  tint?: number;
  className?: string;
} & Omit<React.HTMLAttributes<HTMLSpanElement>, 'children' | 'className'>;

export function Badge({ children, dotColor, className = '', ...rest }: BadgeProps) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--fill-tertiary)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] ${className}`}
      {...rest}
    >
      {dotColor ? (
        <span className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: dotColor }} aria-hidden="true" />
      ) : null}
      {children}
    </span>
  );
}