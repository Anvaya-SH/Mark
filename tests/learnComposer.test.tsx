
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { LearnPanel, isSecretLearnStep, learnSourceLabel, learnStepDetail, parseLearnAliases, removeLearnStepAt } from '../src/components/LearnPanel';
import { AgentBrowserView } from '../src/components/AgentBrowserView';
import { isExactLearnCommand, matchWorkflowExecutionIntent, parseLearnCommand } from '../shared/learnIntent';
import type { LearnedWorkflow, LearnedWorkflowStep, LearnRecordingState } from '../shared/types';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

const workflowFixture: LearnedWorkflow = {
  id: 'wf-1',
  name: 'Client Response',
  slug: 'client-response',
  aliases: ['client reply'],
  description: 'Reply to a client',
  source: 'text',
  instructions: 'Reply to {{client}}',
  steps: [],
  parameters: ['client'],
  createdAt: 1,
  updatedAt: 2,
  lastRunAt: null,
  runCount: 3,
};

const secretStep: LearnedWorkflowStep = {
  id: 'step-secret',
  kind: 'fill_secret',
  label: 'Password field',
  secretHint: 'site password',
  value: 'hunter2-secret-value',
};

const plainStep: LearnedWorkflowStep = {
  id: 'step-plain',
  kind: 'fill',
  label: 'Client name field',
  value: 'Acme',
};

const recordingFixture: LearnRecordingState = {
  active: true,
  sessionId: 'rec-1',
  startedAt: 1,
  tabId: 'tab-1',
  stepCount: 3,
  steps: [],
};

describe('/learn command parsing (shared intent)', () => {
  it('treats bare /learn as exact and tasked /learn as prefill text', () => {
    expect(parseLearnCommand('/learn')).toEqual({ isLearn: true, bare: true, literal: '' });
    expect(parseLearnCommand('  /learn  ')).toEqual({ isLearn: true, bare: true, literal: '' });
    expect(parseLearnCommand('/learn Reply to Acme about the quote')).toEqual({
      isLearn: true,
      bare: false,
      literal: 'Reply to Acme about the quote',
    });
    expect(isExactLearnCommand('/learn')).toBe(true);
    expect(isExactLearnCommand('/LEARN')).toBe(true);
    expect(isExactLearnCommand('/learn do it')).toBe(false);
    expect(isExactLearnCommand('/learning')).toBe(false);
    expect(parseLearnCommand('/learning stuff').isLearn).toBe(false);
    expect(parseLearnCommand('/cua check').isLearn).toBe(false);
  });

  it('matches only clear named-workflow execution requests', () => {
    const hit = matchWorkflowExecutionIntent('run the Client Response workflow for Acme');
    expect(hit.matched).toBe(true);
    expect(hit.query).toBe('Client Response');
    expect(matchWorkflowExecutionIntent('hello there').matched).toBe(false);
    expect(matchWorkflowExecutionIntent('/learn reply to Acme').matched).toBe(false);
    expect(matchWorkflowExecutionIntent('run the tests').matched).toBe(false);
    // Spotify playback phrases are never workflow execution.
    expect(matchWorkflowExecutionIntent('play some music on Spotify').matched).toBe(false);
    expect(matchWorkflowExecutionIntent('pause Spotify').matched).toBe(false);
    expect(matchWorkflowExecutionIntent('skip to the next song on Spotify').matched).toBe(false);
  });
});

describe('LearnPanel helpers', () => {
  it('labels sources as Text / Shown / Mixed', () => {
    expect(learnSourceLabel('text')).toBe('Text');
    expect(learnSourceLabel('show')).toBe('Shown');
    expect(learnSourceLabel('mixed')).toBe('Mixed');
  });

  it('never exposes secret step values', () => {
    expect(isSecretLearnStep(secretStep)).toBe(true);
    expect(isSecretLearnStep(plainStep)).toBe(false);
    expect(isSecretLearnStep({ ...plainStep, secretHint: 'api key' })).toBe(true);
    const detail = learnStepDetail(secretStep);
    expect(detail).toContain('Redacted');
    expect(detail).toContain('site password');
    expect(detail).not.toContain('hunter2-secret-value');
    expect(learnStepDetail(plainStep)).toContain('Acme');
  });

  it('removes exactly one captured step by index, even when ids collide', () => {
    const a: LearnedWorkflowStep = { id: 'dup', kind: 'click', label: 'First' };
    const b: LearnedWorkflowStep = { id: 'dup', kind: 'click', label: 'Second' };
    const c: LearnedWorkflowStep = { id: 'other', kind: 'fill', label: 'Third' };
    expect(removeLearnStepAt([a, b, c], 0)).toEqual([b, c]);
    expect(removeLearnStepAt([a, b, c], 1)).toEqual([a, c]);
    expect(removeLearnStepAt([a, b, c], 9)).toEqual([a, b, c]);
    const src = read('src/components/LearnPanel.tsx');
    expect(src).toContain('setCapturedSteps((prev) => removeLearnStepAt(prev, index))');
    expect(src).not.toContain('deleteCapturedStep(stepKey, index)');
  });

  it('parses comma-separated aliases', () => {
    expect(parseLearnAliases(' client reply, Acme follow-up ,')).toEqual(['client reply', 'Acme follow-up']);
    expect(parseLearnAliases('')).toEqual([]);
  });
});

