import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  CuaPanel,
  clearRetainedCuaDraft,
  cuaBlockedReason,
  isExactCuaCommand,
  parseCuaCommand,
  readRetainedCuaDraft,
  retainCuaDraft,
} from '../src/components/CuaPanel';
import type { AttachmentItem, ChatMessage } from '../shared/types';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('/cua command parsing', () => {
  it('treats bare /cua as local status only', () => {
    expect(parseCuaCommand('/cua')).toEqual({ literal: '/cua', task: '', bare: true });
    expect(parseCuaCommand('  /cua  ')).toEqual({ literal: '/cua', task: '', bare: true });
  });

  it('preserves the original literal command for a tasked /cua', () => {
    expect(parseCuaCommand('/cua  Open  the Page ')).toEqual({
      literal: '/cua  Open  the Page',
      task: 'Open  the Page',
      bare: false,
    });
    expect(parseCuaCommand('/CUA check the preview')).toEqual({
      literal: '/CUA check the preview',
      task: 'check the preview',
      bare: false,
    });
  });

  it('does not match lookalikes or ordinary text', () => {
    expect(parseCuaCommand('/cuafoo')).toBeNull();
    expect(parseCuaCommand('/cuafoo do things')).toBeNull();
    expect(parseCuaCommand('please /cua check')).toBeNull();
    expect(parseCuaCommand('hello')).toBeNull();
  });
});

describe('exact /cua Enter behaviour', () => {
  it('matches only the bare exact command (one Enter submits, partials insert)', () => {
    expect(isExactCuaCommand('/cua')).toBe(true);
    expect(isExactCuaCommand('  /CUA ')).toBe(true);
    expect(isExactCuaCommand('/cu')).toBe(false);
    expect(isExactCuaCommand('/cua do it')).toBe(false);
    expect(isExactCuaCommand('')).toBe(false);
    expect(isExactCuaCommand('hello')).toBe(false);
  });
});

describe('retained /cua draft across the Settings round-trip', () => {
  it('keeps literal text, reply and attachments until read once', () => {
    const store = new Map<string, string>();
    (globalThis as { sessionStorage?: Storage }).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    } as Storage;
    try {
      const draft = {
        literal: '/cua do the thing',
        attachments: [{ id: 'a1', name: 'shot.png' }] as unknown as AttachmentItem[],
        replyTo: { id: 'm1', content: 'earlier message' } as unknown as ChatMessage,
      };
      retainCuaDraft('conv-1', draft);
      expect(readRetainedCuaDraft('conv-1')).toEqual(draft);
      expect(readRetainedCuaDraft('conv-2')).toBeNull();
      clearRetainedCuaDraft('conv-1');
      expect(readRetainedCuaDraft('conv-1')).toBeNull();
    } finally {
      delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    }
  });

  it('tolerates missing or corrupt storage', () => {
    expect(readRetainedCuaDraft('conv-none')).toBeNull();
    expect(() => retainCuaDraft('conv-none', { literal: '/cua x', attachments: [], replyTo: null })).not.toThrow();
  });
});

describe('cua send gating', () => {
  const base = { ok: true, platform: 'linux', actions: ['screenshot'], hostControlAllowed: true, aborted: false };

  it('allows the send path only when ok, verified and not emergency-stopped', () => {
    expect(cuaBlockedReason(base, null)).toBeNull();
    expect(cuaBlockedReason(base, 'fetch failed')).toContain("Couldn't verify");
    expect(cuaBlockedReason(null, null)).toContain("Couldn't verify");
    expect(cuaBlockedReason(null, 'offline')).toContain('offline');
  });

  it('blocks when unavailable and when Emergency Stop is on (no auto-reset)', () => {
    expect(cuaBlockedReason({ ...base, ok: false, error: 'no driver' }, null)).toBe('no driver');
    expect(cuaBlockedReason({ ...base, ok: false }, null)).toContain('unavailable');
    const stopped = cuaBlockedReason({ ...base, aborted: true }, null) || '';
    expect(stopped).toContain('Emergency Stop is on');
    expect(stopped).toContain('does not reset automatically');
  });
});

