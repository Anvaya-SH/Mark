import React, {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';
import { AnimatePresence, animate, motion, useMotionValue } from 'framer-motion';
import { DUR, EASE_OVERLAY_IN, EASE_OVERLAY_OUT, EASE_SCENE, sceneTransition } from '../../lib/motion';

/**
 * Flat Mark-style fields: 48px pills (lg), hairline stroke, flat fill,
 * no backdrop glass. Press/switch motion rides the shared 200ms scene clock.
 */

/* ---------------------------------- Input ---------------------------------- */

export type InputSize = 'sm' | 'md' | 'lg';

export type InputProps = {
  size?: InputSize;
  start?: ReactNode;
  end?: ReactNode;
  clearable?: boolean;
  clearLabel?: string;
  shake?: boolean;
  material?: 'clear' | 'tinted';
  tint?: number;
  blur?: number;
  optics?: unknown;
  className?: string;
  inputClassName?: string;
  onValueChange?: (value: string) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'size'>;

const inputSizes: Record<InputSize, string> = {
  sm: 'h-8 text-[13px]',
  md: 'h-10 text-sm',
  lg: 'h-12 text-[15px]',
};

export function Input({
  size = 'md',
  start,
  end,
  clearable = true,
  clearLabel = 'Clear',
  material: _material,
  tint: _tint,
  blur: _blur,
  optics: _optics,
  shake: _shake,
  className = '',
  inputClassName = '',
  value,
  defaultValue,
  onChange,
  onValueChange,
  disabled,
  ...rest
}: InputProps) {
  const [uncontrolled, setUncontrolled] = useState<string>(String(defaultValue ?? ''));
  const current: string = value !== undefined ? String(value ?? '') : uncontrolled;
  const hasOwnWidth = /\bw-/.test(className) || /\bflex-1\b/.test(className);
  const [shakeKey, setShakeKey] = useState(0);

  const emit = (next: string) => {
    if (value === undefined) setUncontrolled(next);
    onValueChange?.(next);
  };

  return (
    <motion.div
      key={shakeKey}
      animate={shakeKey ? { x: [0, -6, 5, -3, 2, 0] } : { x: 0 }}
      transition={{ duration: 0.32 }}
      className={`inline-flex items-center gap-2 rounded-full border border-[var(--stroke-primary)] bg-[var(--composer-bg)] px-4 transition-colors duration-200 focus-within:border-[var(--stroke-composer)] ${
        hasOwnWidth ? '' : 'w-72'
      } ${inputSizes[size]} ${disabled ? 'opacity-40' : ''} ${className}`}
    >
      {start ? <span className="inline-flex shrink-0 items-center text-[var(--text-secondary)]">{start}</span> : null}
      <input
        value={value}
        defaultValue={value === undefined ? defaultValue : undefined}
        disabled={disabled}
        onChange={(e) => {
          emit(e.target.value);
          onChange?.(e);
        }}
        onInvalid={() => setShakeKey((k) => k + 1)}
        className={`min-w-0 flex-1 bg-transparent text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)] disabled:cursor-not-allowed ${inputClassName}`}
        {...rest}
      />
      {end ? <span className="inline-flex shrink-0 items-center text-[var(--text-secondary)]">{end}</span> : null}
      {clearable && current.length > 0 && !disabled ? (
        <button
          type="button"
          aria-label={clearLabel}
          onClick={() => emit('')}
          className="press-scale inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          <span className="inline-flex size-5 items-center justify-center rounded-full bg-[var(--fill-tertiary)]">
            <svg viewBox="0 0 10 10" className="size-2.5" fill="none" aria-hidden="true">
              <path d="M2 2l6 6M8 2L2 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </span>
        </button>
      ) : null}
    </motion.div>
  );
}

export type InputErrorProps = { children: ReactNode; className?: string; match?: unknown; hideAfter?: number; onShownChange?: (shown: boolean) => void };

export function InputError({ children, className = '' }: InputErrorProps) {
  return (
    <motion.p
      initial={{ opacity: 0, y: -4, filter: 'blur(2px)' }}
      animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
      exit={{ opacity: 0, filter: 'blur(2px)' }}
      transition={{ duration: DUR.enter, ease: EASE_OVERLAY_IN }}
      className={`mt-2 text-[12.5px] font-medium text-[var(--system-red)] ${className}`}
      role="alert"
    >
      {children}
    </motion.p>
  );
}

/* ---------------------------------- Switch ---------------------------------- */

export type SwitchProps = {
  checked?: boolean;
  onChange?: (checked: boolean) => void;
  label?: string;
  description?: string;
  theme?: string;
  color?: string;
  size?: 'sm' | 'md' | 'lg';
  labelSide?: 'left' | 'right';
  disabled?: boolean;
  name?: string;
  lensScale?: number;
  refraction?: number;
  knobBounce?: number;
  className?: string;
  'aria-label'?: string;
};

const switchSizes = {
  sm: { track: 'h-[22px] w-10', knob: 'size-[18px]', travel: 18 },
  md: { track: 'h-7 w-[52px]', knob: 'size-[22px]', travel: 24 },
  lg: { track: 'h-9 w-16', knob: 'size-7', travel: 30 },
} as const;

export function Switch({
  checked = false,
  onChange,
  label,
  description,
  color,
  size = 'md',
  labelSide = 'right',
  disabled = false,
  name,
  className = '',
  'aria-label': ariaLabel,
}: SwitchProps) {
  const id = useId();
  const dims = switchSizes[size];
  const control = (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={ariaLabel ?? label ?? undefined}
      disabled={disabled}
      onClick={() => onChange?.(!checked)}
      className={`press-scale relative inline-flex shrink-0 cursor-pointer items-center rounded-full p-[3px] transition-colors duration-200 disabled:pointer-events-none disabled:opacity-40 ${dims.track}`}
      style={{ backgroundColor: checked ? (color ?? 'var(--fill-primary)') : 'var(--text-15)' }}
    >
      {name ? <input type="hidden" name={name} value={checked ? 'on' : ''} /> : null}
      <motion.span
        className={`block rounded-full shadow-sm ${dims.knob}`}
        style={{ backgroundColor: checked && !color ? 'var(--fill-primary-on)' : '#ffffff', marginLeft: checked ? dims.travel : 0 }}
        animate={{ marginLeft: checked ? dims.travel : 0 }}
        transition={sceneTransition()}
      />
    </button>
  );
  if (!label && !description) return <span className={`inline-flex ${className}`}>{control}</span>;
  return (
    <label htmlFor={id} className={`inline-flex cursor-pointer items-center gap-3 ${className}`}>
      {labelSide === 'left' ? control : null}
      <span className="min-w-0">
        {label ? <span className="block text-sm font-medium text-[var(--text-primary)]">{label}</span> : null}
        {description ? <span className="block text-xs text-[var(--text-secondary)]">{description}</span> : null}
      </span>
      {labelSide === 'right' ? control : null}
    </label>
  );
}

/* ---------------------------------- Checkbox ---------------------------------- */

export type CheckboxProps = {
  checked?: boolean;
  onChange?: (checked: boolean) => void;
  label?: string;
  description?: string;
  theme?: string;
  color?: string;
  shape?: 'rounded' | 'circle';
  size?: 'sm' | 'md' | 'lg';
  disabled?: boolean;
  name?: string;
  swell?: number;
  className?: string;
  'aria-label'?: string;
};

const checkboxSizes = { sm: 18, md: 22, lg: 28 } as const;

export function Checkbox({
  checked = false,
  onChange,
  label,
  description,
  color,
  shape = 'rounded',
  size = 'md',
  disabled = false,
  className = '',
  'aria-label': ariaLabel,
}: CheckboxProps) {
  const id = useId();
  const box = checkboxSizes[size];
  const control = (
    <button
      type="button"
      role="checkbox"
      id={id}
      aria-checked={checked}
      aria-label={ariaLabel ?? label ?? undefined}
      disabled={disabled}
      onClick={() => onChange?.(!checked)}
      className={`press-scale inline-flex shrink-0 cursor-pointer items-center justify-center border transition-colors duration-200 disabled:pointer-events-none disabled:opacity-40 ${
        shape === 'circle' ? 'rounded-full' : 'rounded-[6px]'
      }`}
      style={{
        width: box,
        height: box,
        backgroundColor: checked ? (color ?? 'var(--fill-primary)') : 'transparent',
        borderColor: checked ? (color ?? 'transparent') : 'var(--stroke-primary)',
        color: checked ? (color ? '#ffffff' : 'var(--fill-primary-on)') : 'transparent',
      }}
    >
      <svg viewBox="0 0 16 16" style={{ width: box * 0.62, height: box * 0.62 }} fill="none" aria-hidden="true">
        <motion.path
          d="M3 8.5 6.2 11.5 13 4.5"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          initial={false}
          animate={{ pathLength: checked ? 1 : 0, opacity: checked ? 1 : 0 }}
          transition={{ duration: 0.22, ease: EASE_OVERLAY_IN }}
        />
      </svg>
    </button>
  );
  if (!label && !description) return <span className={`inline-flex ${className}`}>{control}</span>;
  return (
    <label htmlFor={id} className={`inline-flex cursor-pointer items-start gap-3 ${className}`}>
      {control}
      <span className="min-w-0 pt-px">
        {label ? <span className="block text-sm font-medium text-[var(--text-primary)]">{label}</span> : null}
        {description ? <span className="block text-xs text-[var(--text-secondary)]">{description}</span> : null}
      </span>
    </label>
  );
}

/* ---------------------------------- RangeSlider ---------------------------------- */

export type RangeSliderProps = {
  value?: number;
  onChange?: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
  name?: string;
  theme?: string;
  color?: string;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  startIcon?: string;
  endIcon?: string;
  showValue?: boolean;
  restFrost?: number;
  lensScale?: number;
  refraction?: number;
  dispersion?: number;
  rimIntensity?: number;
  magnification?: number;
  motionStretch?: number;
  motionSmoothing?: number;
  pressSpeed?: number;
  pressBounce?: number;
  disabled?: boolean;
  className?: string;
};

export function RangeSlider({
  value = 50,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  label,
  name,
  color,
  showValue = true,
  disabled = false,
  className = '',
}: RangeSliderProps) {
  const pct = max === min ? 0 : Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100));
  const fill = color ?? 'var(--fill-primary)';
  return (
    <div className={`flex items-center gap-3 ${className}`}>
      {label ? <span className="shrink-0 text-sm font-medium text-[var(--text-primary)]">{label}</span> : null}
      <input
        type="range"
        name={name}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange?.(Number(e.target.value))}
        className="mark-range min-w-0 flex-1"
        style={
          {
            '--range-fill': fill,
            '--range-pct': `${pct}%`,
          } as React.CSSProperties
        }
      />
      {showValue ? (
        <span className="w-12 shrink-0 text-right text-sm tabular-nums text-[var(--text-secondary)]">
          {Number.isInteger(value) ? value : value.toFixed(2).replace(/0$/, '')}
        </span>
      ) : null}
    </div>
  );
}

