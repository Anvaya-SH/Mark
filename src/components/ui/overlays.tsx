import React, {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { DUR, EASE_ENTER, EASE_OVERLAY_IN, EASE_OVERLAY_OUT, overlayOutTransition, overlayPanelVariants } from '../../lib/motion';
import { Button } from './Button';

/**
 * Flat overlays in Mark's language: the scene blurs behind, one flat panel
 * settles in (320ms overshoot), exits flat in 200ms. No glass refraction.
 */

/* ---------------------------------- Card ---------------------------------- */

export type CardProps = {
  children?: ReactNode;
  material?: 'clear' | 'tinted';
  tint?: number;
  blur?: number;
  live?: boolean;
  optics?: unknown;
  className?: string;
  style?: React.CSSProperties;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className' | 'onDrag' | 'onDragStart' | 'onDragEnd' | 'onAnimationStart'>;

export function Card({ children, className = '', style, ...rest }: CardProps) {
  const corners = /(^|\s)!?rounded-/.test(className) ? '' : 'rounded-[24px]';
  return (
    <div className={`${corners} bg-[var(--cell-bg)] ${className}`} style={style} {...rest}>
      {children}
    </div>
  );
}

/* ---------------------------------- Dialog ---------------------------------- */

type DialogCtx = { open: boolean; setOpen: (open: boolean) => void };
const DialogContext = createContext<DialogCtx>({ open: false, setOpen: () => {} });
function useDialogCtx() {
  return useContext(DialogContext);
}

export type DialogProps = {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  alert?: boolean;
  children?: ReactNode;
  modal?: boolean;
};

export function Dialog({ open, defaultOpen = false, onOpenChange, children }: DialogProps) {
  const [internal, setInternal] = useState(defaultOpen);
  const isOpen = open !== undefined ? open : internal;
  const setOpen = useCallback(
    (next: boolean) => {
      if (open === undefined) setInternal(next);
      onOpenChange?.(next);
    },
    [open, onOpenChange]
  );
  const ctx = useMemo(() => ({ open: isOpen, setOpen }), [isOpen, setOpen]);
  return <DialogContext.Provider value={ctx}>{children}</DialogContext.Provider>;
}

export type DialogTriggerProps = {
  children?: ReactNode;
  asChild?: boolean;
  className?: string;
  material?: 'clear' | 'tinted';
  size?: 'sm' | 'md' | 'lg' | 'xl';
  icon?: ReactNode;
  iconPosition?: 'start' | 'end';
  tint?: number;
  pull?: boolean;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>;

export function DialogTrigger({ children, asChild = false, className = '', onClick, ...rest }: DialogTriggerProps) {
  const { open, setOpen } = useDialogCtx();
  const toggle = (e: React.MouseEvent) => {
    onClick?.(e as unknown as React.MouseEvent<HTMLButtonElement>);
    setOpen(!open);
  };
  if (asChild && isValidElement(children)) {
    const child = Children.only(children) as ReactElement<{ onClick?: React.MouseEventHandler; 'aria-haspopup'?: string; 'aria-expanded'?: boolean }>;
    return cloneElement(child, {
      onClick: (e: React.MouseEvent) => {
        child.props.onClick?.(e);
        toggle(e);
      },
      'aria-haspopup': 'dialog',
      'aria-expanded': open,
    });
  }
  return (
    <Button aria-haspopup="dialog" aria-expanded={open} onClick={toggle} className={className} {...rest}>
      {children}
    </Button>
  );
}

export type DialogContentProps = {
  children?: ReactNode;
  className?: string;
  dim?: number;
  tint?: number;
  blur?: number;
  optics?: unknown;
  style?: React.CSSProperties;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className' | 'onDrag' | 'onDragStart' | 'onDragEnd' | 'onAnimationStart'>;

export function DialogContent({ children, className = '', dim = 0.45, tint: _tint, blur: _blur, optics: _optics, style, ...rest }: DialogContentProps) {
  const { open, setOpen } = useDialogCtx();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  return (
    <AnimatePresence>
      {open ? (
        <div className="fixed inset-0 z-[90] flex items-center justify-center p-4" role="presentation">
          <motion.div
            aria-hidden="true"
            className="absolute inset-0"
            style={{ backgroundColor: `rgba(0,0,0,${dim})`, backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)' }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: overlayOutTransition }}
            transition={{ duration: DUR.overlayIn, ease: EASE_ENTER }}
            onClick={() => setOpen(false)}
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            variants={overlayPanelVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            style={style}
            className={`surface-overlay relative max-h-[90dvh] w-full max-w-[92vw] overflow-y-auto rounded-[24px] border border-[var(--stroke-primary)] bg-[var(--regular-opaque-bg)] p-6 text-[var(--text-primary)] ${className}`}
            {...rest}
          >
            {children}
          </motion.div>
        </div>
      ) : null}
    </AnimatePresence>
  );
}

export function DialogTitle({ children, className = '', ...rest }: { children?: ReactNode; className?: string } & HTMLAttributes<HTMLHeadingElement>) {
  return (
    <h2 className={`text-lg font-medium tracking-[-0.01em] text-[var(--text-primary)] ${className}`} {...rest}>
      {children}
    </h2>
  );
}

export function DialogDescription({ children, className = '', ...rest }: { children?: ReactNode; className?: string } & HTMLAttributes<HTMLParagraphElement>) {
  return (
    <p className={`mt-1 text-sm text-[var(--text-secondary)] ${className}`} {...rest}>
      {children}
    </p>
  );
}

export function DialogFooter({ children, className = '', ...rest }: { children?: ReactNode; className?: string } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={`mt-6 flex items-center justify-end gap-2 ${className}`} {...rest}>
      {children}
    </div>
  );
}

export function DialogIcon({ children, className = '' }: { children?: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex size-10 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-primary)] ${className}`} aria-hidden="true">
      {children}
    </span>
  );
}

export type DialogCloseProps = {
  variant?: 'quiet' | 'solid' | 'destructive';
  className?: string;
  children?: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>;

export function DialogClose({ variant = 'quiet', className = '', children, onClick, ...rest }: DialogCloseProps) {
  const { setOpen } = useDialogCtx();
  const look =
    variant === 'solid'
      ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)] hover:opacity-90'
      : variant === 'destructive'
        ? 'text-[var(--system-red)] hover:bg-[var(--hover-wash)]'
        : 'text-[var(--text-primary)] hover:bg-[var(--hover-wash)]';
  return (
    <button
      type="button"
      onClick={(e) => {
        onClick?.(e);
        setOpen(false);
      }}
      className={`press-scale inline-flex h-10 cursor-pointer items-center justify-center rounded-full px-5 text-sm font-medium whitespace-nowrap transition-[background-color,opacity] duration-150 ${look} ${className}`}
      {...rest}
    >
      {children ?? 'Close'}
    </button>
  );
}

/* ---------------------------------- Popover core (menu + popover) ---------------------------------- */

type PopoverCtx = { open: boolean; setOpen: (open: boolean) => void };
const PopoverContext = createContext<PopoverCtx>({ open: false, setOpen: () => {} });
function usePopoverCtx() {
  return useContext(PopoverContext);
}

type AnchorProps = {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
};

function PopoverRoot({ open, defaultOpen = false, onOpenChange, children }: AnchorProps & Record<string, unknown>) {
  const [internal, setInternal] = useState(defaultOpen);
  const isOpen = open !== undefined ? open : internal;
  const setOpen = useCallback(
    (next: boolean) => {
      if (open === undefined) setInternal(next);
      onOpenChange?.(next);
    },
    [open, onOpenChange]
  );
  const ctx = useMemo(() => ({ open: isOpen, setOpen }), [isOpen, setOpen]);
  return (
    <PopoverContext.Provider value={ctx}>
      <div className="relative inline-flex">{children}</div>
    </PopoverContext.Provider>
  );
}

export type PopoverTriggerProps = {
  children?: ReactNode;
  asChild?: boolean;
  className?: string;
  size?: 'sm' | 'md' | 'lg' | 'xl';
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className' | 'size'>;

export function PopoverTrigger({ children, asChild = false, className = '', size = 'md', onClick, ...rest }: PopoverTriggerProps) {
  const { open, setOpen } = usePopoverCtx();
  const toggle = (e: React.MouseEvent) => {
    onClick?.(e as unknown as React.MouseEvent<HTMLButtonElement>);
    setOpen(!open);
  };
  if (asChild && isValidElement(children)) {
    const child = Children.only(children) as ReactElement<{ onClick?: React.MouseEventHandler; 'aria-haspopup'?: string; 'aria-expanded'?: boolean }>;
    return cloneElement(child, {
      onClick: (e: React.MouseEvent) => {
        child.props.onClick?.(e);
        toggle(e);
      },
      'aria-haspopup': 'menu',
      'aria-expanded': open,
    });
  }
  return (
    <Button size={size} aria-haspopup="menu" aria-expanded={open} onClick={toggle} className={className} {...rest}>
      {children}
    </Button>
  );
}

export type PopoverContentProps = {
  children?: ReactNode;
  className?: string;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'bottom';
  over?: 'center' | 'edge';
  style?: React.CSSProperties;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className' | 'onDrag' | 'onDragStart' | 'onDragEnd' | 'onAnimationStart'>;

export function PopoverContent({ children, className = '', align = 'start', side = 'bottom', over: _over, style, ...rest }: PopoverContentProps) {
  const { open, setOpen } = usePopoverCtx();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      // Close when the click lands outside the popover root (trigger wrapper).
      let node: Node | null = target;
      let inside = false;
      while (node) {
        if ((node as HTMLElement).dataset?.popoverRoot !== undefined) {
          inside = true;
          break;
        }
        node = node.parentElement;
      }
      void rootRef;
      if (!inside) setOpen(false);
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
  }, [open, setOpen]);

  const alignClass = align === 'end' ? 'right-0' : align === 'center' ? 'left-1/2 -translate-x-1/2' : 'left-0';
  const sideClass = side === 'top' ? 'bottom-full mb-2' : 'top-full mt-2';
  const fromTop = side !== 'top';

  return (
    <span data-popover-root="" className="contents">
      <AnimatePresence>
        {open ? (
          <motion.div
            role="menu"
            initial={{ opacity: 0, scale: 0.96, y: fromTop ? -4 : 4, filter: 'blur(2px)' }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, scale: 0.99, y: fromTop ? -2 : 2, transition: { duration: DUR.overlayOut, ease: EASE_OVERLAY_OUT } }}
            transition={{ duration: 0.22, ease: EASE_OVERLAY_IN }}
            style={{ transformOrigin: side === 'top' ? 'bottom center' : 'top center', ...style }}
            className={`surface-overlay absolute z-[80] ${sideClass} ${alignClass} min-w-[190px] rounded-[18px] border border-[var(--stroke-primary)] bg-[var(--regular-opaque-bg)] p-1.5 text-[var(--text-primary)] ${className}`}
            {...rest}
          >
            {children}
          </motion.div>
        ) : null}
      </AnimatePresence>
    </span>
  );
}

export type PopoverCloseProps = {
  variant?: 'quiet' | 'solid';
  className?: string;
  children?: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>;

export function PopoverClose({ variant = 'quiet', className = '', children, onClick, ...rest }: PopoverCloseProps) {
  const { setOpen } = usePopoverCtx();
  return (
    <button
      type="button"
      onClick={(e) => {
        onClick?.(e);
        setOpen(false);
      }}
      className={`press-scale inline-flex h-9 cursor-pointer items-center justify-center rounded-full px-4 text-sm font-medium whitespace-nowrap transition-[background-color,opacity] duration-150 ${
        variant === 'solid'
          ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)] hover:opacity-90'
          : 'text-[var(--text-primary)] hover:bg-[var(--hover-wash)]'
      } ${className}`}
      {...rest}
    >
      {children ?? 'Close'}
    </button>
  );
}

export function PopoverTitle({ children, className = '', ...rest }: { children?: ReactNode; className?: string } & HTMLAttributes<HTMLHeadingElement>) {
  return (
    <h3 className={`text-[15px] font-medium tracking-[-0.01em] ${className}`} {...rest}>
      {children}
    </h3>
  );
}

export function PopoverDescription({ children, className = '', ...rest }: { children?: ReactNode; className?: string } & HTMLAttributes<HTMLParagraphElement>) {
  return (
    <p className={`mt-0.5 text-[13px] text-[var(--text-secondary)] ${className}`} {...rest}>
      {children}
    </p>
  );
}

/* DropdownMenu (same core, menu semantics) */

export type DropdownMenuProps = AnchorProps & { over?: 'center' | 'edge'; from?: 'top' | 'bottom'; tempo?: string };
export function DropdownMenu({ children, ...rest }: DropdownMenuProps) {
  return <PopoverRoot {...rest}>{children}</PopoverRoot>;
}
export const DropdownMenuTrigger = PopoverTrigger;
export const DropdownMenuContent = PopoverContent;

export type DropdownMenuItemProps = {
  className?: string;
  children?: ReactNode;
  onSelect?: () => void;
  disabled?: boolean;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className' | 'onSelect'>;

export function DropdownMenuItem({ className = '', children, onSelect, onClick, disabled, ...rest }: DropdownMenuItemProps) {
  const { setOpen } = usePopoverCtx();
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={(e) => {
        onClick?.(e);
        onSelect?.();
        setOpen(false);
      }}
      className={`flex w-full cursor-pointer items-center gap-2.5 rounded-[12px] px-3 py-2 text-left text-sm font-normal whitespace-nowrap text-[var(--text-primary)] transition-colors duration-150 hover:bg-[var(--hover-wash)] disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4 [&_svg]:shrink-0 ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

export function DropdownMenuSeparator({ className = '' }: { className?: string }) {
  return <div role="separator" className={`mx-2 my-1.5 h-px bg-[var(--stroke-secondary)] ${className}`} />;
}

/* Popover exports */

export type PopoverProps = AnchorProps & { from?: 'top' | 'bottom'; tempo?: string };
export function Popover({ children, ...rest }: PopoverProps) {
  return <PopoverRoot {...rest}>{children}</PopoverRoot>;
}

/* ---------------------------------- Search ---------------------------------- */

export type SearchItem = { value: string; label: string; description?: string; keywords?: string[] };
export type SearchLayer = {
  value: string;
  label: string;
  icon?: ReactNode;
  search: (query: string, signal: AbortSignal) => Promise<SearchItem[]>;
};

export type SearchProps = {
  arrive?: boolean;
  label: string;
  placeholder?: string;
  layers: SearchLayer[];
  layersAfter?: number;
  className?: string;
  empty?: string;
  onAction?: (item: SearchItem, layer: SearchLayer) => void;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className' | 'onSelect'>;

type FlatResult = { item: SearchItem; layer: SearchLayer };

export function Search({ label, arrive: _arrive, placeholder = 'Search…', layers, className = '', empty = 'No matches found.', onAction, ...rest }: SearchProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<FlatResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!query.trim()) {
      setResults([]);
      setSearched(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    const seq = ++seqRef.current;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const perLayer = await Promise.all(
          layers.map(async (layer) => {
            try {
              const items = await layer.search(query, controller.signal);
              return items.map((item) => ({ item, layer }));
            } catch {
              return [] as FlatResult[];
            }
          })
        );
        if (seq !== seqRef.current) return;
        setResults(perLayer.flat());
        setSearched(true);
        setActive(0);
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    }, 160);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, layers]);

  const grouped = useMemo(() => {
    const map = new Map<string, { layer: SearchLayer; items: FlatResult[] }>();
    for (const r of results) {
      const bucket = map.get(r.layer.value) ?? { layer: r.layer, items: [] };
      bucket.items.push(r);
      map.set(r.layer.value, bucket);
    }
    return [...map.values()];
  }, [results]);

  const flatIndex = useCallback(
    (target: FlatResult) => results.indexOf(target),
    [results]
  );

  const choose = (r: FlatResult | undefined) => {
    if (!r) return;
    onAction?.(r.item, r.layer);
  };

  return (
    <div className={className} {...rest}>
      <motion.div
        initial={{ opacity: 0, scale: 0.98, filter: 'blur(4px)' }}
        animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
        transition={{ duration: DUR.overlayIn, delay: 0.07, ease: EASE_OVERLAY_IN }}
        className="flex h-12 items-center gap-2.5 rounded-full border border-[var(--stroke-primary)] bg-[var(--thin-bg)] px-4"
      >
        <svg viewBox="0 0 16 16" className="size-4 shrink-0 text-[var(--text-secondary)]" fill="none" aria-hidden="true">
          <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.8" />
          <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
        <input
          ref={inputRef}
          value={query}
          aria-label={label}
          placeholder={placeholder}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(results.length - 1, a + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              choose(results[active]);
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-[15px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)]"
        />
        {loading ? (
          <span className="inline-block size-4 shrink-0 animate-spin rounded-full border-2 border-[var(--text-30)] border-t-transparent" aria-hidden="true" />
        ) : null}
      </motion.div>

      <AnimatePresence initial={false}>
        {searched && results.length === 0 && !loading ? (
          <motion.p
            key="empty"
            initial={{ opacity: 0, filter: 'blur(2px)' }}
            animate={{ opacity: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0 }}
            transition={{ duration: DUR.enter, ease: EASE_ENTER }}
            className="px-4 py-6 text-center text-sm text-[var(--text-secondary)]"
          >
            {empty}
          </motion.p>
        ) : null}
      </AnimatePresence>

      {grouped.length > 0 ? (
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: DUR.enter, ease: EASE_ENTER }}
          className="mt-2 max-h-[46dvh] overflow-y-auto pb-1"
        >
          {grouped.map(({ layer, items }) => (
            <div key={layer.value} className="mb-1">
              <div className="flex items-center gap-2 px-3 pt-2 pb-1 text-[11px] font-medium tracking-wider text-[var(--text-tertiary)] uppercase">
                {layer.icon ? <span className="inline-flex items-center [&_svg]:size-3.5">{layer.icon}</span> : null}
                <span>{layer.label}</span>
              </div>
              {items.map((r) => {
                const idx = flatIndex(r);
                const isActive = idx === active;
                return (
                  <button
                    key={`${layer.value}:${r.item.value}`}
                    type="button"
                    onMouseEnter={() => setActive(idx)}
                    onClick={() => choose(r)}
                    className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[14px] px-3 py-2.5 text-left transition-colors duration-150 ${
                      isActive ? 'bg-[var(--hover-wash)]' : ''
                    }`}
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm text-[var(--text-primary)]">{r.item.label}</span>
                      {r.item.description ? (
                        <span className="block truncate text-xs text-[var(--text-secondary)]">{r.item.description}</span>
                      ) : null}
                    </span>
                    <span className="shrink-0 text-[var(--text-tertiary)]" aria-hidden="true">
                      ↵
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </motion.div>
      ) : null}
    </div>
  );
}

/* ---------------------------------- Toast ---------------------------------- */

export type ToastKind = 'default' | 'success' | 'error' | 'info';

export type ToastItemData = {
  id: number;
  kind: ToastKind;
  title: string;
  description?: string;
  action?: { label: string; onAction: () => void };
};

type ToastOptions = {
  description?: string;
  action?: { label: string; onAction: () => void };
  duration?: number;
};

let toastSeq = 0;
const toastListeners = new Set<() => void>();
let toastItems: ToastItemData[] = [];

function emitToasts() {
  for (const cb of toastListeners) cb();
}
function subscribeToasts(cb: () => void) {
  toastListeners.add(cb);
  return () => {
    toastListeners.delete(cb);
  };
}
function getToasts() {
  return toastItems;
}

function pushToast(kind: ToastKind, title: string, opts?: ToastOptions) {
  const id = ++toastSeq;
  const item: ToastItemData = { id, kind, title, description: opts?.description, action: opts?.action };
  toastItems = [...toastItems.slice(-3), item];
  emitToasts();
  const duration = opts?.duration ?? 4200;
  if (duration > 0) {
    setTimeout(() => {
      toastItems = toastItems.filter((t) => t.id !== id);
      emitToasts();
    }, duration);
  }
  return id;
}

function dismissToast(id: number) {
  toastItems = toastItems.filter((t) => t.id !== id);
  emitToasts();
}

function toastFn(title: string, opts?: ToastOptions) {
  return pushToast('default', title, opts);
}
toastFn.success = (title: string, opts?: ToastOptions) => pushToast('success', title, opts);
toastFn.error = (title: string, opts?: ToastOptions) => pushToast('error', title, opts);
toastFn.info = (title: string, opts?: ToastOptions) => pushToast('info', title, opts);
toastFn.promise = async <T,>(promise: Promise<T>, msgs: { loading: string; success: string; error: string }) => {
  const id = pushToast('info', msgs.loading, { duration: 0 });
  try {
    const out = await promise;
    dismissToast(id);
    pushToast('success', msgs.success);
    return out;
  } catch (err) {
    dismissToast(id);
    pushToast('error', msgs.error);
    throw err;
  }
};
toastFn.dismiss = (id?: number) => {
  if (id === undefined) {
    toastItems = [];
    emitToasts();
  } else dismissToast(id);
};

export const toast = toastFn as typeof toastFn & {
  success: (title: string, opts?: ToastOptions) => number;
  error: (title: string, opts?: ToastOptions) => number;
  info: (title: string, opts?: ToastOptions) => number;
  promise: <T>(promise: Promise<T>, msgs: { loading: string; success: string; error: string }) => Promise<T>;
  dismiss: (id?: number) => void;
};

export type ToasterProps = {
  side?: string;
  align?: string;
  title?: string;
  className?: string;
};

function ToastGlyph({ kind }: { kind: ToastKind }) {
  if (kind === 'success') {
    return (
      <svg viewBox="0 0 16 16" className="size-4 shrink-0 text-[var(--system-green)]" fill="none" aria-hidden="true">
        <path d="M3 8.5 6.2 11.5 13 4.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (kind === 'error') {
    return (
      <svg viewBox="0 0 16 16" className="size-4 shrink-0 text-[var(--system-red)]" fill="none" aria-hidden="true">
        <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" className="size-4 shrink-0 text-[var(--color-info)]" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8 7.5v3.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="8" cy="5" r="1" fill="currentColor" />
    </svg>
  );
}

export function Toaster({ className = '' }: ToasterProps) {
  const items = useSyncExternalStore(subscribeToasts, getToasts, getToasts);
  return (
    <div className={`pointer-events-none fixed right-5 bottom-5 z-[100] flex w-[min(360px,calc(100vw-2.5rem))] flex-col items-end gap-2 ${className}`} aria-live="polite">
      <AnimatePresence>
        {items.map((item) => (
          <motion.div
            key={item.id}
            layout
            initial={{ opacity: 0, y: 10, scale: 0.97, filter: 'blur(3px)' }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: 6, filter: 'blur(2px)', transition: { duration: DUR.overlayOut, ease: EASE_OVERLAY_OUT } }}
            transition={{ duration: DUR.overlayIn, ease: EASE_OVERLAY_IN }}
            className="surface-overlay pointer-events-auto flex w-full items-start gap-2.5 rounded-[18px] border border-[var(--stroke-primary)] bg-[var(--regular-opaque-bg)] px-4 py-3"
          >
            <span className="pt-0.5">
              <ToastGlyph kind={item.kind} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-[var(--text-primary)]">{item.title}</span>
              {item.description ? <span className="mt-0.5 block text-xs text-[var(--text-secondary)]">{item.description}</span> : null}
              {item.action ? (
                <button
                  type="button"
                  onClick={() => {
                    item.action?.onAction();
                    dismissToast(item.id);
                  }}
                  className="press-scale mt-1.5 cursor-pointer text-xs font-medium text-[var(--color-info)]"
                >
                  {item.action.label}
                </button>
              ) : null}
            </span>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => dismissToast(item.id)}
              className="press-scale inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover-wash)] hover:text-[var(--text-primary)]"
            >
              <svg viewBox="0 0 10 10" className="size-2.5" fill="none" aria-hidden="true">
                <path d="M2 2l6 6M8 2L2 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

export function ToastItemView({ item, onDismiss }: { item: ToastItemData; onDismiss?: (id: number) => void }) {
  void onDismiss;
  return (
    <div className="flex items-start gap-2.5">
      <ToastGlyph kind={item.kind} />
      <span className="min-w-0">
        <span className="block text-sm font-medium">{item.title}</span>
        {item.description ? <span className="block text-xs opacity-70">{item.description}</span> : null}
      </span>
    </div>
  );
}