describe('LearnPanel library view', () => {
  it('renders search, Teach by text + Show it CTAs and the workflow list region', () => {
    const html = renderToStaticMarkup(<LearnPanel onClose={() => {}} onShowIt={() => {}} onRunWorkflow={() => {}} />);
    expect(html).toContain('data-testid="learn-panel"');
    expect(html).toContain('data-testid="learn-search-input"');
    expect(html).toContain('data-testid="learn-teach-text-btn"');
    expect(html).toContain('Teach by text');
    expect(html).toContain('data-testid="learn-show-it-btn"');
    expect(html).toContain('Show it');
    expect(html).toContain('data-testid="learn-workflow-list"');
    expect(html).toContain('data-testid="learn-panel-close-btn"');
    expect(html).toContain('/learn');
  });

  it('keeps an empty state and per-workflow Run / Edit / Delete controls in source', () => {
    const src = read('src/components/LearnPanel.tsx');
    expect(src).toContain('data-testid="learn-empty-state"');
    expect(src).toContain('No saved workflows yet');
    expect(src).toContain("'learn-run-btn-' + workflow.id");
    expect(src).toContain("'learn-edit-btn-' + workflow.id");
    expect(src).toContain("'learn-delete-btn-' + workflow.id");
    expect(src).toContain('learnSourceLabel(workflow.source)');
    expect(src).toContain('api.deleteWorkflow(workflow.id)');
    expect(src).toContain('api.listWorkflows');
    // Fits the 512px chat column and a 358px mobile viewport: full width, no fixed min-width.
    expect(src).toContain('surface-panel modeT mb-2 w-full max-w-full rounded-[20px] border border-[var(--stroke-primary)]');
    // Short/mobile viewports: the panel itself scrolls instead of clipping.
    expect(src).toContain('mark-scroll max-h-[60dvh] overflow-y-auto');
    // Workflow rows wrap on narrow screens instead of squeezing the title.
    expect(src).toContain('flex flex-wrap items-center gap-2 rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)]');
    expect(src).toContain('min-w-0 flex-1 basis-[160px]');
  });
});

describe('LearnPanel teach-by-text and edit views', () => {
  it('prefills instructions from /learn <text> and mentions parameters + task surfaces', () => {
    const html = renderToStaticMarkup(
      <LearnPanel initialView="teach" initialInstructions="Reply to Acme about the quote" onClose={() => {}} />
    );
    expect(html).toContain('data-testid="learn-name-input"');
    expect(html).toContain('data-testid="learn-aliases-input"');
    expect(html).toContain('data-testid="learn-instructions-input"');
    expect(html).toContain('Reply to Acme about the quote');
    expect(html).toContain('{{parameter}}');
    expect(html).toContain('desktop');
    expect(html).toContain('browser');
    expect(html).toContain('agent');
    expect(html).toContain('client tasks');
    expect(html).toContain('data-testid="learn-save-btn"');
    expect(html).toContain('Save &amp; Run');
    expect(html).toContain('data-testid="learn-save-run-btn"');
    expect(html).toContain('data-testid="learn-back-btn"');
    expect(html).toContain('data-testid="learn-cancel-btn"');
  });

  it('edits an existing workflow with its name, aliases and instructions', () => {
    const html = renderToStaticMarkup(<LearnPanel initialView="teach" editingWorkflow={workflowFixture} onClose={() => {}} />);
    expect(html).toContain('Edit workflow');
    expect(html).toContain('Client Response');
    expect(html).toContain('client reply');
    expect(html).toContain('Reply to {{client}}');
  });

  it('saves through create/update workflow endpoints', () => {
    const src = read('src/components/LearnPanel.tsx');
    expect(src).toContain('api.createWorkflow(payload)');
    expect(src).toContain('api.updateWorkflow(editing.id, payload)');
    expect(src).toContain("source: (editing?.source ?? 'text')");
  });
});

