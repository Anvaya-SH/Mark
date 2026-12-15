import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, MemoryItem } from '../shared/types.ts';
import { deleteHomeCard, getHomeCards } from '../server/db.ts';
import { considerHomeFollowUp } from '../server/panelFollowUp.ts';
import { updateHomePanelLive } from '../server/homePanels.ts';
import { panelIconPath, validPanelPath } from '../shared/panelIcon.ts';

const reply: ChatMessage = {
  id: 'reply', conversationId: 'plan', role: 'assistant', createdAt: new Date().toISOString(),
  content: '- Reserve van\n- Pack boxes',
};
const drawing = 'M3 4h18v16H3ZM3 9h18';

describe('Home follow-ups', () => {
  it('passes only outstanding card steps and skips explicit panel requests', async () => {
    const decide = vi.fn(async (_prompt: string) => 'null');
    const message: ChatMessage = { ...reply, content: 'Here is the plan.', presentation: {
      kind: 'action_items', actionItems: [
        { id: 'a', title: 'Collect keys', done: true },
        { id: 'b', title: 'Reserve truck', done: false },
      ],
    } };
    await considerHomeFollowUp('Make a panel', message, [], decide);
    await considerHomeFollowUp('Plan my move', message, [], decide);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0]).toContain('Reserve truck');
    expect(decide.mock.calls[0][0]).not.toContain('Collect keys');
  });

  it('pins a task once across simultaneous decisions and respects dismissal', async () => {
    const decide = async () => JSON.stringify({ title: 'Moving', items: ['Reserve van', 'Pack boxes'], iconPath: drawing });
    const run = () => considerHomeFollowUp('Plan my move', reply, [], decide);
    await Promise.all([run(), run()]);
    const matches = () => getHomeCards().filter(c => c.messageId === reply.id);
    expect(matches()).toHaveLength(1);
    const card = matches()[0];
    expect(card.presentation?.header.iconPath).toBe(drawing);
    expect(card.presentation?.widgetState?.items).toHaveLength(2);
    const path = panelIconPath('Birthday');
    expect(updateHomePanelLive({ panelId: card.id, iconPath: path }).card?.presentation?.header.iconPath).toBe(path);
    deleteHomeCard(card.id);
    await run();
    expect(matches()).toHaveLength(0);
  });

  it('uses accepted goals and rejects invented targets and SVG markup', async () => {
    const memory: MemoryItem = { id: 'reading', status: 'accepted', kind: 'goal', scope: 'personal',
      content: 'Read 20 books', createdAt: reply.createdAt, source: 'manual' };
    const decide = vi.fn(async () => JSON.stringify({ title: 'Books', goal: 20, unit: 'books', iconPath: '<svg onload="x"/>' }));
    const run = (m: MemoryItem) => considerHomeFollowUp('Starting my reading challenge', { ...reply, content: 'Start small.' }, [m], decide);
    await run({ ...memory, status: 'rejected' });
    expect(decide).not.toHaveBeenCalled();
    await run({ ...memory, content: 'Read 10 books' });
    expect(getHomeCards().some(c => c.messageId === reply.id)).toBe(false);
    await run(memory);
    const card = getHomeCards().find(c => c.messageId === reply.id)!;
    expect(card.presentation?.widgetState?.goal).toBe(20);
    expect(card.presentation?.header.iconPath).toBeUndefined();
    expect(validPanelPath('M1 2L3 4" onload="alert(1)')).toBeUndefined();
    deleteHomeCard(card.id);
  });
});
