import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Folder01Icon, Link01Icon, Message01Icon } from '@hugeicons/core-free-icons';
import type { ChatMessage, ProjectItem } from '@shared/types';
import { api } from '../lib/api';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from './ui/overlays';
import { Search, type SearchItem, type SearchLayer } from './ui/overlays';

interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  onJumpToMessage: (conversationId: string, messageId: string) => void;
  onOpenProject: (projectId: string) => void;
}

type SearchResponse = {
  topHit: {
    kind: 'link' | 'message';
    title: string;
    subtitle?: string;
    url?: string;
    image?: string;
    messageId: string;
  } | null;
  links: {
    title: string;
    subtitle?: string;
    url: string;
    domain: string;
    image?: string;
    messageId: string;
    conversationId: string;
  }[];
  messages: ChatMessage[];
  projects: ProjectItem[];
};

/** Focusable candidates inside the search panel (input first, then result buttons). */
export const SEARCH_FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function getFocusableElements(container: ParentNode | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(SEARCH_FOCUSABLE_SELECTOR)).filter((el) => {
    if ((el as HTMLButtonElement).disabled) return false;
    if (el.tabIndex < 0) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    return true;
  });
}

/** Tab trap: wraps at both ends; focus outside the panel enters at an end. -1 when nothing is focusable.
 *  Out-of-range indices (e.g. a dynamically removed/replaced result) cycle modulo count. */
export function trapTabIndex(count: number, currentIndex: number, shiftKey: boolean): number {
  if (count <= 0) return -1;
  if (currentIndex < 0) return shiftKey ? count - 1 : 0;
  const idx = ((currentIndex % count) + count) % count;
  if (shiftKey) return idx === 0 ? count - 1 : idx - 1;
  return idx === count - 1 ? 0 : idx + 1;
}

/** Arrow-key movement between result buttons: clamped, no wrap (matches Search's input arrows). */
export function clampFocusIndex(count: number, currentIndex: number, delta: number): number {
  if (count <= 0) return -1;
  if (currentIndex < 0) return delta >= 0 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, currentIndex + delta));
}

/** Home/End/arrow target within the result buttons only (search input excluded):
 *  Home -> first result, End -> last result, arrows clamped with no wrap.
 *  -1 when there are no results or the key is not a navigation key. */
export function nextSearchIndex(count: number, currentIndex: number, key: string): number {
  if (count <= 0) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return clampFocusIndex(count, currentIndex, 1);
  if (key === 'ArrowUp') return clampFocusIndex(count, currentIndex, -1);
  return -1;
}

export function isDialogEscapeKey(key: string): boolean {
  return key === 'Escape' || key === 'Esc';
}

