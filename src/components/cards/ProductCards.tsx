import React, { useState } from 'react';
import { motion } from 'framer-motion';
import type { ProductGridRow } from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Image01Icon,
} from '@hugeicons/core-free-icons';
import { Button } from '../ui/Button';
import { DUR, EASE_SCENE } from '../../lib/motion';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/overlays';

interface ProductCardsProps {
  title?: string;
  products: ProductGridRow[];
  layout: 'grid' | 'list';
}

export const ProductCards: React.FC<ProductCardsProps> = ({ title, products, layout }) => {
  const [expanded, setExpanded] = useState(false);
  const [lightbox, setLightbox] = useState<{ url: string; name: string } | null>(null);
  const items = Array.isArray(products) ? products : [];
  const needsFold = items.length > 4;
  const hasHeader = Boolean(title) || needsFold;
  if (items.length === 0) return null;

  return (
    <>
      <div
        className="group/card relative mt-1 w-full max-w-[512px] rounded-[24px] border border-[var(--stroke-primary)] surface-panel"
        data-testid={layout === 'grid' ? 'product-grid-card' : 'product-list-card'}
      >
        {hasHeader && (
          <div className="flex min-h-[51px] items-center justify-between gap-2 px-4 py-1">
            <span
              className="min-w-0 flex-1 truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]"
              title={title}
            >
              {title || ''}
            </span>
            {needsFold && (
              <Button
                type="button"
                size="sm"
                material="clear"
                className="min-h-11 shrink-0"
                aria-expanded={expanded}
                aria-label={expanded ? 'Show fewer products' : `Show all ${items.length} products`}
                icon={expanded ? <HugeiconsIcon icon={ArrowUp01Icon} size={14} /> : <HugeiconsIcon icon={ArrowDown01Icon} size={14} />}
                onClick={() => setExpanded((e) => !e)}
              >
                {expanded ? 'Less' : `${items.length}`}
              </Button>
            )}
          </div>
        )}

        {layout === 'list' ? (
          <motion.div
            data-testid="product-list"
            data-mail-fold={!expanded && needsFold ? 'collapsed' : 'expanded'}
            initial={false}
            animate={{ height: !expanded && needsFold ? 410.5 : 'auto' }}
            transition={{ duration: DUR.scene, ease: EASE_SCENE }}
            className={`flex flex-col gap-[12px] px-[16px] pb-[16px] overflow-hidden ${
              hasHeader ? 'pt-[12px]' : 'pt-[16px]'
            } ${!expanded && needsFold ? 'dm40lg2' : ''}`}
          >
            {items.map((row, idx) => (
              <motion.div
                key={idx}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.28, delay: idx * 0.04, ease: [0.2, 0.9, 0.3, 1.08] }}
                className="dm40lg3 group min-h-[77px] rounded-[12px] transition-colors duration-150 hover:bg-[var(--hover-wash)]"
                data-testid="product-list-row"
              >
                <div
                  {...(row.photo
                    ? {
                        role: 'button' as const,
                        tabIndex: 0,
                        onClick: () => setLightbox({ url: row.photo as string, name: row.name }),
                        onKeyDown: (e: React.KeyboardEvent) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setLightbox({ url: row.photo as string, name: row.name });
                          }
                        },
                        'aria-label': `Preview ${row.name}`,
                      }
                    : {})}
                  className={`shrink-0 block h-[77px] w-[77px] rounded-[12px] overflow-hidden bg-[var(--cell-bg)] ${row.photo ? 'cursor-zoom-in' : ''}`}
                >
                  {row.photo ? (
                    <img
                      src={row.photo}
                      alt={row.name}
                      className="h-full w-full object-cover motion-safe:transition-transform motion-safe:duration-200 motion-safe:group-hover:scale-105"
                      loading="lazy"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[var(--text-secondary)]">
                      <HugeiconsIcon icon={Image01Icon} size={20} />
                    </div>
                  )}
                </div>

                <div className="dm40lg5 min-w-0 flex-1">
                  {row.href ? (
                    <a
                      href={row.href}
                      target="_blank"
                      rel="noreferrer"
                      title={row.name}
                      className="dm40lg6 dm40lg7 block min-w-0 max-w-full rounded-[10px] hover:bg-[var(--hover-wash)] transition-colors"
                    >
                      <div className="truncate text-[14.5px] font-medium leading-[20px] text-[var(--text-primary)]" title={row.name}>
                        {row.name}
                      </div>
                      {row.subtitle && (
                        <div className="mt-[2px] truncate text-[13px] leading-[18.2px] text-[var(--text-secondary)]" title={row.subtitle}>
                          {row.subtitle}
                        </div>
                      )}
                    </a>
                  ) : (
                    <span className="dm40lg6 dm40lg7 block min-w-0 max-w-full" title={row.name}>
                      <div className="truncate text-[14.5px] font-medium leading-[20px] text-[var(--text-primary)]" title={row.name}>
                        {row.name}
                      </div>
                      {row.subtitle && (
                        <div className="mt-[2px] truncate text-[13px] leading-[18.2px] text-[var(--text-secondary)]" title={row.subtitle}>
                          {row.subtitle}
                        </div>
                      )}
                    </span>
                  )}
                  {row.price && <div className="dm40lg8 text-[14.5px] leading-[20px]">{row.price}</div>}
                </div>
              </motion.div>
            ))}
          </motion.div>
        ) : (
          <motion.div
            data-testid="product-grid"
            data-mail-fold={!expanded && needsFold ? 'collapsed' : 'expanded'}
            initial={false}
            animate={{ height: !expanded && needsFold ? 410.5 : 'auto' }}
            transition={{ duration: DUR.scene, ease: EASE_SCENE }}
            style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}
            className={`grid gap-[14px] px-[16px] pb-[16px] overflow-hidden ${
              hasHeader ? 'pt-[12px]' : 'pt-[16px]'
            } ${!expanded && needsFold ? 'card-fold-mask' : ''}`}
          >
            {items.map((row, idx) => (
              <motion.div
                key={idx}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.28, delay: idx * 0.04, ease: [0.2, 0.9, 0.3, 1.08] }}
                className="btz027c group rounded-[12px] p-1 -m-1 transition-colors duration-150 hover:bg-[var(--hover-wash)]"
                data-testid="product-grid-tile"
              >
                <div
                  {...(row.photo
                    ? {
                        role: 'button' as const,
                        tabIndex: 0,
                        onClick: () => setLightbox({ url: row.photo as string, name: row.name }),
                        onKeyDown: (e: React.KeyboardEvent) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setLightbox({ url: row.photo as string, name: row.name });
                          }
                        },
                        'aria-label': `Preview ${row.name}`,
                      }
                    : {})}
                  className={`btz0273 relative bg-[var(--cell-bg)] ${row.photo ? 'cursor-zoom-in' : ''}`}
                >
                  {row.photo ? (
                    <img
                      src={row.photo}
                      alt={row.name}
                      className="btz0277 motion-safe:transition-transform motion-safe:duration-200 motion-safe:group-hover:scale-105"
                      loading="lazy"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[var(--text-secondary)]">
                      <HugeiconsIcon icon={Image01Icon} size={24} />
                    </div>
                  )}
                </div>
                {row.href ? (
                  <a
                    href={row.href}
                    target="_blank"
                    rel="noreferrer"
                    className="flex min-w-0 flex-col gap-0.5 transition-opacity hover:opacity-85"
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-[var(--text-primary)]" title={row.name}>{row.name}</span>
                      {row.price && <span className="shrink-0 text-[14px] font-medium tabular-nums text-[var(--text-primary)]">{row.price}</span>}
                    </div>
                    {row.subtitle && <span className="truncate text-[12.5px] text-[var(--text-secondary)]" title={row.subtitle}>{row.subtitle}</span>}
                  </a>
                ) : (
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-[var(--text-primary)]" title={row.name}>{row.name}</span>
                      {row.price && <span className="shrink-0 text-[14px] font-medium tabular-nums text-[var(--text-primary)]">{row.price}</span>}
                    </div>
                    {row.subtitle && <span className="truncate text-[12.5px] text-[var(--text-secondary)]" title={row.subtitle}>{row.subtitle}</span>}
                  </span>
                )}
              </motion.div>
            ))}
          </motion.div>
        )}
      </div>

      <Dialog open={Boolean(lightbox)} onOpenChange={(next) => !next && setLightbox(null)}>
        <DialogContent className="w-[min(92vw,960px)] !max-w-none !p-3">
          <DialogTitle className="sr-only">{lightbox?.name || 'Product photo'}</DialogTitle>
          <DialogDescription className="sr-only">Expanded product image preview</DialogDescription>
          {lightbox && (
            <img src={lightbox.url} alt={lightbox.name} className="max-h-[82vh] w-full rounded-2xl object-contain" />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