describe('LearnPanel review of captured Show-it steps', () => {
  it('lists steps with kind/label, redacts secrets, and offers per-step delete + Save workflow', () => {
    const html = renderToStaticMarkup(
      <LearnPanel
        initialView="review"
        reviewSteps={[plainStep, secretStep]}
        suggestedInstructions="Open the site, fill the client name, then submit."
        onClose={() => {}}
      />
    );
    expect(html).toContain('data-testid="learn-review-view"');
    expect(html).toContain('data-testid="learn-review-steps"');
    expect(html).toContain('fill_secret');
    expect(html).toContain('Password field');
    expect(html).toContain('site password');
    expect(html).not.toContain('hunter2-secret-value');
    expect(html).toContain('data-testid="learn-step-redacted-step-secret"');
    expect(html).toContain('data-testid="learn-step-delete-btn-step-secret"');
    expect(html).toContain('data-testid="learn-step-delete-btn-step-plain"');
    expect(html).toContain('data-testid="learn-name-input"');
    expect(html).toContain('data-testid="learn-review-instructions-input"');
    expect(html).toContain('Open the site, fill the client name, then submit.');
    expect(html).toContain('data-testid="learn-save-workflow-btn"');
    expect(html).toContain('Save workflow');
  });

  it('saves reviewed steps as a shown workflow', () => {
    const src = read('src/components/LearnPanel.tsx');
    expect(src).toContain("source: 'show'");
    expect(src).toContain('steps: capturedSteps');
  });
});

describe('Show-it recording bar in AgentBrowserView', () => {
  it('renders the compact recording bar with steps, note and stop/cancel when active', () => {
    const html = renderToStaticMarkup(<AgentBrowserView learnRecording={recordingFixture} />);
    expect(html).toContain('data-testid="learn-recording-bar"');
    expect(html).toContain('Recording');
    expect(html).toContain('data-testid="learn-recording-steps"');
    expect(html).toContain('3 steps');
    expect(html).toContain('data-testid="learn-recording-note-input"');
    expect(html).toContain('data-testid="learn-recording-note-btn"');
    expect(html).toContain('Add note');
    expect(html).toContain('data-testid="learn-recording-stop-btn"');
    expect(html).toContain('Stop &amp; Save');
    expect(html).toContain('data-testid="learn-recording-cancel-btn"');
    expect(html).toContain('Cancel');
  });

  it('shows a verification notice while paused for verification', () => {
    const html = renderToStaticMarkup(
      <AgentBrowserView learnRecording={{ ...recordingFixture, pausedForVerification: true }} />
    );
    expect(html).toContain('data-testid="learn-recording-verification-notice"');
    expect(html).toContain('verification');
  });

  it('renders no recording bar when recording is inactive or controlled off', () => {
    const off = renderToStaticMarkup(<AgentBrowserView learnRecording={{ ...recordingFixture, active: false }} />);
    expect(off).not.toContain('data-testid="learn-recording-bar"');
    const none = renderToStaticMarkup(<AgentBrowserView learnRecording={null} />);
    expect(none).not.toContain('data-testid="learn-recording-bar"');
    const compact = renderToStaticMarkup(<AgentBrowserView compact learnRecording={recordingFixture} />);
    expect(compact).not.toContain('data-testid="learn-recording-bar"');
  });

  it('polls live status, adds notes, and stops/cancels through the recording endpoints', () => {
    const src = read('src/components/AgentBrowserView.tsx');
    expect(src).toContain('api.getLearnRecordingStatus()');
    expect(src).toContain('api.addLearnRecordingNote(note)');
    expect(src).toContain('api.stopLearnRecording()');
    expect(src).toContain('api.cancelLearnRecording()');
    expect(src).toContain('dispatchLearnRecordingStopped(detail)');
    expect(src).toContain('dispatchLearnRecordingCancelled()');
    // Polling is full-workspace only; compact home preview never shows the bar.
    expect(src).toContain('if (compact || learnRecording !== undefined) return;');
    // Cursor geometry untouched: same preview-cursor mapping as before.
    expect(src).toContain('preview.cursor.x / preview.cursor.width');
    expect(src).toContain('AgentCursorArrow');
  });
});

