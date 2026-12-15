import React, { useEffect, useState } from 'react';
import { MarkdownWithFallback } from '../lazyMarkdown';
import type { SiteCommentThread, SiteReference, LinkUnfurl } from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowTurnBackwardIcon,
  ArrowUpRight01Icon,
  Copy01Icon,
  Edit02Icon,
  File01Icon,
  Message01Icon,
  SentIcon,
} from '@hugeicons/core-free-icons';
import {
  MarkCheckIcon,
  MarkDownloadIcon,
  MarkExtendIcon,
  MarkGlobeIcon,
} from '../MarkIcons';
import { Button } from '../ui/Button';
import { ButtonGroup, ButtonGroupItem } from '../ui/Button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/overlays';
import { MarkReaderOverlay } from './MarkReaderOverlay';

export const SummaryCard: React.FC<{
  messageId: string;
  title?: string;
  origin?: string;
  docType?: 'brief' | 'report' | 'spec' | 'note' | 'summary';
  markdown: string;
  onReply?: () => void;
}> = ({ messageId, title, origin, docType, markdown, onReply }) => {
  const [readerOpen, setReaderOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  if (typeof markdown !== 'string' || !markdown.trim()) return null;

  const docTypeLabel =
    docType === 'brief'
      ? 'Brief'
      : docType === 'report'
        ? 'Report'
        : docType === 'spec'
          ? 'Spec'
          : docType === 'note'
            ? 'Note'
            : 'Summary';

  const handleCopy = () => {
    navigator.clipboard.writeText(markdown);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <>
      <div
        onClick={() => setReaderOpen(true)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setReaderOpen(true);
          }
        }}
        role="button"
        tabIndex={0}
        aria-label={`Open ${title || 'Summary'}`}
        className="group/card mt-1.5 w-full max-w-[424px] min-h-[181px] cursor-pointer rounded-[24px] border border-[var(--stroke-primary)] surface-panel p-4 hover:bg-[var(--hover-wash)] transition-colors duration-150"
        data-testid="summary-card"
      >
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-[var(--fill-tertiary)]">
              <HugeiconsIcon icon={File01Icon} size={14} className="text-[var(--text-primary)]" />
            </span>
            <div className="min-w-0">
              <div
                className="truncate text-[17.5px] leading-[24px] font-medium tracking-[-0.01em] text-[var(--text-primary)]"
                style={{ fontFamily: 'var(--font-serif)' }}
              >
                {title || 'Summary'}
              </div>
              {origin && <div className="truncate text-[11px] text-[var(--text-secondary)]">{origin}</div>}
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            material="clear"
            className="!size-11 !px-0 shrink-0"
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              setReaderOpen(true);
            }}
            aria-label="Open summary reader"
            icon={<MarkExtendIcon size={14} />}
          />
        </div>

        <div
          className={`rfqo3s2 relative max-h-[108px] overflow-hidden rounded-[14px] bg-[var(--cell-bg)] border border-[var(--stroke-secondary)] px-3.5 py-2.5 text-[13px] leading-[18.5px] tracking-[-0.01em] [overflow-wrap:anywhere] text-[var(--text-primary)] ${
            markdown.length > 220 ? 'card-fold-mask' : ''
          }`}
          data-testid="summary-preview"
        >
          <MarkdownWithFallback content={markdown} />
          {markdown.length > 220 && (
            <div
              data-feather-blur=""
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[36px]"
            />
          )}
        </div>
      </div>

      <MarkReaderOverlay
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        topLabel={docTypeLabel}
        subtitle={origin}
        maxWidthClass="max-w-[720px]"
        testId="summary-reader"
        actions={
          <ButtonGroup size="lg" material="clear" aria-label="Summary actions">
            {onReply && (
              <ButtonGroupItem
                onClick={() => {
                  setReaderOpen(false);
                  onReply();
                }}
                aria-label="Reply to summary"
              >
                <HugeiconsIcon icon={ArrowTurnBackwardIcon} size={15} />
                <span>Reply</span>
              </ButtonGroupItem>
            )}
            <ButtonGroupItem
              onClick={handleCopy}
              aria-label={copied ? 'Copied' : 'Copy markdown'}
            >
              {copied ? <MarkCheckIcon size={15} /> : <HugeiconsIcon icon={Copy01Icon} size={15} />}
            </ButtonGroupItem>
            <ButtonGroupItem asChild aria-label="Export PDF">
              <a href={`/api/messages/${encodeURIComponent(messageId)}/pdf`} target="_blank" rel="noreferrer">
                <MarkDownloadIcon size={15} />
              </a>
            </ButtonGroupItem>
          </ButtonGroup>
        }
      >
        <div className="mark-scroll overflow-y-auto px-8 pt-10 pb-9 text-[var(--text-primary)]">
          <h1
            className="mb-5 text-[36px] leading-[1.15] font-normal tracking-[-0.015em] text-[var(--text-primary)]"
            style={{ fontFamily: 'var(--font-serif)' }}
          >
            {title || 'Summary'}
          </h1>
          <div className="mark-prose prose prose-sm max-w-none space-y-3 text-[15px] leading-[1.6] tracking-[-0.012em] text-[var(--text-primary)] [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-[15.5px] [&_h2]:font-semibold [&_li]:my-1">
            <MarkdownWithFallback content={markdown} />
          </div>
        </div>
      </MarkReaderOverlay>
    </>
  );
};

