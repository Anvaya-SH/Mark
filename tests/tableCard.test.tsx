import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TableCard } from '../src/components/cards/DataCards';

describe('chat table rendering', () => {
  it('only renders the visible rows in a folded preview', () => {
    const rows = Array.from({ length: 100 }, (_, i) => [`Row ${i + 1}`, String(i)]);
    const html = renderToStaticMarkup(<TableCard table={{ headers: ['Name', 'Value'], rows }} />);
    expect((html.match(/data-kind="text"/g) || [])).toHaveLength(14);
    expect(html).toContain('Row 7');
    expect(html).not.toContain('Row 8');
    expect(html).toContain('100 rows');
  });

  it('keeps rows aligned to the number of headers', () => {
    const html = renderToStaticMarkup(<TableCard table={{ headers: ['A', 'B'], rows: [['one'], ['two', 'three', 'extra']] }} />);
    expect((html.match(/data-kind="text"/g) || [])).toHaveLength(4);
    expect(html).toContain('three');
    expect(html).not.toContain('extra');
  });
});
