import React, { Suspense } from 'react';
import type { Components } from 'react-markdown';

/**
 * Lazy entry for MarkdownText (see MarkdownText.tsx). This module must not
 * statically import react-markdown — that would defeat the split. The
 * Suspense fallback renders the raw text preserving line breaks, so a slow
 * chunk shows readable text instead of a blank bubble; ChatView preloads
 * the chunk on mount so in practice the swap happens before messages paint.
 */
const LazyMarkdownText = React.lazy(() =>
  import('./MarkdownText').then((m) => ({ default: m.MarkdownText })),
);

export function preloadMarkdown(): void {
  void import('./MarkdownText');
}

export const MarkdownWithFallback: React.FC<{ content: string; components?: Components }> = ({ content, components }) => (
  <Suspense fallback={<span className="whitespace-pre-wrap">{content}</span>}>
    <LazyMarkdownText content={content} components={components} />
  </Suspense>
);