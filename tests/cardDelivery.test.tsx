import React from 'react';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAgentTurn } from '../server/agent';
import { createConversation, getMessages, getMessageById, updatePreferences } from '../server/db';
import { sseBroker } from '../server/sse';
import { MessageCardDispatcher } from '../src/components/cards/MessageCardDispatcher';
import { getBackendPythonBin } from '../server/backendPath';

const presentation = {
  kind: 'table' as const,
  table: { title: 'Research results', columns: [{ key: 'name', label: 'Name' }], rows: [{ name: 'Alpha' }] },
};

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('agent card delivery', () => {
  const python = getBackendPythonBin();
  it.skipIf(!existsSync(python))('captures actual rendering tool results across worker threads and turns', async () => {
    await promisify(execFile)(python, ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'card_capture_test.py'], { encoding: 'utf8', timeout: 290000, maxBuffer: 16 * 1024 * 1024 });
    // Harness timeout only: python discovery snippet measured >30s under full-suite load.
  }, 300000);

  it('reports a failed model turn separately without inserting a canned reply', async () => {
    const id = 'conv-empty-model';
    createConversation({ id });
    updatePreferences({ activeProvider: 'mark-core', dailyMemoryAutoExtract: false });
    const emit = vi.spyOn(sseBroker, 'emit');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"type":"error","error":"offline"}\\n')));
    await expect(runAgentTurn({ conversationId: id, userText: 'What can you do?', userMessageId: 'failure' })).rejects.toThrow();
    expect(getMessages(id)).toEqual([]);
    expect(emit).toHaveBeenCalledWith(`conv:${id}`, 'run_error', expect.anything());
    expect(emit).toHaveBeenCalledWith(`conv:${id}`, 'run_state', expect.objectContaining({ active: false }));
  });

  it.each(['streamed', 'card-only', 'streamed-card-only'])('persists, emits and renders a %s response', async (mode) => {
    const id = `conv-card-${mode}`;
    createConversation({ id });
    updatePreferences({ activeProvider: 'mark-core', dailyMemoryAutoExtract: false });
    const emit = vi.spyOn(sseBroker, 'emit');
    const events = [
      ...(mode !== 'card-only' ? [{ type: 'delta', text: 'Here are the results.' }] : []),
      { type: 'done', text: mode === 'streamed' ? 'Here are the results.' : '', presentation, toolEvents: [] },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(events.map((e) => JSON.stringify(e)).join('\n') + '\n', {
      headers: { 'Content-Type': 'application/x-ndjson' },
    })));

    const message = await runAgentTurn({ conversationId: id, userText: 'Explain quantum topology', userMessageId: 'user-card' });
    expect(message.presentation).toEqual(presentation);
    expect(message.content).toBe(mode === 'streamed' ? 'Here are the results.' : '');
    expect(getMessageById(message.id)?.presentation).toEqual(presentation);
    expect(emit).toHaveBeenCalledWith(`conv:${id}`, mode !== 'card-only' ? 'message_updated' : 'message_added', expect.objectContaining({ presentation }));
    const html = renderToStaticMarkup(<MessageCardDispatcher message={message} onSendMessage={() => {}} onSubmitChoices={() => {}} onToggleActionItem={() => {}} onPayOrder={async () => {}} onEndCall={async () => {}} onOpenSite={() => {}} onConnectConnector={() => {}} />);
    expect(html).toContain('Research results');
    expect(html).toContain('Alpha');
  });
});
