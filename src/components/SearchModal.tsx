import React, { useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Search, X, ExternalLink, MessageSquare, FolderKanban } from 'lucide-react';
import type { ChatMessage, ProjectItem } from '@shared/types';
import { api } from '../lib/api';
import { Squircle } from './Squircle';

const HARK_EASE = [0.2, 0.9, 0.3, 1.08] as const;

interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  onJumpToMessage: (conversationId: string, messageId: string) => void;
  onOpenProject: (projectId: string) => void;
}

export const SearchModal: React.FC<SearchModalProps> = ({
  open,
  onClose,
  onJumpToMessage,
  onOpenProject,
}) => {
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [results, setResults] = useState<{
    topHit: { kind: 'link' | 'message'; title: string; subtitle?: string; url?: string; image?: string; messageId: string } | null;
    links: { title: string; subtitle?: string; url: string; domain: string; image?: string; messageId: string; conversationId: string }[];
    messages: ChatMessage[];
    projects: ProjectItem[];
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    if (!query.trim()) {
      setResults(null);
      setActiveIndex(0);
      return;
    }
    setLoading(true);
    const t = setTimeout(() => {
      api
        .search(query)
        .then((res) => {
          setResults(res);
          setActiveIndex(0);
        })
        .catch(() => {})
        .finally(() => setLoading(false));
    }, 120);
    return () => clearTimeout(t);
  }, [query, open]);

  const selectableItems = useMemo(() => {
    if (!results) return [] as Array<{ type: 'topHit'; messageId: string } | { type: 'project'; projectId: string } | { type: 'message'; conversationId: string; messageId: string }>;
    const items: Array<
      | { type: 'topHit'; messageId: string }
      | { type: 'project'; projectId: string }
      | { type: 'message'; conversationId: string; messageId: string }
    > = [];
    if (results.topHit) {
      items.push({ type: 'topHit', messageId: results.topHit.messageId });
    }
    for (const p of results.projects) {
      items.push({ type: 'project', projectId: p.id });
    }
    for (const m of results.messages) {
      items.push({ type: 'message', conversationId: m.conversationId, messageId: m.id });
    }
    return items;
  }, [results]);

  const activateItem = (item: (typeof selectableItems)[number]) => {
    if (item.type === 'topHit') {
      onJumpToMessage('conv-main', item.messageId);
      onClose();
    } else if (item.type === 'project') {
      onOpenProject(item.projectId);
      onClose();
    } else {
      onJumpToMessage(item.conversationId, item.messageId);
      onClose();
    }
  };

  let navCursor = 0;

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.433, ease: HARK_EASE }}
          className="fixed inset-0 z-50 flex items-start justify-center bg-[rgba(0,0,0,0.28)] px-4 pt-20 backdrop-blur-md"
          onClick={onClose}
          data-testid="search-modal"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: -18 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: -12 }}
            transition={{ type: 'spring', stiffness: 420, damping: 28 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[584px]"
          >
            <Squircle radius={24} className="glass-solid modeT shadow-2xl">
              {/* Input Row */}
              <div className="flex items-center gap-3 border-b border-[var(--stroke-secondary)] px-5 py-4">
                <Search className="h-4.5 w-4.5 text-[var(--text-secondary)]" />
                <input
                  type="text"
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      onClose();
                    } else if (e.key === 'ArrowDown' && selectableItems.length > 0) {
                      e.preventDefault();
                      setActiveIndex((i) => (i + 1) % selectableItems.length);
                    } else if (e.key === 'ArrowUp' && selectableItems.length > 0) {
                      e.preventDefault();
                      setActiveIndex((i) => (i - 1 + selectableItems.length) % selectableItems.length);
                    } else if (e.key === 'Enter' && selectableItems.length > 0) {
                      e.preventDefault();
                      const target = selectableItems[activeIndex];
                      if (target) activateItem(target);
                    }
                  }}
                  placeholder="Search your chat, links, and projects"
                  data-testid="search-modal-input"
                  className="flex-1 bg-transparent text-[15px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
                />
                {query && (
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.9 }}
                    onClick={() => setQuery('')}
                    className="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors duration-150 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </motion.button>
                )}
              </div>

              {/* Results */}
              <div className="lark-scroll max-h-[66vh] overflow-y-auto p-4 space-y-4">
                {!query.trim() && (
                  <div className="py-8 text-center text-[13px] text-[var(--text-secondary)]">
                    Type a keyword like <span className="font-medium text-[var(--text-primary)]">titan</span>,{' '}
                    <span className="font-medium text-[var(--text-primary)]">portfolio</span>, or{' '}
                    <span className="font-medium text-[var(--text-primary)]">watch</span> to jump across messages, links, and projects.
                  </div>
                )}

                {query.trim() && loading && !results && (
                  <div className="py-6 text-center text-[13px] text-[var(--text-secondary)]">Searching…</div>
                )}

                {results && (
                  <>
                    {/* Top Hit */}
                    {results.topHit && (() => {
                      const idx = navCursor++;
                      const isActive = activeIndex === idx;
                      return (
                        <motion.div
                          initial={{ opacity: 0, y: 6 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ duration: 0.2, ease: HARK_EASE }}
                        >
                          <div className="mb-1.5 px-1 text-[11.5px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                            Top Hit
                          </div>
                          <motion.button
                            type="button"
                            whileTap={{ scale: 0.97 }}
                            onMouseEnter={() => setActiveIndex(idx)}
                            onClick={() => {
                              onJumpToMessage('conv-main', results.topHit!.messageId);
                              onClose();
                            }}
                            className={`flex w-full items-center gap-3 rounded-[16px] p-3 text-left transition-all duration-150 cursor-pointer ${
                              isActive
                                ? 'bg-[var(--hover-wash)] ring-1 ring-[var(--stroke-primary)]'
                                : 'bg-[var(--fill-tertiary)] hover:bg-[var(--hover-wash)]'
                            }`}
                          >
                            {results.topHit.image ? (
                              <img src={results.topHit.image} alt="" className="h-11 w-11 rounded-[10px] object-cover shrink-0" />
                            ) : (
                              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] bg-[var(--cell-bg)]">
                                <MessageSquare className="h-4.5 w-4.5 text-[var(--text-secondary)]" />
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[14px] font-medium text-[var(--text-primary)]">
                                {results.topHit.title}
                              </div>
                              <div className="truncate text-[12px] text-[var(--text-secondary)]">
                                {results.topHit.subtitle}
                              </div>
                            </div>
                          </motion.button>
                        </motion.div>
                      );
                    })()}

                    {/* Links Strip */}
                    {results.links.length > 0 && (
                      <motion.div
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.22, ease: HARK_EASE, delay: 0.03 }}
                      >
                        <div className="mb-1.5 px-1 text-[11.5px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                          Links
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                          {results.links.slice(0, 6).map((lnk, idx) => (
                            <motion.a
                              key={idx}
                              href={lnk.url}
                              target="_blank"
                              rel="noreferrer"
                              initial={{ opacity: 0, y: 6 }}
                              animate={{ opacity: 1, y: 0 }}
                              transition={{ duration: 0.18, ease: HARK_EASE, delay: idx * 0.025 }}
                              whileTap={{ scale: 0.97 }}
                              className="flex flex-col justify-between rounded-[14px] bg-[var(--cell-bg)] p-2.5 hover:bg-[var(--hover-wash)] transition-all duration-150 border border-[var(--stroke-secondary)]"
                            >
                              {lnk.image && (
                                <img src={lnk.image} alt="" className="mb-2 h-20 w-full rounded-[8px] object-cover" />
                              )}
                              <div className="min-w-0">
                                <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                                  {lnk.title}
                                </div>
                                <div className="mt-0.5 flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                                  <span className="truncate">{lnk.domain}</span>
                                  <ExternalLink className="h-3 w-3 shrink-0" />
                                </div>
                              </div>
                            </motion.a>
                          ))}
                        </div>
                      </motion.div>
                    )}

                    {/* Projects */}
                    {results.projects.length > 0 && (
                      <motion.div
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.22, ease: HARK_EASE, delay: 0.05 }}
                      >
                        <div className="mb-1.5 px-1 text-[11.5px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                          Projects
                        </div>
                        <div className="space-y-1">
                          {results.projects.map((p, pIdx) => {
                            const idx = navCursor++;
                            const isActive = activeIndex === idx;
                            return (
                              <motion.button
                                key={p.id}
                                type="button"
                                initial={{ opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ duration: 0.18, ease: HARK_EASE, delay: pIdx * 0.025 }}
                                whileTap={{ scale: 0.97 }}
                                onMouseEnter={() => setActiveIndex(idx)}
                                onClick={() => {
                                  onOpenProject(p.id);
                                  onClose();
                                }}
                                className={`flex w-full items-center gap-2.5 rounded-[14px] p-2.5 text-left transition-all duration-150 cursor-pointer ${
                                  isActive ? 'bg-[var(--hover-wash)]' : 'hover:bg-[var(--hover-wash)]'
                                }`}
                              >
                                <FolderKanban className="h-4 w-4 text-[var(--text-secondary)]" />
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-[13.5px] font-medium text-[var(--text-primary)]">{p.title}</div>
                                  {p.description && <div className="truncate text-[12px] text-[var(--text-secondary)]">{p.description}</div>}
                                </div>
                              </motion.button>
                            );
                          })}
                        </div>
                      </motion.div>
                    )}

                    {/* Messages */}
                    {results.messages.length > 0 && (
                      <motion.div
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.22, ease: HARK_EASE, delay: 0.07 }}
                      >
                        <div className="mb-1.5 px-1 text-[11.5px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                          Messages
                        </div>
                        <div className="space-y-1">
                          {results.messages.map((m, mIdx) => {
                            const idx = navCursor++;
                            const isActive = activeIndex === idx;
                            return (
                              <motion.button
                                key={m.id}
                                type="button"
                                initial={{ opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ duration: 0.18, ease: HARK_EASE, delay: mIdx * 0.02 }}
                                whileTap={{ scale: 0.97 }}
                                onMouseEnter={() => setActiveIndex(idx)}
                                onClick={() => {
                                  onJumpToMessage(m.conversationId, m.id);
                                  onClose();
                                }}
                                className={`flex w-full items-start justify-between gap-3 rounded-[14px] px-3 py-2 text-left transition-all duration-150 cursor-pointer ${
                                  isActive ? 'bg-[var(--hover-wash)]' : 'hover:bg-[var(--hover-wash)]'
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="line-clamp-2 text-[13px] text-[var(--text-primary)]">{m.content}</div>
                                </div>
                                <span className="shrink-0 text-[11px] text-[var(--text-secondary)]">
                                  {new Date(m.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                                </span>
                              </motion.button>
                            );
                          })}
                        </div>
                      </motion.div>
                    )}

                    {!results.topHit && results.messages.length === 0 && results.projects.length === 0 && (
                      <div className="py-8 text-center text-[13px] text-[var(--text-secondary)]">
                        No matches found for “{query}”.
                      </div>
                    )}
                  </>
                )}
              </div>
            </Squircle>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
