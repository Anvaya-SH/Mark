import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { SiteCommentThread, SiteReference, LinkUnfurl } from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowUpRight01Icon,
  Copy01Icon,
  Download01Icon,
  Edit02Icon,
  File01Icon,
  Globe02Icon,
  MailReply01Icon,
  Maximize01Icon,
  Message01Icon,
  SentIcon,
  Tick01Icon,
} from '@hugeicons/core-free-icons';
import { GlassButton } from '../liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem } from '../liquid-glass/glass-button-group';
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from '../liquid-glass/glass-dialog';
import { HarkReaderOverlay } from './HarkReaderOverlay';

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
        className="group/card mt-1.5 w-full max-w-[424px] min-h-[181px] cursor-pointer rounded-[24px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-4 backdrop-blur-xl hover:bg-[var(--hover-wash)] transition-colors duration-150"
        data-testid="summary-card"
      >
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-[var(--fill-tertiary)]">
              <HugeiconsIcon icon={File01Icon} className="size-3.5 text-[var(--text-primary)]" />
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
          <GlassButton
            type="button"
            size="sm"
            material="clear"
            className="w-8 !px-0 shrink-0"
            onClick={(e) => {
              e.stopPropagation();
              setReaderOpen(true);
            }}
            aria-label="Open summary reader"
            icon={<HugeiconsIcon icon={Maximize01Icon} />}
          />
        </div>

        <div
          className={`rfqo3s2 relative max-h-[108px] overflow-hidden rounded-[14px] bg-[var(--cell-bg)] border border-[var(--stroke-secondary)] px-3.5 py-2.5 text-[13px] leading-[18.5px] tracking-[-0.01em] text-[var(--text-primary)] ${
            markdown.length > 220 ? 'card-fold-mask' : ''
          }`}
          data-testid="summary-preview"
        >
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{markdown}</ReactMarkdown>
          {markdown.length > 220 && (
            <div
              data-feather-blur=""
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[36px]"
            />
          )}
        </div>
      </div>

      <HarkReaderOverlay
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        topLabel={docTypeLabel}
        subtitle={origin}
        maxWidthClass="max-w-[720px]"
        testId="summary-reader"
        actions={
          <GlassButtonGroup size="lg" material="clear" aria-label="Summary actions">
            {onReply && (
              <GlassButtonGroupItem
                onClick={() => {
                  setReaderOpen(false);
                  onReply();
                }}
                aria-label="Reply to summary"
              >
                <HugeiconsIcon icon={MailReply01Icon} />
                <span>Reply</span>
              </GlassButtonGroupItem>
            )}
            <GlassButtonGroupItem
              onClick={handleCopy}
              aria-label={copied ? 'Copied' : 'Copy markdown'}
            >
              <HugeiconsIcon icon={copied ? Tick01Icon : Copy01Icon} />
            </GlassButtonGroupItem>
            <GlassButtonGroupItem asChild aria-label="Export PDF">
              <a href={`/api/messages/${encodeURIComponent(messageId)}/pdf`} target="_blank" rel="noreferrer">
                <HugeiconsIcon icon={Download01Icon} />
              </a>
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        }
      >
        <div className="lark-scroll overflow-y-auto px-8 pt-10 pb-9 text-[var(--text-primary)]">
          <h1
            className="mb-5 text-[36px] leading-[1.15] font-normal tracking-[-0.015em] text-[var(--text-primary)]"
            style={{ fontFamily: 'var(--font-serif)' }}
          >
            {title || 'Summary'}
          </h1>
          <div className="hark-prose prose prose-sm max-w-none space-y-3 text-[15px] leading-[1.6] tracking-[-0.012em] text-[var(--text-primary)] [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-[15.5px] [&_h2]:font-semibold [&_li]:my-1">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{markdown}</ReactMarkdown>
          </div>
        </div>
      </HarkReaderOverlay>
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

  return (
    <div
      className="mt-1.5 w-full max-w-[520px] rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-4 backdrop-blur-xl"
      data-testid="text-template-card"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">{title || 'Message Draft'}</span>
        <GlassButtonGroup size="sm" material="clear" aria-label="Draft actions">
          <GlassButtonGroupItem onClick={() => setEditing((e) => !e)} data-testid="card-edit">
            <HugeiconsIcon icon={Edit02Icon} />
            <span>{editing ? 'Done' : 'Edit'}</span>
          </GlassButtonGroupItem>
          <GlassButtonGroupItem
            onClick={() => {
              navigator.clipboard.writeText(text);
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            }}
          >
            <HugeiconsIcon icon={copied ? Tick01Icon : Copy01Icon} />
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </GlassButtonGroupItem>
        </GlassButtonGroup>
      </div>

      {editing ? (
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={7}
          className="lark-scroll w-full rounded-[14px] bg-[var(--fill-tertiary)] p-3 text-[13.5px] leading-relaxed text-[var(--text-primary)] focus:outline-none border border-[var(--stroke-primary)]"
        />
      ) : (
        <pre
          data-testid="text-template-body"
          className="whitespace-pre-wrap font-sans text-[13.5px] leading-relaxed text-[var(--text-primary)]"
        >
          {text}
        </pre>
      )}

      {onSendDraft && (
        <div className="mt-3 flex justify-end border-t border-[var(--stroke-secondary)] pt-2.5">
          <GlassButton
            type="button"
            size="sm"
            material="tinted"
            className="bg-[#3291FF] text-white"
            icon={<HugeiconsIcon icon={SentIcon} />}
            onClick={() => onSendDraft(text)}
            data-testid="card-send"
          >
            Send message
          </GlassButton>
        </div>
      )}
    </div>
  );
};