/* ---------------------------------- Select ---------------------------------- */

export type SelectOption = { value: string; label: ReactNode; disabled?: boolean };

export type SelectProps = {
  label?: ReactNode;
  options: SelectOption[];
  value?: string | null;
  defaultValue?: string | null;
  onValueChange?: (value: string | null) => void;
  placeholder?: string;
  disabled?: boolean;
  name?: string;
  tempo?: string;
  className?: string;
};

export function Select({
  label,
  options,
  value,
  defaultValue,
  onValueChange,
  placeholder = 'Select…',
  disabled = false,
  name,
  className = '',
}: SelectProps) {
  const [internal, setInternal] = useState<string | null>(defaultValue ?? null);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = value !== undefined ? value : internal;
  const selected = options.find((o) => o.value === current) ?? null;

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const choose = (v: string) => {
    if (value === undefined) setInternal(v);
    onValueChange?.(v);
    setOpen(false);
  };

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      {label ? <span className="mb-1.5 block text-xs font-medium tracking-wide text-[var(--text-secondary)]">{label}</span> : null}
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="press-scale inline-flex h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--fill-tertiary)] px-3.5 text-left text-sm text-[var(--text-primary)] transition-colors duration-150 hover:bg-[var(--text-10)] disabled:pointer-events-none disabled:opacity-40"
      >
        <span className={`min-w-0 truncate ${selected ? '' : 'text-[var(--text-secondary)]'}`}>{selected ? selected.label : placeholder}</span>
        <svg viewBox="0 0 16 16" className={`size-4 shrink-0 text-[var(--text-secondary)] transition-transform duration-200 ${open ? 'rotate-180' : ''}`} fill="none" aria-hidden="true">
          <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {name ? <input type="hidden" name={name} value={current ?? ''} /> : null}
      <AnimatePresence>
        {open ? (
          <motion.ul
            role="listbox"
            initial={{ opacity: 0, y: -4, scale: 0.98, filter: 'blur(2px)' }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -2, transition: { duration: DUR.overlayOut, ease: EASE_OVERLAY_OUT } }}
            transition={{ duration: 0.22, ease: EASE_OVERLAY_IN }}
            style={{ transformOrigin: 'top center' }}
            className="surface-overlay absolute inset-x-0 top-full z-40 mt-1.5 max-h-56 overflow-y-auto rounded-[16px] border border-[var(--stroke-primary)] bg-[var(--regular-opaque-bg)] p-1.5"
          >
            {options.map((opt) => (
              <li key={opt.value}>
                <button
                  type="button"
                  role="option"
                  aria-selected={opt.value === current}
                  disabled={opt.disabled}
                  onClick={() => choose(opt.value)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] px-3 py-2 text-left text-sm text-[var(--text-primary)] transition-colors duration-150 hover:bg-[var(--hover-wash)] disabled:opacity-40"
                >
                  <span className="min-w-0 truncate">{opt.label}</span>
                  {opt.value === current ? (
                    <svg viewBox="0 0 16 16" className="size-4 shrink-0 text-[var(--text-primary)]" fill="none" aria-hidden="true">
                      <path d="M3 8.5 6.2 11.5 13 4.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : null}
                </button>
              </li>
            ))}
          </motion.ul>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

/* ---------------------------------- Tabs ---------------------------------- */

export type TabOption<T extends string> = { value: T; label: ReactNode; icon?: ReactNode; disabled?: boolean; 'aria-label'?: string };

export type TabsProps<T extends string> = {
  options: readonly TabOption<T>[];
  value: T | null;
  onValueChange: (value: T) => void;
  'aria-label': string;
  orientation?: 'horizontal' | 'vertical';
  name?: string;
  size?: 'sm' | 'md' | 'lg';
  highlightClassName?: string;
  className?: string;
};

const tabSizes = {
  sm: { outer: 'p-0.5 gap-0.5', item: 'h-7 px-3 text-xs' },
  md: { outer: 'p-1 gap-1', item: 'h-8 px-3.5 text-[13px]' },
  lg: { outer: 'p-1 gap-1', item: 'h-11 px-5 text-[15px]' },
} as const;

export function Tabs<T extends string>({
  options,
  value,
  onValueChange,
  orientation = 'horizontal',
  size = 'md',
  highlightClassName,
  className = '',
  'aria-label': ariaLabel,
}: TabsProps<T>) {
  const vertical = orientation === 'vertical';
  const dims = tabSizes[size];
  const btnRefs = useRef(new Map<string, HTMLButtonElement>());
  const [pill, setPill] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');

  useLayoutEffect(() => {
    const el = value ? btnRefs.current.get(value) : undefined;
    if (!el) {
      setPill(null);
      return;
    }
    // Responsive padding and late font loads can change the active tab's
    // width or move it when a preceding label changes size.
    const measure = () => {
      const { offsetLeft: x, offsetTop: y, offsetWidth: w, offsetHeight: h } = el;
      setPill((prev) => prev && prev.x === x && prev.y === y && prev.w === w && prev.h === h
        ? prev : { x, y, w, h });
    };
    measure();
    const observer = new ResizeObserver(measure);
    btnRefs.current.forEach((button) => observer.observe(button, { box: 'border-box' }));
    return () => observer.disconnect();
  }, [value, orientation, size]);

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-tabs-instance={uid}
      className={`relative inline-flex ${vertical ? 'flex-col items-stretch' : 'items-center'} rounded-full border border-[var(--stroke-secondary)] bg-[var(--thin-bg)] lite-blur ${dims.outer} ${className}`}
    >
      {pill ? (
        <motion.span
          aria-hidden="true"
          className={`absolute rounded-full ${highlightClassName ?? 'bg-[var(--fill-primary)]'}`}
          initial={false}
          animate={{ x: pill.x, y: pill.y, width: pill.w, height: pill.h }}
          transition={sceneTransition()}
          style={{ top: 0, left: 0 }}
        />
      ) : null}
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              if (el) btnRefs.current.set(opt.value, el);
              else btnRefs.current.delete(opt.value);
            }}
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={opt['aria-label']}
            disabled={opt.disabled}
            onClick={() => onValueChange(opt.value)}
            className={`press-scale relative z-10 inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-full font-medium whitespace-nowrap transition-colors duration-200 disabled:pointer-events-none disabled:opacity-40 ${dims.item} ${
              active ? 'text-[var(--fill-primary-on)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            {opt.icon ? <span className="inline-flex shrink-0 items-center [&_svg]:size-4">{opt.icon}</span> : null}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/* ---------------------------------- SlideToConfirm ---------------------------------- */

export type SlideState = 'idle' | 'pending' | 'success';
export type SlideSize = 'sm' | 'md' | 'lg' | 'xl';

export type SlideToConfirmProps = {
  children: string;
  onConfirm: () => unknown;
  onConfirmError?: (error: unknown) => void;
  pendingLabel?: string;
  successLabel?: string;
  errorLabel?: string;
  threshold?: number;
  resetAfter?: number;
  icon?: ReactNode;
  size?: SlideSize;
  fillClassName?: string;
  shimmer?: boolean;
  className?: string;
};

const slideHeights: Record<SlideSize, string> = { sm: 'h-11', md: 'h-12', lg: 'h-14', xl: 'h-16' };

export function SlideToConfirm({
  children,
  onConfirm,
  onConfirmError,
  pendingLabel,
  successLabel,
  errorLabel,
  threshold = 0.82,
  resetAfter = 0,
  icon,
  size = 'md',
  fillClassName = 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]',
  className = '',
}: SlideToConfirmProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [progress, setProgress] = useState(0);
  const [state, setState] = useState<'idle' | 'pending' | 'success' | 'error'>('idle');
  const dragging = useRef(false);
  const confirmed = useRef(false);

  const label =
    state === 'pending'
      ? (pendingLabel ?? children)
      : state === 'success'
        ? (successLabel ?? children)
        : state === 'error'
          ? (errorLabel ?? children)
          : children;

  const springHome = () => {
    const from = progress;
    if (from <= 0) return;
    const controls = animate(from, 0, {
      duration: 0.45,
      ease: [0.22, 1, 0.36, 1],
      onUpdate: (v) => setProgress(v),
    });
    return controls;
  };

  const confirm = async () => {
    if (confirmed.current) return;
    confirmed.current = true;
    setState('pending');
    setProgress(1);
    try {
      await onConfirm();
      setState('success');
      if (resetAfter > 0) {
        setTimeout(() => {
          setState('idle');
          confirmed.current = false;
          void springHome();
        }, resetAfter);
      }
    } catch (err) {
      onConfirmError?.(err);
      setState('error');
      setTimeout(() => {
        setState('idle');
        confirmed.current = false;
        void springHome();
      }, 1600);
    }
  };

  const updateFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const max = rect.width - 40;
    const p = Math.min(1, Math.max(0, (clientX - rect.left - 20) / max));
    setProgress(p);
    return p;
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label={children}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress * 100)}
      aria-valuetext={label}
      onKeyDown={(e) => {
        if (state !== 'idle') return;
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          const next = Math.min(1, progress + 0.1);
          setProgress(next);
          if (next >= threshold) void confirm();
        } else if (e.key === 'ArrowLeft' || e.key === 'Home') {
          e.preventDefault();
          void springHome();
        } else if (e.key === 'End' || e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void confirm();
        }
      }}
      className={`relative w-full touch-none overflow-hidden rounded-full border border-[var(--stroke-primary)] bg-[var(--fill-tertiary)] ${slideHeights[size]} ${className}`}
    >
      <div className={`absolute inset-y-0 left-0 ${fillClassName}`} style={{ width: `${progress * 100}%` }} aria-hidden="true" />
      <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-12">
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={label}
            initial={{ opacity: 0, y: 5, filter: 'blur(3px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -4, filter: 'blur(2px)' }}
            transition={{ duration: 0.24, ease: [0.4, 0, 0.2, 1] }}
            className="truncate text-sm font-medium text-[var(--text-primary)]"
          >
            {label}
          </motion.span>
        </AnimatePresence>
      </div>
      <motion.button
        type="button"
        tabIndex={-1}
        aria-label={children}
        disabled={state === 'pending' || state === 'success'}
        onPointerDown={(e) => {
          if (state !== 'idle') return;
          dragging.current = true;
          (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!dragging.current || state !== 'idle') return;
          const p = updateFromClientX(e.clientX);
          if (p >= threshold) {
            dragging.current = false;
            void confirm();
          }
        }}
        onPointerUp={() => {
          if (!dragging.current) return;
          dragging.current = false;
          if (progress >= threshold) void confirm();
          else void springHome();
        }}
        onPointerCancel={() => {
          dragging.current = false;
          if (state === 'idle') void springHome();
        }}
        className="press-scale absolute top-1/2 z-20 flex size-9 -translate-y-1/2 cursor-grab touch-none items-center justify-center rounded-full bg-white text-neutral-900 shadow-md active:cursor-grabbing"
        style={{ left: `calc(${(1 - progress) * 4}px + ${progress} * (100% - 44px))` }}
        transition={dragging.current ? { duration: 0 } : sceneTransition({ duration: 0.35 })}
      >
        {state === 'pending' ? (
          <span className="inline-block size-4 animate-spin rounded-full border-2 border-neutral-400 border-t-transparent" aria-hidden="true" />
        ) : state === 'success' ? (
          <svg viewBox="0 0 16 16" className="size-4" fill="none" aria-hidden="true">
            <path d="M3 8.5 6.2 11.5 13 4.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          (icon ?? (
            <svg viewBox="0 0 16 16" className="size-4" fill="none" aria-hidden="true">
              <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          ))
        )}
      </motion.button>
    </div>
  );
}

/* ---------------------------------- DateReel ---------------------------------- */

export type DateReelMode = 'datetime' | 'date' | 'time';

export type DateReelProps = {
  mode?: DateReelMode;
  value?: string | null;
  defaultValue?: string | null;
  onValueChange?: (value: string | null) => void;
  min?: string;
  max?: string;
  hourCycle?: 12 | 24;
  locale?: string;
  unavailable?: unknown;
  minuteStep?: 1 | 5 | 10 | 15 | 30;
  intro?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  name?: string;
  form?: string;
  controller?: { setValue: (value: string | null) => boolean; getValue: () => string | null };
  'aria-label'?: string;
  'aria-labelledby'?: string;
  className?: string;
};

const pad2 = (n: number) => String(n).padStart(2, '0');

function ReelSelect({
  label,
  value,
  onChange,
  options,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<{ value: string; label: string }>;
  disabled?: boolean;
}) {
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="px-1 text-[11px] font-medium tracking-wide text-[var(--text-tertiary)]">{label}</span>
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="h-11 w-full cursor-pointer truncate rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--fill-tertiary)] px-3 text-sm font-medium text-[var(--text-primary)] outline-none transition-colors hover:bg-[var(--text-10)] disabled:opacity-40"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function DateReel({
  mode = 'datetime',
  value,
  defaultValue,
  onValueChange,
  minuteStep = 1,
  hourCycle = 24,
  disabled = false,
  className = '',
  'aria-label': ariaLabel,
}: DateReelProps) {
  const now = useMemo(() => new Date(), []);
  const [internal, setInternal] = useState<string | null>(defaultValue ?? null);
  const current = value !== undefined ? value : internal;

  const parsed = useMemo(() => {
    const raw = current ?? '';
    const datePart = raw.slice(0, 10);
    const timePart = mode === 'time' && raw.length === 5 ? raw : raw.slice(11, 16);
    const d = /^\d{4}-\d{2}-\d{2}$/.test(datePart) ? datePart.split('-').map(Number) : [now.getFullYear(), now.getMonth() + 1, now.getDate()];
    const t = /^\d{2}:\d{2}$/.test(timePart) ? timePart.split(':').map(Number) : [now.getHours(), now.getMinutes()];
    return { y: d[0], mo: d[1], da: d[2], h: t[0] % 24, mi: Math.floor((t[1] % 60) / minuteStep) * minuteStep };
  }, [current, minuteStep, mode, now]);

  const emit = (next: { y: number; mo: number; da: number; h: number; mi: number }) => {
    const daysInMonth = new Date(next.y, next.mo, 0).getDate();
    const da = Math.min(next.da, daysInMonth);
    const date = `${next.y}-${pad2(next.mo)}-${pad2(da)}`;
    const time = `${pad2(next.h)}:${pad2(next.mi)}`;
    const out = mode === 'date' ? date : mode === 'time' ? time : `${date}T${time}`;
    if (value === undefined) setInternal(out);
    onValueChange?.(out);
  };

  const years = Array.from({ length: 21 }, (_, i) => now.getFullYear() - 10 + i);
  const months = Array.from({ length: 12 }, (_, i) => i + 1);
  const daysInMonth = new Date(parsed.y, parsed.mo, 0).getDate();
  const days = Array.from({ length: daysInMonth }, (_, i) => i + 1);
  const hours24 = Array.from({ length: 24 }, (_, i) => i);
  const minutes = Array.from({ length: Math.floor(60 / minuteStep) }, (_, i) => i * minuteStep);
  const is12 = hourCycle === 12;
  const hour12 = parsed.h % 12 === 0 ? 12 : parsed.h % 12;
  const meridiem = parsed.h >= 12 ? 'PM' : 'AM';

  return (
    <div role="group" aria-label={ariaLabel} className={`flex flex-wrap items-end gap-2 ${className}`}>
      {mode !== 'time' ? (
        <>
          <ReelSelect label="Year" value={String(parsed.y)} disabled={disabled} onChange={(v) => emit({ ...parsed, y: Number(v) })} options={years.map((y) => ({ value: String(y), label: String(y) }))} />
          <ReelSelect label="Month" value={String(parsed.mo)} disabled={disabled} onChange={(v) => emit({ ...parsed, mo: Number(v) })} options={months.map((m) => ({ value: String(m), label: new Date(2000, m - 1, 1).toLocaleDateString('en-US', { month: 'short' }) }))} />
          <ReelSelect label="Day" value={String(parsed.da)} disabled={disabled} onChange={(v) => emit({ ...parsed, da: Number(v) })} options={days.map((d) => ({ value: String(d), label: String(d) }))} />
        </>
      ) : null}
      <ReelSelect
        label="Hour"
        value={String(is12 ? hour12 : parsed.h)}
        disabled={disabled}
        onChange={(v) => {
          const h = Number(v);
          emit({ ...parsed, h: is12 ? (meridiem === 'PM' ? (h % 12) + 12 : h % 12) : h });
        }}
        options={(is12 ? Array.from({ length: 12 }, (_, i) => i + 1) : hours24).map((h) => ({ value: String(h), label: pad2(h) }))}
      />
      <ReelSelect label="Minute" value={String(parsed.mi)} disabled={disabled} onChange={(v) => emit({ ...parsed, mi: Number(v) })} options={minutes.map((m) => ({ value: String(m), label: pad2(m) }))} />
      {is12 ? (
        <ReelSelect label="Period" value={meridiem} disabled={disabled} onChange={(v) => emit({ ...parsed, h: v === 'PM' ? (parsed.h % 12) + 12 : parsed.h % 12 })} options={[{ value: 'AM', label: 'AM' }, { value: 'PM', label: 'PM' }]} />
      ) : null}
    </div>
  );
}

/* ---------------------------------- Accordion ---------------------------------- */

type AccordionCtx = {
  openValues: string[];
  toggle: (value: string) => void;
  multiple: boolean;
};
const AccordionContext = createContext<AccordionCtx>({ openValues: [], toggle: () => {}, multiple: false });
const AccordionItemContext = createContext<string>('');

export type AccordionProps = {
  children?: ReactNode;
  className?: string;
  variant?: 'pills' | 'tiles';
  bounce?: boolean;
  tempo?: string;
  tint?: number;
  blur?: number;
  optics?: unknown;
  multiple?: boolean;
  defaultValue?: string[];
  value?: string[];
  onValueChange?: (value: string[]) => void;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className' | 'defaultValue' | 'onChange'>;

export function Accordion({ children, className = '', multiple = false, defaultValue, value, onValueChange, variant: _variant, bounce: _bounce, tempo: _tempo, tint: _tint, blur: _blur, optics: _optics, ...rest }: AccordionProps) {
  const [internal, setInternal] = useState<string[]>(defaultValue ?? []);
  const openValues = value !== undefined ? value : internal;
  const ctx = useMemo<AccordionCtx>(
    () => ({
      openValues,
      multiple,
      toggle: (v) => {
        const next = openValues.includes(v)
          ? openValues.filter((x) => x !== v)
          : multiple
            ? [...openValues, v]
            : [v];
        if (value === undefined) setInternal(next);
        onValueChange?.(next);
      },
    }),
    [openValues, multiple, value, onValueChange]
  );
  return (
    <AccordionContext.Provider value={ctx}>
      <div className={`flex flex-col gap-3 ${className}`} {...rest}>
        {children}
      </div>
    </AccordionContext.Provider>
  );
}

export type AccordionItemProps = { children?: ReactNode; className?: string; value: string } & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'>;

export function AccordionItem({ children, className = '', value, ...rest }: AccordionItemProps) {
  return (
    <AccordionItemContext.Provider value={value}>
      <div className={`overflow-hidden rounded-[20px] border border-[var(--stroke-secondary)] bg-[var(--regular-bg)] px-5 ${className}`} {...rest}>
        {children}
      </div>
    </AccordionItemContext.Provider>
  );
}

export type AccordionTriggerProps = { children?: ReactNode; className?: string } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>;

export function AccordionTrigger({ children, className = '', onClick, ...rest }: AccordionTriggerProps) {
  const ctx = useContext(AccordionContext);
  const itemValue = useContext(AccordionItemContext);
  const open = ctx.openValues.includes(itemValue);
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={(e) => {
        onClick?.(e);
        ctx.toggle(itemValue);
      }}
      className={`flex w-full cursor-pointer items-center gap-3 py-4 text-left text-[15px] font-medium text-[var(--text-primary)] ${className}`}
      {...rest}
    >
      <span className="min-w-0 flex-1">{children}</span>
      <svg viewBox="0 0 16 16" className={`size-4 shrink-0 text-[var(--text-secondary)] transition-transform duration-200 ${open ? 'rotate-180' : ''}`} fill="none" aria-hidden="true">
        <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

export type AccordionContentProps = { children?: ReactNode; className?: string } & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'>;

export function AccordionContent({ children, className = '', ...rest }: AccordionContentProps) {
  const ctx = useContext(AccordionContext);
  const itemValue = useContext(AccordionItemContext);
  const open = ctx.openValues.includes(itemValue);
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <motion.div
          key="content"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.32, ease: EASE_SCENE }}
          className="overflow-hidden"
        >
          <div className={`pb-5 ${className}`} {...rest}>
            {children}
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

export function AccordionPrevious() {
  return null;
}
export function AccordionNext() {
  return null;
}
export function AccordionClose() {
  return null;
}
export function AccordionList({ children, className = '', ...rest }: { children?: ReactNode; className?: string } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={className} {...rest}>
      {children}
    </div>
  );
}
export function AccordionControl({ children, className = '', ...rest }: { children?: ReactNode; className?: string } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>) {
  return (
    <button type="button" className={`press-scale cursor-pointer ${className}`} {...rest}>
      {children}
    </button>
  );
}