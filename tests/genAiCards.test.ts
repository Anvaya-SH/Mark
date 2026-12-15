import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseMaybeCardResponse } from '../server/agent.ts';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

const NEW_KINDS = [
  'quiz', 'itinerary', 'pros_cons', 'faq', 'kanban', 'steps', 'countdown',
  'poll', 'rating', 'form', 'places', 'playlist', 'video', 'diff', 'quote', 'outline',
] as const;

function cardJson(presentation: unknown): string {
  return ['```mark-card', JSON.stringify({ content: 'Here you go.', presentation }), '```'].join('\n');
}

describe('GenAI card kinds (16 new generative types)', () => {
  it('registers every new kind in shared types, dispatcher, and parser aliases', () => {
    const types = read('shared/types.ts');
    const dispatcher = read('src/components/cards/MessageCardDispatcher.tsx');
    const agent = read('server/agent.ts');
    for (const kind of NEW_KINDS) {
      expect(types).toContain(`'${kind}'`);
      expect(dispatcher).toContain(`case '${kind}':`);
      expect(agent).toContain(`${kind}: '${kind}'`);
    }
  });

  it('parses LLM mark-card payloads for the new kinds without dropping them to text', () => {
    const quiz = parseMaybeCardResponse(cardJson({
      kind: 'quiz',
      quiz: { title: 'Photosynthesis', questions: [{ question: 'Q?', options: ['a', 'b'], answer: 0 }] },
    }));
    expect(quiz.presentation?.kind).toBe('quiz');
    expect(quiz.presentation?.quiz?.questions).toHaveLength(1);

    const itinerary = parseMaybeCardResponse(cardJson({
      kind: 'travel_plan',
      itinerary: { destination: 'Kyoto', days: [{ day: 'Day 1', items: [{ time: '09:00', title: 'Fushimi Inari' }] }] },
    }));
    expect(itinerary.presentation?.kind).toBe('itinerary');

    const prosCons = parseMaybeCardResponse(cardJson({
      kind: 'pros_cons',
      prosCons: { pros: ['fast'], cons: ['pricey'], verdict: 'Worth it' },
    }));
    expect(prosCons.presentation?.kind).toBe('pros_cons');
    expect(prosCons.presentation?.prosCons?.verdict).toBe('Worth it');
  });

  it('teaches question-asking via choices instead of guessing, in node + python guidance', () => {
    const agent = read('server/agent.ts');
    expect(agent).toContain('Question asking:');
    expect(agent).toContain('do NOT guess');
    const py = read('backend/mark_api.py');
    expect(py).toContain('Question asking:');
    expect(py).toContain('"quiz"');
    expect(py).toContain('"itinerary"');
  });

  it('ships interactive GenAiCards components with stable testids', () => {
    const cards = read('src/components/cards/GenAiCards.tsx');
    for (const id of [
      'quiz-card', 'itinerary-card', 'pros-cons-card', 'faq-card', 'kanban-card', 'steps-card',
      'countdown-card', 'poll-card', 'rating-card', 'form-card', 'places-card', 'playlist-card',
      'video-card', 'diff-card', 'quote-card', 'outline-card',
    ]) {
      expect(cards).toContain(id);
    }
  });
});