describe('CuaPanel onboarding/status surface', () => {
  it('shows platform, actions, permission and stop state when allowed', () => {
    const html = renderToStaticMarkup(
      <CuaPanel
        status={{ ok: true, platform: 'linux', actions: ['screenshot', 'click', 'type_text'], hostControlAllowed: true, aborted: false }}
        onClose={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onEmergencyStop={() => {}}
      />
    );
    expect(html).toContain('data-testid="cua-onboarding-panel"');
    expect(html).toContain('data-testid="cua-platform"');
    expect(html).toContain('linux');
    expect(html).toContain('data-testid="cua-actions"');
    expect(html).toContain('screenshot');
    expect(html).toContain('click');
    expect(html).toContain('type text');
    expect(html).toContain('Host control allowed');
    expect(html).toContain('data-testid="cua-stop-state"');
    expect(html).toContain('data-testid="cua-emergency-stop-btn"');
    expect(html).toContain('Emergency Stop');
    expect(html).toContain('How to start');
    expect(html).toContain('managed editor');
    expect(html).toContain('positively identified');
    expect(html).toContain('read-only');
    expect(html).toContain('data-testid="cua-host-control-disclosure"');
    expect(html).toContain('window titles');
    expect(html).toContain('OCR');
    expect(html).toContain('configured');
    expect(html).toContain('data-testid="cua-full-access-note"');
    expect(html).toContain('do not need');
    expect(html).toContain('does not promise');
    expect(html).not.toContain('unrestricted control,');
    expect(html).not.toContain('data-testid="cua-enable-host-control-btn"');
  });

  it('distinguishes read-only/off and an engaged Emergency Stop, with the error shown', () => {
    const html = renderToStaticMarkup(
      <CuaPanel
        status={{ ok: false, platform: '', actions: [], hostControlAllowed: false, aborted: true, error: 'driver missing' }}
        error="driver missing"
        onClose={() => {}}
        onOpenSettings={() => {}}
        onEmergencyStop={() => {}}
      />
    );
    expect(html).toContain('Host control off — read-only');
    expect(html).toContain('will not reset automatically');
    expect(html).toContain('driver missing');
    expect(html).toContain('data-testid="cua-actions-empty"');
    expect(html).toContain('Emergency Stop is on');
    expect(html).toContain('data-testid="cua-open-settings-btn"');
  });

  it('shows checking and unavailable states without inventing a platform', () => {
    const loading = renderToStaticMarkup(<CuaPanel status={null} loading onEmergencyStop={() => {}} />);
    expect(loading).toContain('Detecting…');
    const unavailable = renderToStaticMarkup(<CuaPanel status={null} error="offline" onEmergencyStop={() => {}} />);
    expect(unavailable).toContain('Unavailable');
    expect(unavailable).toContain('offline');
  });

  it('latches Emergency Stop on locally even when the status read is stale', () => {
    const html = renderToStaticMarkup(
      <CuaPanel
        status={{ ok: true, platform: 'linux', actions: ['screenshot'], hostControlAllowed: true, aborted: false }}
        stopLatched
        onEmergencyStop={() => {}}
      />
    );
    expect(html).toContain('data-testid="cua-stop-state"');
    expect(html).toContain('Emergency Stop is on');
    expect(html).toContain('will not reset automatically');
  });

  it('never offers in-chat enabling; OFF directs to Settings with the disclosure shown', () => {
    const html = renderToStaticMarkup(
      <CuaPanel
        status={{ ok: true, platform: 'macos', actions: ['screenshot'], hostControlAllowed: false, aborted: false }}
        onOpenSettings={() => {}}
        onEmergencyStop={() => {}}
      />
    );
    expect(html).not.toContain('data-testid="cua-enable-host-control-btn"');
    expect(html).not.toContain('Allow host control');
    expect(html).toContain('data-testid="cua-open-settings-btn"');
    expect(html).toContain('data-testid="cua-host-control-off-note"');
    expect(html).toContain('will not send from chat');
    expect(html).toContain('cannot enable it from chat');
  });
});

describe('/cua wiring (source contracts)', () => {
  it('reads status from GET /api/cua/status', () => {
    const api = read('src/lib/api.ts');
    expect(api).toContain('getCuaStatus');
    expect(api).toContain("'/api/cua/status'");
    expect(api).toContain('interface CuaStatus');
  });

  it('lists /cua in the existing slash menu without fetching or enabling on select', () => {
    const chat = read('src/components/ChatView.tsx');
    expect(chat).toContain("name: 'cua'");
    expect(chat).toContain('data-testid="slash-command-menu"');
    const selectAt = chat.indexOf("cmd.action === 'cua'");
    expect(selectAt).toBeGreaterThan(-1);
    const selectBranch = chat.slice(selectAt, selectAt + 700);
    expect(selectBranch).not.toContain('getCuaStatus');
    expect(selectBranch).not.toContain('updatePreferences');
    // Exact /cua + Enter submits in one press; partial selection still inserts.
    expect(chat).toContain('isExactCuaCommand(input)');
    expect(chat.indexOf('isExactCuaCommand(input)')).toBeLessThan(
      chat.indexOf('selectSlashCommand(slashMatches[slashActive])')
    );
  });

  it('sends the literal /cua command with mode task through onSendMessage, before any slash rewrite', () => {
    const chat = read('src/components/ChatView.tsx');
    expect(chat.indexOf('const cua = parseCuaCommand(text)')).toBeLessThan(chat.indexOf('const slashMatch ='));
    expect(chat).toContain('pending.literal');
    expect(chat).toContain("mode: 'task' as const");
    const cuaBranch = chat.slice(chat.indexOf('const cua = parseCuaCommand(text)'), chat.indexOf('const slashMatch ='));
    expect(cuaBranch).not.toContain('Please remember');
    expect(cuaBranch).not.toContain('Create a Home panel that shows');
  });

  it('never grants from chat; OFF directs to Settings and preserves the draft', () => {
    const chat = read('src/components/ChatView.tsx');
    expect(chat).not.toContain('HostControlConfirmModal');
    expect(chat).not.toContain('onGrantHostControl');
    expect(chat).not.toContain('hostControlAllowed: true');
    expect(chat).toContain('Host control is off — nothing was sent');
    expect(chat).toContain('retainedCuaDraft');
    expect(chat).toContain('retainedCuaDraft?.replyTo');
    expect(chat).toContain('retainedCuaDraft?.attachments');
    expect(chat).toContain('cuaStopLatched');
    expect(chat).toContain('authoritative: true');
    expect(chat).toContain('api.abortComputerUse()');
    const panel = read('src/components/CuaPanel.tsx');
    expect(panel).toContain('mark:cua-draft:');
    expect(panel).toContain('stopLatched');
    expect(panel).not.toContain('onEnableHostControl');
    expect(panel).not.toContain('resetComputerUseAbort');
    expect(chat).not.toContain('resetComputerUseAbort');
  });

  it('installs no grant callback in App; Settings confirms Full Access and shares abort/reset', () => {
    const app = read('src/App.tsx');
    expect(app).not.toContain('handleGrantHostControl');
    expect(app).not.toContain('onGrantHostControl');
    expect(app).toContain('onOpenComputerUseSettings={openComputerUseSettings}');
    const projects = read('src/components/ProjectsView.tsx');
    expect(projects).not.toContain('onGrantHostControl');
    const settings = read('src/components/SettingsView.tsx');
    expect(settings).toContain('data-testid="full-access-confirm-modal"');
    expect(settings).toContain('data-testid="full-access-confirm-btn"');
    expect(settings).toContain('data-testid="full-access-cancel-btn"');
    expect(settings).toContain('setFullAccessConfirmOpen(true)');
    expect(settings).toContain('api.abortComputerUse()');
    expect(settings).toContain('data-testid="computer-use-reset-abort-btn"');
    expect(settings).toContain('api.resetComputerUseAbort()');
  });

  it('keeps the 48px composer anchored at 512px', () => {
    const chat = read('src/components/ChatView.tsx');
    expect(chat).toContain('max-w-[512px]');
    expect(chat).toContain('min-h-[48px]');
  });
});

describe('implicit natural computer-use routing (source contracts)', () => {
  const submitSliceOf = (src: string) =>
    src.slice(src.indexOf('const handleSubmit = async'), src.indexOf('const handleStopTask = async'));
  const cuaBranchOf = (src: string) => {
    const start = src.indexOf('const cua = parseCuaCommand(text)');
    return src.slice(start, src.indexOf('const slashMatch =', start));
  };

  it('imports the shared classifier and consults it only at composer submission and the Settings round-trip', () => {
    const chat = read('src/components/ChatView.tsx');
    expect(chat).toContain("import { isBrowserTaskRequest, isImplicitCuaRequest } from '@shared/cuaIntent';");
    expect(chat.split('isImplicitCuaRequest(').length - 1).toBe(2);
    const messageRow = chat.slice(chat.indexOf('const MessageRow'), chat.indexOf('export const ChatView'));
    expect(messageRow).not.toContain('isImplicitCuaRequest');
    // Programmatic sends (prompt pills / markdown links / cards) are untouched.
    expect(messageRow).toContain('onSendMessage(prompt)');
    expect(messageRow).toContain('onSendMessage(pr)');
  });

  it('routes a classified natural request through the gated branch with its text preserved, never prefixed', () => {
    const chat = read('src/components/ChatView.tsx');
    const submit = submitSliceOf(chat);
    const branch = cuaBranchOf(chat);
    expect(submit.indexOf('parseCuaCommand(text)')).toBeLessThan(submit.indexOf('isImplicitCuaRequest(text)'));
    expect(submit.indexOf('isImplicitCuaRequest(text)')).toBeLessThan(submit.indexOf('const slashMatch ='));
    expect(branch).toContain('if (cua || implicitCua)');
    expect(branch).toContain('literal: cua ? cua.literal : text');
    expect(branch).not.toContain("'/cua ' +");
    expect(branch).not.toContain(`/cua \${text}`);
    expect(branch).not.toContain(`/cua \${pending.literal}`);
    // Manual command still works exactly as before: bare is local status only.
    expect(branch).toContain('cua?.bare');
    expect(branch).toContain('openCuaPanel()');
  });

  it('keeps fresh preflight, the Emergency Stop latch, the host-off block and draft retention on that path', () => {
    const branch = cuaBranchOf(read('src/components/ChatView.tsx'));
    expect(branch).toContain('await refreshCuaStatus()');
    expect(branch).toContain('cuaBlockedReason(effectiveStatus, error)');
    expect(branch).toContain('cuaStopLatched ? { ...status, aborted: true } : status');
    expect(branch).toContain('if (!status.hostControlAllowed)');
    expect(branch).toContain('Host control is off — nothing was sent and no permission was changed');
    expect(branch.split('retainCuaDraft(conversationId').length - 1).toBeGreaterThanOrEqual(2);
    expect(branch).toContain('await sendCuaTask(pending)');
    expect(branch).not.toContain('updatePreferences');
    expect(branch).not.toContain('hostControlAllowed: true');
    expect(branch).not.toContain('resetComputerUseAbort');
  });

  it('sends the preserved literal as a task and restores the draft when that send fails', () => {
    const chat = read('src/components/ChatView.tsx');
    const send = chat.slice(chat.indexOf('const sendCuaTask'), chat.indexOf('const openCuaSettings'));
    expect(send).toContain('onSendMessage(pending.literal');
    expect(send).toContain("mode: 'task' as const");
    expect(send).toContain('restoreDraft()');
    expect(send).not.toContain(`/cua \${`);
  });

  it('retains an implicit draft verbatim across the Settings round-trip', () => {
    const chat = read('src/components/ChatView.tsx');
    const open = chat.slice(chat.indexOf('const openCuaSettings'), chat.indexOf('const handleCuaEmergencyStop'));
    expect(open).toContain('isImplicitCuaRequest(input.trim())');
    expect(open).toContain('retainCuaDraft(conversationId, { literal: retainedLiteral, attachments, replyTo })');
    expect(chat).toContain("retainedCuaDraft?.literal ?? ''");
    expect(chat).toContain('retainedCuaDraft?.attachments');
    expect(chat).toContain('retainedCuaDraft?.replyTo');
  });

  it('leaves the ordinary composer path intact after the gated branch', () => {
    const submit = submitSliceOf(read('src/components/ChatView.tsx'));
    expect(submit.indexOf('const slashMatch =')).toBeGreaterThan(submit.indexOf('isImplicitCuaRequest(text)'));
    expect(submit).toContain('onSendMessage(text, { replyToMessageId: prevReply, attachments: prevAtt');
  });

  it('covers main chat and project chats through the one shared ChatView routing point', () => {
    const app = read('src/App.tsx');
    const projects = read('src/components/ProjectsView.tsx');
    expect(app).toContain('<ChatView');
    expect(projects).toContain('<ChatView');
    expect(app).not.toContain('isImplicitCuaRequest');
    expect(projects).not.toContain('isImplicitCuaRequest');
  });

  it('panel copy tells natural-word requests they use the same check', () => {
    const panel = read('src/components/CuaPanel.tsx');
    expect(panel).toContain('typed in natural words uses this same check, with its wording unchanged');
  });
});
