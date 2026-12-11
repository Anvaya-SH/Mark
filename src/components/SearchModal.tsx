import React, { useCallback, useMemo, useRef } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Folder01Icon, Link01Icon, Message01Icon } from '@hugeicons/core-free-icons';
import type { ChatMessage, ProjectItem } from '@shared/types';
import { api } from '../lib/api';
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from './liquid-glass/glass-dialog';
import { GlassSearch, type GlassSearchItem, type GlassSearchLayer } from './liquid-glass/glass-search';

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

  const layers = useMemo<GlassSearchLayer[]>(
    () => [
      {
        value: 'messages',
        label: 'Messages',
        icon: <HugeiconsIcon icon={Message01Icon} />,
        search: async (query, signal) => {
          const res = await runSearch(query);
          if (signal.aborted) return [];
          const items: GlassSearchItem[] = [];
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
              description: p.description || 'Lark project',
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
    <GlassDialog open={open} onOpenChange={(next) => !next && onClose()}>
      <GlassDialogContent
        className="w-[min(620px,calc(100vw-2rem))] !max-w-[620px] !p-3 overflow-visible"
        data-testid="search-modal"
      >
        <GlassDialogTitle className="sr-only">Search Lark</GlassDialogTitle>
        <GlassDialogDescription className="sr-only">
          Search across messages, projects, and captured links.
        </GlassDialogDescription>

        <GlassSearch
          arrive
          label="Search Lark"
          placeholder="Search messages, projects, and links…"
          layers={layers}
          layersAfter={600}
          className="w-full"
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
            onClose();
          }}
        />
      </GlassDialogContent>
    </GlassDialog>
  );
};
