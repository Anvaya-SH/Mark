// capabilitiesHandoffPolish — Slice A36 (capabilities + handoff honesty).
// Run: MARK_DB_PATH=:memory: npx vitest run tests/capabilitiesHandoffPolish.test.ts
// (db.ts opens MARK_DB_PATH at import; :memory: keeps this off data/mark.db.)
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLifecycleService,
  eraseAllUserData,
  PartialErasureError,
  type LifecycleError,
} from '../server/conversationLifecycle.ts';
import {
  createMailDraft,
  dispatchMailMessage,
  endMarkCall,
  initiateMarkCall,
  runMemoryDream,
  runWideResearch,
} from '../server/markCapabilities.ts';
import { executeHandoffBatch, executeParallelHandoff, parseSpecialtyStep } from '../server/handoff.ts';
import { guardMarkPage, markPagePaused, resumeMarkPage } from '../server/markHandoff.ts';
import {
  getMemories,
  getPhoneCall,
  listApprovalRequests,
  listMailMessages,
  saveMemory,
  saveSpecialty,
} from '../server/db.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------- wide research
describe('runWideResearch honesty', () => {
  it('links a real source with its real hostname (never "verified")', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({
        title: 'TypeScript',
        extract: 'TypeScript is a strongly typed programming language.',
        content_urls: { desktop: { page: 'https://example.com/typescript' } },
      }),
    }));
    const result = await runWideResearch('TypeScript', ['TypeScript']);
    expect(result.results).toHaveLength(1);
    const [r] = result.results;
    expect(r?.status).toBe('ok');
    expect(r?.domain).toBe('example.com');
    expect(r?.url).toBe('https://example.com/typescript');
    expect(r?.keyPoints).toContain('Live source linked');
    expect(r?.keyPoints.join(' ')).not.toMatch(/verified/i);
    const row = (result.presentation.table?.rows?.[0] ?? []) as string[];
    expect(row[3]).toBe('Linked (example.com)');
    expect(row[4]).toBe('Source linked');
  });

  it('marks a topic with no live source as fallback with an honest summary', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, json: async () => ({}) }));
    const result = await runWideResearch('Obscure Topic', ['Obscure Topic']);
    const [r] = result.results;
    expect(r?.status).toBe('fallback');
    expect(r?.url).toBeUndefined();
    expect(r?.domain).toBeUndefined();
    expect(r?.summary).toBe('No live source returned for "Obscure Topic".');
    expect(r?.summary).not.toContain('Live research synthesis prepared');
    const row = (result.presentation.table?.rows?.[0] ?? []) as string[];
    expect(row[3]).toBe('No live source');
    expect(row[4]).toBe('Fallback');
  });

  it('returns no topics for an empty query instead of inventing one', async () => {
    const result = await runWideResearch('', undefined);
    expect(result.topics).toEqual([]);
    expect(result.results).toEqual([]);
    expect(result.presentation.table?.rows).toEqual([]);
  });
});

// ---------------------------------------------------------------- memory dream
describe('runMemoryDream dedupe', () => {
  it('never re-proposes a candidate whose source was already rejected', () => {
    saveSpecialty({
      id: 'spec-dream-polish',
      name: 'Dream Polish Spec',
      description: 'seeded for A36',
      steps: ['{\"type\":\"extract\"}'],
    });
    saveMemory({
      id: 'mem-dream-rejected-spec',
      content: 'User already rejected this specialties proposal.',
      scope: 'preferences',
      status: 'rejected',
      source: 'Memory Dream · Specialties',
      sourceType: 'daily-digest',
      extractedDate: '2026-12-01',
      createdAt: '2026-12-01T00:00:00.000Z',
    });

    runMemoryDream();
    runMemoryDream();

    const fromSource = getMemories().filter((m) => m.source === 'Memory Dream · Specialties');
    expect(fromSource).toHaveLength(1);
    expect(fromSource[0]?.id).toBe('mem-dream-rejected-spec');
  });
});