export const WebsiteHeroCard: React.FC<{
  site: SiteReference;
  onOpenSite: (projectId: string) => void;
}> = ({ site, onOpenSite }) => (
  <div
    onClick={() => onOpenSite(site.projectId)}
    className="mt-1.5 w-full max-w-[460px] cursor-pointer overflow-hidden rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] backdrop-blur-xl transition-opacity hover:opacity-95"
    data-testid="website-hero-card"
  >
    <div
      className="relative h-36 w-full bg-gradient-to-br from-slate-800 via-indigo-950 to-zinc-900 p-4 flex flex-col justify-between"
      data-testid="website-hero"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-[11px] font-medium text-white/90 backdrop-blur">
          {site.subtitle || 'Page built by Lark'}
        </span>
        {typeof site.commentsCount === 'number' && site.commentsCount > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 text-[11px] text-white/85">
            <HugeiconsIcon icon={Message01Icon} className="size-3" />
            {site.commentsCount}
          </span>
        )}
      </div>
      <div className="text-[19px] font-medium tracking-tight text-white truncate">
        {site.title || 'Untitled Page'}
      </div>
    </div>

    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <span className="truncate text-[12.5px] text-[var(--text-secondary)]">
        /site/{site.projectId}
      </span>
      <GlassButton
        type="button"
        size="sm"
        material="tinted"
        className="bg-[#3291FF] text-white"
        icon={<HugeiconsIcon icon={ArrowUpRight01Icon} />}
        iconPosition="end"
        onClick={(e) => {
          e.stopPropagation();
          onOpenSite(site.projectId);
        }}
        data-testid="website-open"
      >
        Open page
      </GlassButton>
    </div>
  </div>
);

export const SiteCommentsCard: React.FC<{
  projectId: string;
  threads: SiteCommentThread[];
  onOpenSite: (projectId: string) => void;
}> = ({ projectId, threads, onOpenSite }) => (
  <div
    className="mt-1.5 w-full max-w-[440px] rounded-[20px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-4 backdrop-blur-xl"
    data-testid="site-comments-card"
  >
    <div className="flex items-center justify-between gap-2 mb-2">
      <span className="text-[13px] font-medium text-[var(--text-primary)]">
        {threads.length} {threads.length === 1 ? 'Page Comment' : 'Page Comments'}
      </span>
      <GlassButton
        type="button"
        size="sm"
        material="clear"
        onClick={() => onOpenSite(projectId)}
      >
        Open Page
      </GlassButton>
    </div>
    <div className="space-y-2">
      {threads.slice(0, 3).map((t) => (
        <div key={t.id} className="rounded-[12px] bg-[var(--cell-bg)] p-2.5 text-[12.5px]">
          <div className="font-medium text-[var(--text-primary)]">{t.author}</div>
          <div className="text-[var(--text-secondary)] mt-0.5">{t.text}</div>
        </div>
      ))}
    </div>
  </div>
);

export const LinkUnfurlCard: React.FC<{ links: LinkUnfurl[] }> = ({ links }) => (
  <div className="mt-1.5 flex flex-col gap-2 w-full max-w-[460px]">
    {links.map((l, idx) => (
      <a
        key={idx}
        href={l.url}
        target="_blank"
        rel="noreferrer"
        className="block group rounded-[20px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] overflow-hidden backdrop-blur-xl hover:bg-[var(--hover-wash)] transition-colors"
      >
        {l.image && (
          <img src={l.image} alt="" className="h-40 w-full object-cover border-b border-[var(--stroke-secondary)]" />
        )}
        <div className="p-3.5">
          <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
            {l.favicon ? (
              <img src={l.favicon} alt="" className="size-3.5 rounded-sm" />
            ) : (
              <HugeiconsIcon icon={Globe02Icon} className="size-3.5" />
            )}
            <span className="truncate">{l.siteName || l.domain}</span>
          </div>
          <div className="mt-1 text-[14px] font-medium text-[var(--text-primary)] group-hover:underline">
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

export const ImagesGalleryCard: React.FC<{ images: { url: string; alt: string; title?: string }[] }> = ({ images }) => {
  const [active, setActive] = useState<string | null>(null);
  return (
    <>
      <div className="mt-1.5 grid grid-cols-2 gap-2 max-w-[460px]">
        {images.map((im, i) => (
          <div
            key={i}
            onClick={() => setActive(im.url)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setActive(im.url);
              }
            }}
            aria-label={im.alt || `Preview image ${i + 1}`}
            className="overflow-hidden rounded-[16px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] cursor-zoom-in"
          >
            <img src={im.url} alt={im.alt} className="h-40 w-full object-cover" />
          </div>
        ))}
      </div>
      <GlassDialog open={Boolean(active)} onOpenChange={(next) => !next && setActive(null)}>
        <GlassDialogContent className="w-[min(92vw,960px)] !max-w-none !p-3">
          <GlassDialogTitle className="sr-only">Image preview</GlassDialogTitle>
          <GlassDialogDescription className="sr-only">Full-size generated image</GlassDialogDescription>
          {active && (
            <img src={active} alt="" className="max-h-[82vh] w-full rounded-2xl object-contain" />
          )}
        </GlassDialogContent>
      </GlassDialog>
    </>
  );
};