describe('active recording visibility in LearnPanel', () => {
  it('renders the active-recording banner with Resume / Stop & Save / Cancel', () => {
    const html = renderToStaticMarkup(
      <LearnPanel initialRecording={recordingFixture} onClose={() => {}} onOpenBrowserForLearn={() => {}} />
    );
    expect(html).toContain('data-testid="learn-active-recording-banner"');
    expect(html).toContain('Recording in progress');
    expect(html).toContain('data-testid="learn-active-recording-steps"');
    expect(html).toContain('3 steps captured');
    expect(html).toContain('data-testid="learn-active-recording-resume-btn"');
    expect(html).toContain('Resume Show it');
    expect(html).toContain('data-testid="learn-active-recording-stop-btn"');
    expect(html).toContain('Stop &amp; Save');
    expect(html).toContain('data-testid="learn-active-recording-cancel-btn"');
  });

  it('renders no banner when no recording is active', () => {
    const off = renderToStaticMarkup(<LearnPanel initialRecording={{ ...recordingFixture, active: false }} onClose={() => {}} />);
    expect(off).not.toContain('data-testid="learn-active-recording-banner"');
    const none = renderToStaticMarkup(<LearnPanel onClose={() => {}} />);
    expect(none).not.toContain('data-testid="learn-active-recording-banner"');
  });

  it('polls live recording status on open and stop/cancel through the recording endpoints', () => {
    const src = read('src/components/LearnPanel.tsx');
    expect(src).toContain('api.getLearnRecordingStatus()');
    expect(src).toContain('refreshRecording');
    expect(src).toContain('void refreshRecording()');
    const stopAt = src.indexOf('const stopActiveRecording');
    const stopSlice = src.slice(stopAt, src.indexOf('const cancelActiveRecording', stopAt));
    expect(stopSlice).toContain('api.stopLearnRecording()');
    expect(stopSlice).toContain('dispatchLearnRecordingStopped(');
    const cancelSlice = src.slice(src.indexOf('const cancelActiveRecording'), src.indexOf('const saveWorkflow', src.indexOf('const cancelActiveRecording')));
    expect(cancelSlice).toContain('api.cancelLearnRecording()');
    expect(cancelSlice).toContain('dispatchLearnRecordingCancelled()');
    const resumeSlice = src.slice(src.indexOf('const resumeShowIt'), src.indexOf('const stopActiveRecording'));
    expect(resumeSlice).toContain('onOpenBrowserForLearn?.()');
  });

  it('Show it while already recording reopens the browser instead of starting again', () => {
    const panel = read('src/components/LearnPanel.tsx');
    const showAt = panel.indexOf('const handleShowIt = useCallback');
    const showSlice = panel.slice(showAt, panel.indexOf('const resumeShowIt', showAt));
    expect(showSlice).toContain('recordingState?.active');
    expect(showSlice.indexOf('recordingState?.active')).toBeLessThan(showSlice.indexOf('api.startLearnRecording()'));
    expect(showSlice).toContain('onOpenBrowserForLearn?.()');
    const chat = read('src/components/ChatView.tsx');
    const chatShow = chat.slice(chat.indexOf('const handleShowItForLearn'), chat.indexOf('const runLearnWorkflow'));
    expect(chatShow).toContain('api.getLearnRecordingStatus()');
    expect(chatShow).toContain('status.state?.active');
    expect(chatShow.indexOf('getLearnRecordingStatus')).toBeLessThan(chatShow.indexOf('startLearnRecording'));
    expect(chatShow).toContain('onOpenBrowserForLearn?.()');
  });
});

describe('api.ts workflow + recording helpers (source contracts)', () => {
  it('exposes typed helpers for every workflow endpoint', () => {
    const api = read('src/lib/api.ts');
    expect(api).toContain('listWorkflows');
    expect(api).toContain("'/api/workflows'");
    expect(api).toContain('createWorkflow');
    expect(api).toContain('updateWorkflow');
    expect(api).toContain("method: 'PATCH'");
    expect(api).toContain('deleteWorkflow');
    expect(api).toContain("method: 'DELETE'");
    expect(api).toContain('interface ListWorkflowsParams');
    expect(api).toContain('interface CreateWorkflowPayload');
  });

  it('exposes typed helpers for every learn-recording endpoint', () => {
    const api = read('src/lib/api.ts');
    expect(api).toContain('startLearnRecording');
    expect(api).toContain("'/api/learn/recording/start'");
    expect(api).toContain('getLearnRecordingStatus');
    expect(api).toContain("'/api/learn/recording/status'");
    expect(api).toContain('stopLearnRecording');
    expect(api).toContain("'/api/learn/recording/stop'");
    expect(api).toContain('cancelLearnRecording');
    expect(api).toContain("'/api/learn/recording/cancel'");
    expect(api).toContain('addLearnRecordingNote');
    expect(api).toContain("'/api/learn/recording/note'");
    expect(api).toContain('StopLearnRecordingResult');
  });

  it('extends sendMessage with optional workflowId', () => {
    const api = read('src/lib/api.ts');
    expect(api).toContain('workflowId?: string');
    const sendAt = api.indexOf('sendMessage: (');
    expect(api.slice(sendAt, sendAt + 400)).toContain('workflowId?: string');
  });
});