// ---------------------------------------------------------------- phone calls
describe('phone call records', () => {
  it('does not claim a live connection when no telephony transport exists', () => {
    const call = initiateMarkCall({
      targetName: 'Blue Bottle',
      phoneNumber: '+1-555-0100',
      purpose: 'Confirm order pickup',
    });
    expect(call.status).toBe('ringing');
    const text = call.transcript.map((t) => t.text).join(' ');
    expect(text).toContain('Call record created for Blue Bottle');
    expect(text).toMatch(/no telephony transport is configured/i);
    expect(text).toMatch(/no call was placed/i);
    expect(text).not.toMatch(/connected live voice/i);
  });

  it('ends idempotently: no duplicate transcript lines, endedAt frozen', () => {
    const call = initiateMarkCall({ targetName: 'Bakery', purpose: 'Ask hours' });
    const ended = endMarkCall(call.id, 'Spoke outside Mark');
    expect(ended?.status).toBe('ended');
    const again = endMarkCall(call.id, 'second close attempt');
    expect(again?.endedAt).toBe(ended?.endedAt);
    expect(again?.transcript).toHaveLength(ended?.transcript.length ?? -1);
    expect(getPhoneCall(call.id)?.transcript.map((t) => t.text)).not.toContain('second close attempt');
    expect(ended?.transcript.at(-1)?.text).toBe('Spoke outside Mark');
  });

  it('uses an honest default closing note', () => {
    const call = initiateMarkCall({ targetName: 'Cafe', purpose: 'Reserve table' });
    const ended = endMarkCall(call.id);
    expect(ended?.transcript.at(-1)?.text).toBe('Call record ended.');
  });

  it('rejects an empty purpose', () => {
    expect(() => initiateMarkCall({ targetName: 'X', purpose: '  ' })).toThrow(/purpose is required/);
  });
});

// ---------------------------------------------------------------- mail
describe('mail dispatch', () => {
  it('dispatches a draft once and refuses a second dispatch', () => {
    const draft = createMailDraft({
      to: ['team@example.com'],
      subject: 'Hi', body: 'body',
    });
    const sent = dispatchMailMessage({}, draft);
    expect(sent.status).toBe('dispatched');
    expect(sent.sentAt).toBeGreaterThan(0);

    const stored = listMailMessages(100).find((m) => m.id === draft.id) ?? null;
    expect(() => dispatchMailMessage({}, stored)).toThrow(/already been dispatched/);
  });

  it('honours explicit recipients on send instead of silently keeping the draft ones', () => {
    const draft = createMailDraft({
      to: ['old@example.com'],
      subject: 'Redirect', body: 'body',
    });
    const sent = dispatchMailMessage({ to: ['new@example.com'] }, draft);
    expect(sent.to).toEqual(['new@example.com']);
  });

  it('rejects drafts with no valid recipients', () => {
    expect(() => createMailDraft({ to: ['  '], subject: 'x', body: 'y' })).toThrow(
      /valid email recipient/,
    );
    expect(() => createMailDraft({ to: ['not-an-email'], subject: 'x', body: 'y' })).toThrow(
      /valid email recipient/,
    );
  });
});

// ---------------------------------------------------------------- specialty steps
describe('parseSpecialtyStep', () => {
  it('passes typed actions and JSON-string actions through', () => {
    expect(parseSpecialtyStep({ type: 'click', selector: '#pay' })).toEqual({
      type: 'click', selector: '#pay',
    });
    expect(parseSpecialtyStep('{"type":"wait","ms":250}')).toEqual({ type: 'wait', ms: 250 });
  });

  it('parses wait durations with units', () => {
    expect(parseSpecialtyStep('wait 250ms')).toMatchObject({ type: 'wait', ms: 250 });
    expect(parseSpecialtyStep('wait 2 seconds')).toMatchObject({ type: 'wait', ms: 2000 });
    expect(parseSpecialtyStep('wait 1 minute')).toMatchObject({ type: 'wait', ms: 60_000 });
    expect(parseSpecialtyStep('wait 500')).toMatchObject({ type: 'wait', ms: 500 });
  });

  it('parses scroll direction/amount and bare URLs', () => {
    expect(parseSpecialtyStep('scroll up 300')).toMatchObject({ type: 'scroll', deltaY: -300 });
    expect(parseSpecialtyStep('scroll')).toMatchObject({ type: 'scroll', deltaY: 450 });
    expect(parseSpecialtyStep('https://example.com/page')).toMatchObject({
      type: 'navigate', url: 'https://example.com/page',
    });
  });

  it('parses selector-token clicks', () => {
    expect(parseSpecialtyStep('click #pay')).toMatchObject({ type: 'click', selector: '#pay' });
    expect(parseSpecialtyStep('click [data-testid=submit]')).toMatchObject({
      type: 'click', selector: '[data-testid=submit]',
    });
  });

  it('throws on unrecognized, empty, and bogus-type steps instead of faking an extract', () => {
    expect(() => parseSpecialtyStep('list_prs')).toThrow(/unrecognized specialty step/);
    expect(() => parseSpecialtyStep('summarize the inbox')).toThrow(/unrecognized specialty step/);
    expect(() => parseSpecialtyStep('   ')).toThrow(/empty/);
    expect(() => parseSpecialtyStep({ type: 'teleport' })).toThrow(/unsupported specialty step type/);
  });

  it('fails a specialty batch loudly (recorded run) instead of reporting ok', async () => {
    saveSpecialty({
      id: 'spec-dream-nl',
      name: 'NL Steps Spec',
      description: 'natural language steps',
      steps: ['list_prs', 'summarize'],
    });
    const res = await executeHandoffBatch({
      goal: 'run NL specialty',
      specialtyId: 'spec-dream-nl',
      actions: [],
    });
    expect(res.ok).toBe(false);
    expect(res.steps).toEqual([]);
    expect(res.error).toMatch(/unrecognized specialty step/);
  });
});

