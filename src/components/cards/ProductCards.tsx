import React, { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { ProductGridRow } from '@shared/types';
import { ChevronDown, Image as ImageIcon } from 'lucide-react';
import { Squircle } from '../Squircle';

interface ProductCardsProps {
  title?: string;
  products: ProductGridRow[];
  layout: 'grid' | 'list';
}

export const ProductCards: React.FC<ProductCardsProps> = ({ products, layout }) => {
  const [expanded, setExpanded] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const needsFold = layout === 'list' ? products.length > 4 : products.length > 4;

  return (
    <>
      <Squircle
        radius={24}
        className="glass-solid modeT group/card relative mt-1 w-full max-w-[512px]"
        data-testid={layout === 'grid' ? 'product-grid-card' : 'product-list-card'}
      >
        {needsFold && (
          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            className="press-scale hover-wash absolute top-3 right-3 z-10 inline-flex h-[32px] items-center gap-1 rounded-full bg-[var(--fill-tertiary)] px-2.5 text-[12px] font-medium text-[var(--text-secondary)] opacity-0 group-hover/card:opacity-100 hover:text-[var(--text-primary)] transition-opacity cursor-pointer"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
            />
            <span>{expanded ? 'Less' : `${products.length}`}</span>
          </button>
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
                <button
                  type="button"
                  onClick={() => row.photo && setLightboxUrl(row.photo)}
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
                      <ImageIcon className="h-5 w-5" />
                    </div>
                  )}
                </button>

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
                <button
                  type="button"
                  onClick={() => row.photo && setLightboxUrl(row.photo)}
                  className="btz0273 relative bg-[var(--cell-bg)]"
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
                      <ImageIcon className="h-6 w-6" />
                    </div>
                  )}
                </button>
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
      </Squircle>

      <AnimatePresence>
        {lightboxUrl && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setLightboxUrl(null)}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 backdrop-blur-md cursor-zoom-out"
          >
            <motion.img
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ duration: 0.24, ease: [0.2, 0.9, 0.3, 1.08] }}
              src={lightboxUrl}
              alt=""
              className="max-h-[85vh] max-w-[90vw] rounded-2xl shadow-2xl object-contain"
            />
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};