describe('/learn composer wiring (source contracts)', () => {
  const chat = () => read('src/components/ChatView.tsx');
  const submitSliceOf = (src: string) =>
    src.slice(src.indexOf('const handleSubmit = async'), src.indexOf('const handleStopTask = async'));

  it('lists /learn in the slash menu; selecting it only inserts the prefix', () => {
    const src = chat();
    expect(src).toContain("action?: 'new' | 'clear' | 'cua' | 'learn'");
    expect(src).toContain("name: 'learn'");
    expect(src).toContain('data-testid="slash-command-menu"');
    const at = src.indexOf("cmd.action === 'learn'");
    expect(at).toBeGreaterThan(-1);
    const branch = src.slice(at, at + 700);
    expect(branch).toContain("'/learn '");
    expect(branch).not.toContain('startLearnRecording');
    expect(branch).not.toContain('listWorkflows');
    expect(branch).not.toContain('onSendMessage');
  });

  it('submits exact bare /learn in one Enter press, before menu selection', () => {
    const src = chat();
    expect(src).toContain('isExactLearnCommand(input)');
    expect(src.indexOf('isExactLearnCommand(input)')).toBeLessThan(
      src.indexOf('selectSlashCommand(slashMatches[slashActive])')
    );
  });

  it('opens the library for bare /learn and Teach-by-text prefill for /learn <text>, sending nothing', () => {
    const submit = submitSliceOf(chat());
    const learnAt = submit.indexOf('parseLearnCommand(text)');
    expect(learnAt).toBeGreaterThan(-1);
    expect(submit.indexOf('parseCuaCommand(text)')).toBeGreaterThan(learnAt);
    const branch = submit.slice(learnAt, submit.indexOf('const cua = parseCuaCommand(text)'));
    expect(branch).toContain("learnCommand.bare ? 'library' : 'teach'");
    expect(branch).toContain('learnCommand.literal');
    expect(branch).toContain('openLearnPanel(');
    expect(branch).not.toContain('onSendMessage');
  });

  it('renders LearnPanel above the composer with show-it, run and review plumbing', () => {
    const src = chat();
    expect(src).toContain('<LearnPanel');
    expect(src).toContain('onShowIt={handleShowItForLearn}');
    expect(src).toContain('onRunWorkflow={runLearnWorkflow}');
    expect(src).toContain('initialView={learnView}');
    expect(src).toContain('reviewSteps={learnReviewData?.steps}');
    const showIt = src.slice(src.indexOf('const handleShowItForLearn'), src.indexOf('const runLearnWorkflow'));
    expect(showIt).toContain('await api.startLearnRecording()');
    // Status is checked first: an already-active recording just reopens the browser.
    expect(showIt.indexOf('getLearnRecordingStatus')).toBeLessThan(showIt.indexOf('startLearnRecording'));
    expect(showIt).toContain('status.state?.active');
  });

  it('panel Run passes workflowId, but natural execution sends literal text with NO workflowId', () => {
    const src = chat();
    // Only the explicit LearnPanel Run button carries a workflowId.
    const runSlice = src.slice(src.indexOf('const runLearnWorkflow'), src.indexOf('const sendCuaTask'));
    expect(runSlice).toContain('if (activeTaskRun)');
    expect(runSlice).toContain("mode: 'task' as const");
    expect(runSlice).toContain('workflowId: workflow.id');
    // Natural execution never pre-resolves or pre-selects client-side.
    expect(src).not.toContain('workflows[0]');
    expect(src).not.toContain('resolveLearnedWorkflow');
    const submit = submitSliceOf(src);
    const intentAt = submit.indexOf('matchWorkflowExecutionIntent(text)');
    expect(intentAt).toBeGreaterThan(-1);
    expect(src).toContain("from '@shared/learnIntent'");
    const natural = submit.slice(intentAt, submit.indexOf('const slashMatch =', intentAt));
    expect(natural).toContain('workflowIntent.matched');
    expect(natural).toContain('onSendMessage(text,');
    expect(natural).toContain("mode: 'task' as const");
    expect(natural).not.toContain('workflowId');
    expect(natural).not.toContain('workflows[0]');
    expect(natural).not.toContain('listWorkflows');
    expect(natural).toContain('activeTaskRun');
    // Spotify playback phrases stay on the ordinary path, never workflow runs.
    expect(natural).toContain('isSpotifyPlayback');
    expect(natural).toContain('!isSpotifyPlayback');
  });

  it('leaves /cua, implicit computer-use and ordinary chat routing untouched', () => {
    const src = chat();
    const submit = submitSliceOf(src);
    // /cua branch still runs before the natural workflow branch.
    expect(submit.indexOf('parseCuaCommand(text)')).toBeLessThan(submit.indexOf('matchWorkflowExecutionIntent(text)'));
    expect(submit).toContain('if (cua || implicitCua)');
    expect(submit).toContain('openCuaPanel()');
    // Implicit CUA classifier still consulted at exactly the same two composer points.
    expect(src.split('isImplicitCuaRequest(').length - 1).toBe(2);
    // Ordinary send path still intact after the learn/workflow branches.
    expect(submit.indexOf('const slashMatch =')).toBeGreaterThan(submit.indexOf('matchWorkflowExecutionIntent(text)'));
    expect(submit).toContain('onSendMessage(text, { replyToMessageId: prevReply, attachments: prevAtt');
    // Spotify/composer send wiring untouched.
    expect(src).toContain("'composer-send-btn'");
  });

  it('keeps the 48px composer anchored at 512px', () => {
    const src = chat();
    expect(src).toContain('max-w-[512px]');
    expect(src).toContain('min-h-[48px]');
  });
});