// ---------------------------------------------------------------- handoff gates & parallel
describe('handoff approvals and parallel honesty', () => {
  const pause = (label: string) => ({ type: 'pause_for_approval' as const, label });

  it('reuses one pending approval for identical retry instead of piling up duplicates', async () => {
    const label = 'A36 dedupe gate';
    const first = await executeHandoffBatch({ goal: 'g', actions: [pause(label)] });
    const second = await executeHandoffBatch({ goal: 'g', actions: [pause(label)] });
    expect(first.needsApproval).toBe(true);
    expect(second.approvalId).toBe(first.approvalId);
    const pending = listApprovalRequests('pending').filter((a) => a.title === label);
    expect(pending).toHaveLength(1);
  });

  it('runs distinct parallel pause gates concurrently with distinct approvals', async () => {
    const res = await executeParallelHandoff({
      targets: [
        { name: 'Gate A36 A', actions: [pause('A36 gate A')] },
        { name: 'Gate A36 B', actions: [pause('A36 gate B')] },
      ],
    });
    expect(res.concurrency).toBe(2);
    expect(res.results).toHaveLength(2);
    expect(res.results[0]?.approvalId).not.toBe(res.results[1]?.approvalId);
    expect(res.ok).toBe(false); // both paused for approval — honestly not ok
  });

  it('reports targets beyond the cap as explicit not-run failures', async () => {
    const targets = Array.from({ length: 8 }, (_, i) => ({
      name: `Cap ${i + 1}`,
      actions: [pause(`A36 cap gate ${i + 1}`)],
    }));
    const res = await executeParallelHandoff({ targets });
    expect(res.concurrency).toBe(6);
    expect(res.results).toHaveLength(8);
    expect(res.ok).toBe(false);
    expect(res.results[6]?.error).toMatch(/capped at 6/);
    expect(res.results[6]?.name).toBe('Cap 7');
    expect(res.results[7]?.error).toMatch(/capped at 6/);
  });

  it('returns honestly empty for zero targets', async () => {
    const res = await executeParallelHandoff({ targets: [] });
    expect(res.ok).toBe(false);
    expect(res.concurrency).toBe(0);
    expect(res.results).toEqual([]);
  });
});

// ---------------------------------------------------------------- markHandoff guard
describe('markHandoff page guard', () => {
  const clearEvidence = { title: 'Home', text: 'hello world', visibleFrames: [], visibleWidgets: [] };
  const challengeEvidence = { title: '', text: 'I am not a robot — verify you are human', visibleFrames: [], visibleWidgets: [] };

  function fakePage(getEvidence: () => typeof clearEvidence, opts: { once?: boolean; closed?: boolean } = {}) {
    const listeners: Record<string, () => void> = {};
    const page: Record<string, unknown> = {
      evaluate: async () => getEvidence(),
      isClosed: () => opts.closed ?? false,
    };
    if (opts.once !== false) {
      page.once = (event: string, cb: () => void) => { listeners[event] = cb; };
    }
    return { page: page as never, listeners };
  }

  it('allows a clear page and pauses (never solves) a challenge page until resumed clear', async () => {
    let evidence = { ...challengeEvidence };
    const { page } = fakePage(() => evidence);
    expect((await guardMarkPage(page)).allowed).toBe(false);
    expect(markPagePaused(page)).toBe(true);

    const stillBlocked = await resumeMarkPage(page);
    expect(stillBlocked.allowed).toBe(false);
    expect(markPagePaused(page)).toBe(true);

    evidence = { ...clearEvidence };
    expect((await resumeMarkPage(page)).allowed).toBe(true);
    expect(markPagePaused(page)).toBe(false);
  });

  it('forgets pause state when the page closes', async () => {
    const { page, listeners } = fakePage(() => ({ ...challengeEvidence }));
    await guardMarkPage(page);
    expect(markPagePaused(page)).toBe(true);
    listeners.close?.();
    expect(markPagePaused(page)).toBe(false);
  });

  it('does not throw for page-likes without .once()', async () => {
    const { page } = fakePage(() => ({ ...clearEvidence }), { once: false });
    await expect(guardMarkPage(page)).resolves.toMatchObject({ allowed: true });
  });

  it('fails closed for closed or invalid pages without poisoning shared state', async () => {
    const { page } = fakePage(() => ({ ...clearEvidence }), { closed: true });
    await expect(guardMarkPage(page)).resolves.toMatchObject({
      allowed: false, reason: 'inspection-unavailable',
    });
    expect(markPagePaused(page)).toBe(false);

    await expect(guardMarkPage(null)).resolves.toMatchObject({
      allowed: false, reason: 'inspection-unavailable',
    });
    expect(markPagePaused(null)).toBe(false);
    await expect(resumeMarkPage(undefined)).resolves.toMatchObject({
      allowed: false, reason: 'inspection-unavailable',
    });
  });
});