export const SearchModal: React.FC<SearchModalProps> = ({
  open,
  onClose,
  onJumpToMessage,
  onOpenProject,
}) => {
  const inflightRef = useRef<{ query: string; promise: Promise<SearchResponse> } | null>(null);
  const metaRef = useRef<
    Map<
      string,
      | { kind: 'message'; conversationId: string; messageId: string }
      | { kind: 'project'; projectId: string }
      | { kind: 'link'; conversationId: string; messageId: string; url: string }
    >
  >(new Map());
  const panelRef = useRef<HTMLDivElement>(null);
  const outsideFocusRef = useRef<HTMLElement | null>(null);
  const closingRef = useRef(false);
  const wasOpenRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Remember the last element focused outside the panel, so close can restore it.
  // (SearchModal stays mounted in App, so this also catches the opener click/shortcut.)
  useEffect(() => {
    const record = (e: FocusEvent) => {
      if (openRef.current || closingRef.current) return;
      if (e.target instanceof HTMLElement) outsideFocusRef.current = e.target;
    };
    document.addEventListener('focusin', record, true);
    return () => document.removeEventListener('focusin', record, true);
  }, []);

  const restoreFocus = useCallback(() => {
    const target = outsideFocusRef.current;
    if (target && target.isConnected && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  }, []);

  // Close + restore focus first, so the trap's focusin guard cannot pull focus
  // back into the exiting panel.
  const handleClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    restoreFocus();
    onCloseRef.current();
  }, [restoreFocus]);

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      closingRef.current = false;
      // Search focuses its input on mount; if that raced, land on the first focusable.
      const panel = panelRef.current;
      const active = document.activeElement;
      if (panel && (!active || !panel.contains(active))) {
        getFocusableElements(panel)[0]?.focus({ preventScroll: true });
      }
      return;
    }
    // Closes that bypass handleClose (shared Dialog backdrop click) still restore focus.
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      restoreFocus();
      // Re-arm outside-focus tracking for the next session (handleClose set this).
      closingRef.current = false;
    }
  }, [open, restoreFocus]);

  // Dialog keyboard contract: Tab trapped in the panel, Escape closes,
  // Arrow keys move between result buttons once focus is on one.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isDialogEscapeKey(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
        return;
      }
      const panel = panelRef.current;
      if (!panel) return;
      if (e.key === 'Tab') {
        const focusables = getFocusableElements(panel);
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const idx = focusables.indexOf(document.activeElement as HTMLElement);
        const atEdge = idx < 0 || (e.shiftKey ? idx === 0 : idx === focusables.length - 1);
        if (atEdge) {
          e.preventDefault();
          focusables[trapTabIndex(focusables.length, idx, e.shiftKey)]?.focus({ preventScroll: true });
        }
        return;
      }
      // On the input, Search's own ArrowUp/Down owns the active row; once focus
      // has Tabbed onto a result button, arrows/Home/End move between buttons.
      const active = document.activeElement as HTMLElement | null;
      if (!active || active.tagName !== 'BUTTON' || !panel.contains(active)) return;
      const focusables = getFocusableElements(panel);
      const idx = focusables.indexOf(active);
      if (idx < 0) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        focusables[clampFocusIndex(focusables.length, idx, e.key === 'ArrowDown' ? 1 : -1)]?.focus({ preventScroll: true });
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        const results = focusables.filter((el) => el.tagName === 'BUTTON');
        const target = nextSearchIndex(results.length, results.indexOf(active), e.key);
        if (target >= 0) results[target]?.focus({ preventScroll: true });
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (closingRef.current) return;
      const panel = panelRef.current;
      const t = e.target;
      if (!panel || !(t instanceof Node) || panel.contains(t)) return;
      getFocusableElements(panel)[0]?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [open, handleClose]);

  const runSearch = useCallback((query: string): Promise<SearchResponse> => {
    const trimmed = query.trim();
    if (!trimmed) {
      return Promise.resolve({ topHit: null, links: [], messages: [], projects: [] });
    }
    if (inflightRef.current && inflightRef.current.query === trimmed) {
      return inflightRef.current.promise;
    }
    const promise = api.search(trimmed);
    inflightRef.current = { query: trimmed, promise };
    return promise;
  }, []);

  const layers = useMemo<SearchLayer[]>(
    () => [
      {
        value: 'messages',
        label: 'Messages',
        icon: <HugeiconsIcon icon={Message01Icon} />,
        search: async (query, signal) => {
          const res = await runSearch(query);
          if (signal.aborted) return [];
          const items: SearchItem[] = [];
          if (res.topHit && res.topHit.kind === 'message') {
            metaRef.current.set(`messages:top:${res.topHit.messageId}`, {
              kind: 'message',
              conversationId: 'conv-main',
              messageId: res.topHit.messageId,
            });
            items.push({
              value: `top:${res.topHit.messageId}`,
              label: res.topHit.title,
              description: res.topHit.subtitle || 'Top hit',
            });
          }
          for (const m of res.messages) {
            metaRef.current.set(`messages:${m.id}`, {
              kind: 'message',
              conversationId: m.conversationId,
              messageId: m.id,
            });
            items.push({
              value: m.id,
              label: m.content.slice(0, 90) || 'Message',
              description: new Date(m.createdAt).toLocaleDateString('en-US', {
                month: 'short',
                day: 'numeric',
              }),
            });
          }
          return items;
        },
      },
      {
        value: 'projects',
        label: 'Projects',
        icon: <HugeiconsIcon icon={Folder01Icon} />,
        search: async (query, signal) => {
          const res = await runSearch(query);
          if (signal.aborted) return [];
          return res.projects.map((p) => {
            metaRef.current.set(`projects:${p.id}`, { kind: 'project', projectId: p.id });
            return {
              value: p.id,
              label: p.title,
              description: p.description || 'Mark project',
            };
          });
        },
      },
      {
        value: 'links',
        label: 'Links',
        icon: <HugeiconsIcon icon={Link01Icon} />,
        search: async (query, signal) => {
          const res = await runSearch(query);
          if (signal.aborted) return [];
          return res.links.map((lnk, idx) => {
            const key = `${lnk.messageId}-${idx}`;
            metaRef.current.set(`links:${key}`, {
              kind: 'link',
              conversationId: lnk.conversationId,
              messageId: lnk.messageId,
              url: lnk.url,
            });
            return {
              value: key,
              label: lnk.title || lnk.domain,
              description: lnk.domain,
              keywords: [lnk.url, lnk.subtitle || ''],
            };
          });
        },
      },
    ],
    [runSearch]
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) handleClose();
      }}
    >
      <DialogContent
        className="w-[min(620px,calc(100vw-2rem))] !max-w-[620px] !p-3 overflow-visible overscroll-contain"
        data-testid="search-modal"
        aria-labelledby="search-modal-title"
        aria-describedby="search-modal-description"
      >
        <DialogTitle id="search-modal-title" className="sr-only">Search Mark</DialogTitle>
        <DialogDescription id="search-modal-description" className="sr-only">
          Search across messages, projects, and captured links.
        </DialogDescription>

        <div ref={panelRef} className="overscroll-contain">
        <Search
          arrive
          label="Search Mark"
          placeholder="Search messages, projects, and links…"
          layers={layers}
          layersAfter={600}
          className="w-full [&_button]:min-h-[44px] [&_button]:touch-manipulation [&_button]:duration-[120ms] [&_button]:focus-visible:outline-2 [&_button]:focus-visible:outline-offset-2 [&>div]:overscroll-contain max-sm:[&_input]:text-[16px]"
          empty="No matches found. Try another keyword."
          onAction={(item, layer) => {
            const entry = metaRef.current.get(`${layer.value}:${item.value}`);
            if (!entry) return;
            if (entry.kind === 'project') {
              onOpenProject(entry.projectId);
            } else if (entry.kind === 'link') {
              onJumpToMessage(entry.conversationId, entry.messageId);
            } else {
              onJumpToMessage(entry.conversationId, entry.messageId);
            }
            handleClose();
          }}
        />
        </div>
      </DialogContent>
    </Dialog>
  );
};