export const TextTemplateCard: React.FC<{
  title?: string;
  body: string;
  onSendDraft?: (text: string) => void;
}> = ({ title, body, onSendDraft }) => {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(body);
  const [copied, setCopied] = useState(false);
  useEffect(() => { setText(typeof body === 'string' ? body : ''); setEditing(false); }, [body]);
  if (typeof body !== 'string' || !body.trim()) return null;

  return (
    <div
      className="mt-1.5 w-full max-w-[512px] rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4"
      data-testid="text-template-card"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-secondary)]" title={title || 'Message Draft'}>{title || 'Message Draft'}</span>
        <ButtonGroup size="sm" material="clear" aria-label="Draft actions">
          <ButtonGroupItem className="min-h-11 min-w-11" onClick={() => setEditing((e) => !e)} data-testid="card-edit">
            <HugeiconsIcon icon={Edit02Icon} />
            <span>{editing ? 'Done' : 'Edit'}</span>
          </ButtonGroupItem>
          <ButtonGroupItem
            className="min-h-11 min-w-11"
            onClick={() => {
              navigator.clipboard.writeText(text);
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            }}
          >
            {copied ? <MarkCheckIcon size={14} /> : <HugeiconsIcon icon={Copy01Icon} size={14} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </ButtonGroupItem>
        </ButtonGroup>
      </div>

      {editing ? (
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={7}
          className="mark-scroll w-full rounded-[14px] bg-[var(--fill-tertiary)] p-3 text-[13.5px] leading-relaxed text-[var(--text-primary)] focus:outline-none border border-[var(--stroke-primary)]"
        />
      ) : (
        <pre
          data-testid="text-template-body"
          className="whitespace-pre-wrap [overflow-wrap:anywhere] font-sans text-[13.5px] leading-relaxed text-[var(--text-primary)]"
        >
          {text}
        </pre>
      )}

      {onSendDraft && (
        <div className="mt-3 flex justify-end border-t border-[var(--stroke-secondary)] pt-2.5">
          <Button
            type="button"
            size="sm"
            material="tinted"
            className="min-h-11 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
            icon={<HugeiconsIcon icon={SentIcon} />}
            onClick={() => onSendDraft(text)}
            data-testid="card-send"
          >
            Send message
          </Button>
        </div>
      )}
    </div>
  );
};

export const WebsiteHeroCard: React.FC<{
  site: SiteReference;
  onOpenSite: (projectId: string) => void;
}> = ({ site, onOpenSite }) => {
  if (!site || typeof site !== 'object' || !site.projectId) return null;
  return (
  <div
    onClick={() => onOpenSite(site.projectId)}
    onKeyDown={(e) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onOpenSite(site.projectId);
      }
    }}
    role="button"
    tabIndex={0}
    aria-label={`Open page ${site.title || 'Untitled Page'}`}
    className="mt-1.5 w-full max-w-[460px] cursor-pointer overflow-hidden rounded-[22px] border border-[var(--stroke-primary)] surface-panel transition-opacity hover:opacity-95"
    data-testid="website-hero-card"
  >
    <div
      className="relative flex h-36 w-full flex-col justify-between bg-[var(--cell-bg)] p-4"
      data-testid="website-hero"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate rounded-full bg-[var(--fill-tertiary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]" title={site.subtitle || 'Page built by Mark'}>
          {site.subtitle || 'Page built by Mark'}
        </span>
        {typeof site.commentsCount === 'number' && site.commentsCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--fill-tertiary)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
            <HugeiconsIcon icon={Message01Icon} className="size-3" />
            {site.commentsCount}
          </span>
        )}
      </div>
      <div className="truncate text-[19px] font-medium tracking-tight text-[var(--text-primary)]" title={site.title || 'Untitled Page'}>
        {site.title || 'Untitled Page'}
      </div>
    </div>

    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--text-secondary)]" title={`/site/${site.projectId}`}>
        /site/{site.projectId}
      </span>
      <Button
        type="button"
        size="sm"
        material="tinted"
        tabIndex={-1}
        className="min-h-11 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
        icon={<HugeiconsIcon icon={ArrowUpRight01Icon} size={14} />}
        iconPosition="end"
        onClick={(e) => {
          e.stopPropagation();
          onOpenSite(site.projectId);
        }}
        data-testid="website-open"
      >
        Open page
      </Button>
    </div>
  </div>
  );
};