// ---------------------------------------------------------------- lifecycle
describe('conversationLifecycle correctness', () => {
  it('does not advance the in-memory flag when persistence throws', () => {
    const service = createLifecycleService({
      persistFlag: () => { throw new Error('kv write failed'); },
    });
    expect(() => service.setLifecycleFlag('training_consent', true)).toThrow(/kv write failed/);
    expect(service.getLifecycleFlag('training_consent')).toBe(false);
  });

  it('returns feedback copies callers cannot use to corrupt the store', () => {
    const service = createLifecycleService();
    const record = service.submitFeedback({ message: 'original' });
    record.message = 'tampered';
    expect(service.listFeedback()[0]?.message).toBe('original');
    const listed = service.listFeedback();
    listed[0]!.message = 'tampered again';
    expect(service.listFeedback()[0]?.message).toBe('original');
  });

  it('measures feedback length after trimming', () => {
    const service = createLifecycleService();
    const record = service.submitFeedback({ message: `  ${'x'.repeat(4000)}  ` });
    expect(record.message).toHaveLength(4000);
  });

  it('refuses ghost conversations when an existence check is injected', () => {
    const service = createLifecycleService({
      conversationExists: (id) => id === 'conv-real',
    });
    expect(service.archiveConversation('conv-real').archived).toBe(true);
    const ghost = () => service.archiveConversation('conv-ghost');
    expect(ghost).toThrow(/conversation not found/);
    try { ghost(); } catch (err) {
      expect((err as LifecycleError).status).toBe(404);
    }
    expect(() => service.markConversationUnread('conv-ghost')).toThrow(/not found/);
    expect(() => service.createRoom({ conversationId: 'conv-ghost' })).toThrow(/not found/);
    expect(service.listArchived()).toEqual(['conv-real']);
  });

  it('forgetConversation drops orphan state and revokes its rooms', () => {
    const service = createLifecycleService();
    service.archiveConversation('conv-x');
    service.markConversationUnread('conv-x');
    const { joinToken } = service.createRoom({ conversationId: 'conv-x' });
    expect(service.joinRoom(joinToken)).toBe('conv-x');

    expect(service.forgetConversation('conv-x')).toEqual({
      conversationId: 'conv-x', roomsRevoked: 1,
    });
    expect(service.isArchived('conv-x')).toBe(false);
    expect(service.isUnread('conv-x')).toBe(false);
    expect(() => service.joinRoom(joinToken)).toThrow(/room not found/);
  });

  it('eraseAllUserData attempts every store and reports partial progress honestly', async () => {
    const clearConversations = vi.fn(async () => 1);
    let caught: unknown;
    try {
      await eraseAllUserData({
        clearMemories: async () => 2,
        clearMessages: async () => { throw new Error('db locked'); },
        clearConversations,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PartialErasureError);
    const partial = caught as PartialErasureError;
    expect(partial.counts).toEqual({ memories: 2, conversations: 1 });
    expect(partial.failedStores).toEqual(['messages']);
    expect(partial.message).toMatch(/partial erasure/);
    expect(clearConversations).toHaveBeenCalledTimes(1);
  });

  it('eraseAllUserData rejects impossible deleted-row counts as failures', async () => {
    await expect(eraseAllUserData({ clearMemories: async () => -1 })).rejects.toBeInstanceOf(PartialErasureError);
    await expect(eraseAllUserData({ clearMemories: async () => 1.5 })).rejects.toMatchObject({
      failedStores: ['memories'],
    });
  });
});
