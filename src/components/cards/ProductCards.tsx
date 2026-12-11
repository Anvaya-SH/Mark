import React, { useState } from 'react';
import { motion } from 'framer-motion';
import type { ProductGridRow } from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon, ArrowUp01Icon, Image01Icon } from '@hugeicons/core-free-icons';
import { GlassButton } from '../liquid-glass/glass-button';
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from '../liquid-glass/glass-dialog';

interface ProductCardsProps {
  title?: string;
  products: ProductGridRow[];
  layout: 'grid' | 'list';
}

export const ProductCards: React.FC<ProductCardsProps> = ({ products, layout }) => {
  const [expanded, setExpanded] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const needsFold = products.length > 4;

  return (
    <>
      <div
        className="group/card relative mt-1 w-full max-w-[512px] rounded-[24px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] backdrop-blur-xl"
        data-testid={layout === 'grid' ? 'product-grid-card' : 'product-list-card'}
      >
        {needsFold && (
          <div className="absolute top-3 right-3 z-10">
            <GlassButton
              type="button"
              size="sm"
              material="clear"
              icon={<HugeiconsIcon icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} />}
              onClick={() => setExpanded((e) => !e)}
            >
              {expanded ? 'Less' : `${products.length}`}
            </GlassButton>
          </div>
        )}

        {layout === 'list' ? (
          <motion.div
            data-testid="product-list"
            data-mail-fold={!expanded && needsFold ? 'collapsed' : 'expanded'}
            initial={false}
            animate={{
              maxHeight: !expanded && needsFold ? 410.5 : 2400,
            }}
            transition={{ duration: 0.32, ease: [0.2, 0.9, 0.3, 1.08] }}
            className={`flex flex-col gap-[12px] p-[16px] overflow-hidden ${
              !expanded && needsFold ? 'dm40lg2' : ''
            }`}
          >
            {products.map((row, idx) => (
              <motion.div
                key={idx}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.28, delay: idx * 0.04, ease: [0.2, 0.9, 0.3, 1.08] }}
                className="dm40lg3 group min-h-[77px] rounded-[12px] transition-colors duration-150 hover:bg-[var(--hover-wash)]"
                data-testid="product-list-row"
              >
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => row.photo && setLightboxUrl(row.photo)}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && row.photo) {
                      e.preventDefault();
                      setLightboxUrl(row.photo);
                    }
                  }}
                  aria-label={`Preview ${row.name}`}
                  className="shrink-0 block h-[77px] w-[77px] rounded-[12px] overflow-hidden bg-[var(--cell-bg)] cursor-zoom-in"
                >
                  {row.photo ? (
                    <img
                      src={row.photo}
                      alt={row.name}
                      className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                      loading="lazy"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[var(--text-secondary)]">
                      <HugeiconsIcon icon={Image01Icon} className="size-5" />
                    </div>
                  )}
                </div>

                <div className="dm40lg5 flex-1">
                  <a
                    href={row.href || '#'}
                    target={row.href ? '_blank' : undefined}
                    rel="noreferrer"
                    className="dm40lg6 dm40lg7 rounded-[10px] hover:bg-[var(--hover-wash)] transition-colors block"
                  >
                    <div className="text-[14.5px] font-medium leading-[20px] text-[var(--text-primary)] truncate">
                      {row.name}
                    </div>
                    {row.subtitle && (
                      <div className="mt-[2px] text-[13px] leading-[18.2px] text-[var(--text-secondary)] truncate">
                        {row.subtitle}
                      </div>
                    )}
                  </a>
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
            animate={{
              maxHeight: !expanded && needsFold ? 410.5 : 2400,
            }}
            transition={{ duration: 0.32, ease: [0.2, 0.9, 0.3, 1.08] }}
            style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}
            className={`grid gap-[14px] p-[16px] overflow-hidden ${!expanded && needsFold ? 'card-fold-mask' : ''}`}
          >
            {products.map((row, idx) => (
              <motion.div
                key={idx}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.28, delay: idx * 0.04, ease: [0.2, 0.9, 0.3, 1.08] }}
                className="btz027c group rounded-[12px] p-1 -m-1 transition-colors duration-150 hover:bg-[var(--hover-wash)]"
                data-testid="product-grid-tile"
              >
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => row.photo && setLightboxUrl(row.photo)}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && row.photo) {
                      e.preventDefault();
                      setLightboxUrl(row.photo);
                    }
                  }}
                  aria-label={`Preview ${row.name}`}
                  className="btz0273 relative bg-[var(--cell-bg)] cursor-zoom-in"
                >
                  {row.photo ? (
                    <img
                      src={row.photo}
                      alt={row.name}
                      className="btz0277 group-hover:scale-105 transition-transform duration-200"
                      loading="lazy"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[var(--text-secondary)]">
                      <HugeiconsIcon icon={Image01Icon} className="size-6" />
                    </div>
                  )}
                </div>
                <a
                  href={row.href || '#'}
                  target={row.href ? '_blank' : undefined}
                  rel="noreferrer"
                  className="flex flex-col gap-0.5 hover:opacity-85 transition-opacity"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-[14px] font-medium text-[var(--text-primary)]">{row.name}</span>
                    {row.price && <span className="shrink-0 text-[14px] font-medium tabular-nums text-[var(--text-primary)]">{row.price}</span>}
                  </div>
                  {row.subtitle && <span className="truncate text-[12.5px] text-[var(--text-secondary)]">{row.subtitle}</span>}
                </a>
              </motion.div>
            ))}
          </motion.div>
        )}
      </div>

      <GlassDialog open={Boolean(lightboxUrl)} onOpenChange={(next) => !next && setLightboxUrl(null)}>
        <GlassDialogContent className="w-[min(92vw,960px)] !max-w-none !p-3">
          <GlassDialogTitle className="sr-only">Product photo</GlassDialogTitle>
          <GlassDialogDescription className="sr-only">Expanded product image preview</GlassDialogDescription>
          {lightboxUrl && (
            <img src={lightboxUrl} alt="" className="max-h-[82vh] w-full rounded-2xl object-contain" />
          )}
        </GlassDialogContent>
      </GlassDialog>
    </>
  );
};