describe('Show-it plumbing through App and ProjectsView (source contracts)', () => {
  it('opens the browser workspace tab for Show it from both chats', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('const openBrowserForLearn');
    const openSlice = app.slice(app.indexOf('const openBrowserForLearn'), app.indexOf('useEffect(() => {', app.indexOf('const openBrowserForLearn')));
    expect(openSlice).toContain("setWorkspaceTab('browser')");
    expect(openSlice).toContain('setWorkspaceOpen(true)');
    expect(app.split('onOpenBrowserForLearn={openBrowserForLearn}').length - 1).toBe(2);
    const projects = read('src/components/ProjectsView.tsx');
    expect(projects).toContain('onOpenBrowserForLearn={onOpenBrowserForLearn}');
    expect(projects).toContain('learnReview={learnReview}');
    expect(projects).toContain('<ChatView');
    expect(projects).not.toContain('matchWorkflowExecutionIntent');
    expect(app).not.toContain('matchWorkflowExecutionIntent');
  });

  it('on Stop & Save closes the workspace and opens the review panel; on Cancel only closes', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('LEARN_RECORDING_STOPPED_EVENT');
    expect(app).toContain('LEARN_RECORDING_CANCELLED_EVENT');
    const stoppedAt = app.indexOf('const onStopped');
    const cancelledAt = app.indexOf('const onCancelled');
    expect(stoppedAt).toBeGreaterThan(-1);
    const stopped = app.slice(stoppedAt, cancelledAt);
    expect(stopped).toContain('setWorkspaceOpen(false)');
    expect(stopped).toContain('setLearnReview(');
    expect(stopped).toContain('nonce: learnReviewNonceRef.current');
    const cancelled = app.slice(cancelledAt, app.indexOf('window.addEventListener(LEARN_RECORDING_STOPPED_EVENT'));
    expect(cancelled).toContain('setWorkspaceOpen(false)');
    expect(cancelled).not.toContain('setLearnReview(');
    expect(app.split('learnReview={learnReview}').length - 1).toBe(2);
  });

  it('forwards workflowId from both App send handlers into api.sendMessage', () => {
    const app = read('src/App.tsx');
    expect(app.split('workflowId?: string').length - 1).toBe(2);
    expect(app).toContain('api.sendMessage(activeMainConvId, { content, ...opts })');
    expect(app).toContain('api.sendMessage(conversationId, { content, projectId, ...opts })');
  });
});
