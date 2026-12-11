import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { SiteCommentThread, SiteReference, LinkUnfurl } from '@shared/types';
import {
  Check,
  Copy,
  Edit3,
  ExternalLink,
  FileDown,
  FileText,
  Globe,
  Maximize2,
  MessageSquare,
  Send,
} from 'lucide-react';
import { Squircle } from '../Squircle';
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

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(markdown);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <>
      <Squircle
        radius={24}
        onClick={() => setReaderOpen(true)}
        className="glass-solid modeT group/card mt-1.5 w-full max-w-[424px] min-h-[181px] cursor-pointer p-4 hover:bg-[var(--hover-wash)] transition-colors duration-150 active:scale-[0.985]"
        data-testid="summary-card"
      >
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--fill-tertiary)]">
              <FileText className="h-3.5 w-3.5 text-[var(--text-primary)]" />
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
          <span className="inline-flex h-[28px] w-[28px] items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] opacity-75 group-hover/card:opacity-100 group-hover/card:text-[var(--text-primary)] transition-opacity">
            <Maximize2 className="h-3.5 w-3.5" />
          </span>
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
      </Squircle>

      <HarkReaderOverlay
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        topLabel={docTypeLabel}
        subtitle={origin}
        maxWidthClass="max-w-[720px]"
        testId="summary-reader"
        actions={
          <>
            {onReply && (
              <button
                type="button"
                onClick={() => {
                  setReaderOpen(false);
                  onReply();
                }}
                aria-label="Reply to summary"
                className="glass-regular modeT press-scale hover-wash flex h-[48px] items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-4 text-[12.5px] font-medium text-[var(--text-primary)] cursor-pointer"
              >
                <MessageSquare className="h-[16px] w-[16px]" />
                <span>Reply</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleCopy}
              aria-label={copied ? 'Copied' : 'Copy markdown'}
              className="glass-regular modeT press-scale hover-wash flex h-[48px] w-[48px] items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)] cursor-pointer"
            >
              {copied ? <Check className="h-[18px] w-[18px] text-[var(--system-green)]" /> : <Copy className="h-[18px] w-[18px]" />}
            </button>
            <a
              href={`/api/messages/${encodeURIComponent(messageId)}/pdf`}
              target="_blank"
              rel="noreferrer"
              aria-label="Export PDF"
              className="glass-regular modeT press-scale hover-wash flex h-[48px] w-[48px] items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)]"
            >
              <FileDown className="h-[18px] w-[18px]" />
            </a>
          </>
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
    <Squircle radius={22} className="glass-solid modeT mt-1.5 w-full max-w-[520px] p-4" data-testid="text-template-card">
      <div className="mb-2.5 flex items-center justify-between">
        <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">{title || 'Message Draft'}</span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setEditing((e) => !e)}
            data-testid="card-edit"
            className="inline-flex items-center gap-1 rounded-full bg-[var(--fill-tertiary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
          >
            <Edit3 className="h-3 w-3" />
            <span>{editing ? 'Done' : 'Edit'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              navigator.clipboard.writeText(text);
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            }}
            className="inline-flex items-center gap-1 rounded-full bg-[var(--fill-tertiary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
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
          <button
            type="button"
            onClick={() => onSendDraft(text)}
            data-testid="card-send"
            className="inline-flex items-center gap-1.5 rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] hover:opacity-90 cursor-pointer"
          >
            <Send className="h-3 w-3" />
            <span>Send message</span>
          </button>
        </div>
      )}
    </Squircle>
  );
};

export const WebsiteHeroCard: React.FC<{
  site: SiteReference;
  onOpenSite: (projectId: string) => void;
}> = ({ site, onOpenSite }) => {
  return (
    <Squircle
      radius={22}
      className="glass-solid modeT mt-1.5 w-full max-w-[460px] overflow-hidden cursor-pointer hover:opacity-95 transition-opacity"
      onClick={() => onOpenSite(site.projectId)}
      data-testid="website-hero-card"
    >
      <div
        className="relative h-36 w-full bg-gradient-to-br from-slate-800 via-indigo-950 to-zinc-900 p-4 flex flex-col justify-between"
        data-testid="website-hero"
      >
        <div className="flex items-center justify-between">
          <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-[11px] font-medium text-white/90 backdrop-blur">
            {site.subtitle || 'Page built by Lark'}
          </span>
          {typeof site.commentsCount === 'number' && site.commentsCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 text-[11px] text-white/85">
              <MessageSquare className="h-3 w-3" />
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
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenSite(site.projectId);
          }}
          data-testid="website-open"
          className="inline-flex items-center gap-1.5 rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
        >
          <span>Open page</span>
          <ExternalLink className="h-3 w-3" />
        </button>
      </div>
    </Squircle>
  );
};

export const SiteCommentsCard: React.FC<{
  projectId: string;
  threads: SiteCommentThread[];
  onOpenSite: (projectId: string) => void;
}> = ({ projectId, threads, onOpenSite }) => (
  <Squircle radius={20} className="glass-solid modeT mt-1.5 w-full max-w-[440px] p-4" data-testid="site-comments-card">
    <div className="flex items-center justify-between mb-2">
      <span className="text-[13px] font-medium text-[var(--text-primary)]">
        {threads.length} {threads.length === 1 ? 'Page Comment' : 'Page Comments'}
      </span>
      <button
        type="button"
        onClick={() => onOpenSite(projectId)}
        className="text-[12px] font-medium text-[var(--color-info)] hover:underline cursor-pointer"
      >
        Open Page
      </button>
    </div>
    <div className="space-y-2">
      {threads.slice(0, 3).map((t) => (
        <div key={t.id} className="rounded-[12px] bg-[var(--cell-bg)] p-2.5 text-[12.5px]">
          <div className="font-medium text-[var(--text-primary)]">{t.author}</div>
          <div className="text-[var(--text-secondary)] mt-0.5">{t.text}</div>
        </div>
      ))}
    </div>
  </Squircle>
);

export const LinkUnfurlCard: React.FC<{ links: LinkUnfurl[] }> = ({ links }) => (
  <div className="mt-1.5 flex flex-col gap-2 w-full max-w-[460px]">
    {links.map((l, idx) => (
      <a key={idx} href={l.url} target="_blank" rel="noreferrer" className="block group">
        <Squircle radius={20} className="glass-solid modeT overflow-hidden hover:bg-[var(--hover-wash)] transition-colors">
          {l.image && (
            <img src={l.image} alt="" className="h-40 w-full object-cover border-b border-[var(--stroke-secondary)]" />
          )}
          <div className="p-3.5">
            <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
              {l.favicon ? (
                <img src={l.favicon} alt="" className="h-3.5 w-3.5 rounded-sm" />
              ) : (
                <Globe className="h-3.5 w-3.5" />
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
        </Squircle>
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
          <button
            key={i}
            type="button"
            onClick={() => setActive(im.url)}
            className="overflow-hidden rounded-[16px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] cursor-zoom-in"
          >
            <img src={im.url} alt={im.alt} className="h-40 w-full object-cover" />
          </button>
        ))}
      </div>
      {active && (
        <div
          onClick={() => setActive(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 backdrop-blur-md cursor-zoom-out"
        >
          <img src={active} alt="" className="max-h-[85vh] max-w-[90vw] rounded-2xl object-contain shadow-2xl" />
        </div>
      )}
    </>
  );
};