export const SiteCommentsCard: React.FC<{
  projectId: string;
  threads: SiteCommentThread[];
  onOpenSite: (projectId: string) => void;
}> = ({ projectId, threads, onOpenSite }) => {
  const items = (Array.isArray(threads) ? threads : []).filter((t) => t && typeof t === 'object' && (t.text || t.author));
  if (!projectId || items.length === 0) return null;
  return (
  <div
    className="mt-1.5 w-full max-w-[440px] rounded-[20px] border border-[var(--stroke-primary)] surface-panel p-4"
    data-testid="site-comments-card"
  >
    <div className="flex items-center justify-between gap-2 mb-2">
      <span className="min-w-0 truncate text-[13px] font-medium text-[var(--text-primary)]">
        {items.length} {items.length === 1 ? 'Page Comment' : 'Page Comments'}
      </span>
      <Button
        type="button"
        size="sm"
        material="clear"
        className="min-h-11 shrink-0"
        onClick={() => onOpenSite(projectId)}
      >
        Open Page
      </Button>
    </div>
    <div className="space-y-2">
      {items.slice(0, 3).map((t, ti) => (
        <div key={t.id || ti} className="min-w-0 rounded-[12px] bg-[var(--cell-bg)] p-2.5 text-[12.5px]">
          <div className="truncate font-medium text-[var(--text-primary)]" title={t.author}>{t.author}</div>
          <div className="mt-0.5 line-clamp-3 [overflow-wrap:anywhere] text-[var(--text-secondary)]">{t.text}</div>
        </div>
      ))}
    </div>
  </div>
  );
};

export const LinkUnfurlCard: React.FC<{ links: LinkUnfurl[] }> = ({ links }) => {
  const items = (Array.isArray(links) ? links : []).filter(
    (l) => l && typeof l === 'object' && typeof l.url === 'string' && /^https?:\/\//i.test(l.url),
  );
  if (items.length === 0) return null;
  return (
  <div className="mt-1.5 flex w-full max-w-[460px] flex-col gap-2">
    {items.map((l, idx) => (
      <a
        key={idx}
        href={l.url}
        target="_blank"
        rel="noreferrer"
        className="block group rounded-[20px] border border-[var(--stroke-primary)] surface-panel overflow-hidden hover:bg-[var(--hover-wash)] transition-colors"
      >
        {l.image && (
          <div className="overflow-hidden border-b border-[var(--stroke-secondary)]">
            <img src={l.image} alt={l.title || ''} className="h-40 w-full min-w-0 object-cover motion-safe:transition-transform motion-safe:duration-200 motion-safe:group-hover:scale-105" />
          </div>
        )}
        <div className="p-3.5">
          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
            {l.favicon ? (
              <img src={l.favicon} alt="" className="size-3.5 shrink-0 rounded-sm" />
            ) : (
              <span className="shrink-0"><MarkGlobeIcon size={14} /></span>
            )}
            <span className="min-w-0 truncate" title={l.siteName || l.domain}>{l.siteName || l.domain}</span>
          </div>
          <div className="mt-1 line-clamp-2 [overflow-wrap:anywhere] text-[14px] font-medium text-[var(--text-primary)] group-hover:underline" title={l.title || l.domain}>
            {l.title || l.domain}
          </div>
          {l.description && (
            <div className="mt-1 line-clamp-2 text-[12.5px] text-[var(--text-secondary)]">{l.description}</div>
          )}
        </div>
      </a>
    ))}
  </div>
  );
};

export const ImagesGalleryCard: React.FC<{ images: { url: string; alt: string; title?: string }[] }> = ({ images }) => {
  const [active, setActive] = useState<{ url: string; alt: string } | null>(null);
  const items = (Array.isArray(images) ? images : []).filter((im) => im && typeof im === 'object' && typeof im.url === 'string' && im.url.trim());
  if (items.length === 0) return null;
  return (
    <>
      <div className="mt-1.5 grid w-full max-w-[460px] grid-cols-2 gap-2">
        {items.map((im, i) => (
          <button
            key={i}
            type="button"
            onClick={() => setActive({ url: im.url, alt: im.alt || im.title || `Image ${i + 1}` })}
            role="button"
            tabIndex={0}
            aria-label={im.alt || im.title || `Preview image ${i + 1}`}
            className={`group w-full cursor-zoom-in overflow-hidden rounded-[16px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-0 text-left ${items.length === 1 ? 'col-span-2' : ''}`}
          >
            <img src={im.url} alt={im.alt || im.title || `Image ${i + 1}`} className="h-40 w-full min-w-0 object-cover motion-safe:transition-transform motion-safe:duration-200 motion-safe:group-hover:scale-105" />
          </button>
        ))}
      </div>
      <Dialog open={Boolean(active)} onOpenChange={(next) => !next && setActive(null)}>
        <DialogContent className="w-[min(92vw,960px)] !max-w-none !p-3">
          <DialogTitle className="sr-only">{active?.alt || 'Image preview'}</DialogTitle>
          <DialogDescription className="sr-only">Full-size generated image</DialogDescription>
          {active && (
            <img src={active.url} alt={active.alt} className="max-h-[82vh] w-full rounded-2xl object-contain" />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
