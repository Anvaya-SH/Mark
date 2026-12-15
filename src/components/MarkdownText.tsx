import React from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * Markdown renderer split into its own async chunk: react-markdown +
 * remark-gfm (micromark/mdast/hast) is ~200K of parse work that the eager
 * shell should not pay before first paint. Imported only through
 * lazyMarkdown.tsx so no eager path pulls it back into the main bundle.
 */
export const MarkdownText: React.FC<{ content: string; components?: Components }> = ({ content, components }) => (
  <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
    {content}
  </ReactMarkdown>
);

export default MarkdownText;