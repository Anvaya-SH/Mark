import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { CuaPanel } from '../src/components/CuaPanel';
import { LearnPanel } from '../src/components/LearnPanel';
import type { LearnRecordingState, LearnedWorkflowStep } from '../shared/types';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const cuaSrc = () => read('src/components/CuaPanel.tsx');
const learnSrc = () => read('src/components/LearnPanel.tsx');

const recording = (over: Partial<LearnRecordingState> = {}): LearnRecordingState => ({
  active: true,
  sessionId: 'rec-1',
  startedAt: 1,
  tabId: 'tab-1',
  stepCount: 3,
  steps: [],
  ...over,
});

const plainStep: LearnedWorkflowStep = { id: 's1', kind: 'fill', label: 'Client name field', value: 'Acme' };

describe('CuaPanel state honesty (never asserts unverified state)', () => {
  it('shows unverified permission/stop/actions when status is null and not loading', () => {
    const html = renderToStaticMarkup(<CuaPanel status={null} error="offline" onEmergencyStop={() => {}} />);
    expect(html).toContain('verify — refresh, or check the error above');
    expect(html).toContain('Unknown — couldn');
    expect(html).toContain('check available actions yet');
    expect(html).toContain('Unavailable');
    expect(html).toContain('offline');
    expect(html).not.toContain('Host control off — read-only');
    expect(html).not.toContain('None reported on this device yet');
    expect(html).not.toContain('data-testid="cua-host-control-off-note"');
    expect(html).not.toMatch(/>Off</);
  });

  it('shows checking states and a busy, motion-safe refresh while loading', () => {
    const html = renderToStaticMarkup(<CuaPanel status={null} loading onRefresh={() => {}} onEmergencyStop={() => {}} />);
    expect(html).toContain('Detecting…');
    expect(html).toContain('Checking…');
    expect(html).toContain('Checking available actions…');
    expect(html).not.toMatch(/>Off</);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('Refreshing computer control status…');
    expect(html).toContain('motion-safe:animate-spin');
    expect(html).toContain('disabled=""');
  });

  it('keeps verified off/on wording when a status object is present', () => {
    const off = renderToStaticMarkup(
      <CuaPanel
        status={{ ok: false, platform: '', actions: [], hostControlAllowed: false, aborted: true, error: 'driver missing' }}
        onOpenSettings={() => {}}
        onEmergencyStop={() => {}}
      />
    );
    expect(off).toContain('Host control off — read-only');
    expect(off).toContain('None reported on this device yet');
    expect(off).toContain('data-testid="cua-host-control-off-note"');
    expect(off).toContain('Emergency Stop is on');

    const allowed = renderToStaticMarkup(
      <CuaPanel
        status={{ ok: true, platform: 'linux', actions: ['screenshot'], hostControlAllowed: true, aborted: false }}
        onEmergencyStop={() => {}}
      />
    );
    expect(allowed).toContain('Host control allowed');
    expect(allowed).toContain('>Off</');
  });
});

describe('CuaPanel density, phone overflow and accessibility', () => {
  it('caps height with a single internal scroll like LearnPanel and wraps long unbroken values', () => {
    const html = renderToStaticMarkup(
      <CuaPanel
        status={{
          ok: true,
          platform: 'a'.repeat(120),
          actions: ['a_very_long_unbroken_action_name_that_exceeds_a_phone_width'],
          hostControlAllowed: true,
          aborted: false,
        }}
        emergencyBusy
        onEmergencyStop={() => {}}
      />
    );
    expect(html).toContain('a'.repeat(120));
    expect(html).toContain('Stopping…');
    expect(html).toContain('aria-describedby="cua-stop-state-text"');
    expect(html).toContain('id="cua-stop-state-text"');
    expect(html).toContain('aria-live="polite"');
    const src = cuaSrc();
    expect(src).toContain('w-full max-w-full min-w-0 mark-scroll max-h-[60dvh] overflow-y-auto');
    expect(src).toContain('[overflow-wrap:anywhere]');
    expect(src).not.toContain('--text-tertiary');
    expect(src).toContain('bg-[var(--system-red)]');
    expect(src).toContain('text-[var(--text-primary-on)]');
    expect(src).not.toContain('bg-rose-600');
  });

  it('uses a real heading for the panel title', () => {
    const html = renderToStaticMarkup(<CuaPanel status={null} onEmergencyStop={() => {}} />);
    expect(html).toContain('<h2');
    expect(html).toContain('Computer control');
  });
});

describe('LearnPanel recording state honesty', () => {
  it('renders active, singular/plural and paused-for-verification states honestly', () => {
    const active = renderToStaticMarkup(
      <LearnPanel initialRecording={recording()} onClose={() => {}} onOpenBrowserForLearn={() => {}} onShowIt={() => {}} />
    );
    expect(active).toContain('Recording in progress');
    expect(active).toContain('3 steps captured');
    expect(active.split('Resume Show it').length - 1).toBeGreaterThanOrEqual(2);
    expect(active).not.toContain('learn-active-recording-paused-note');

    const one = renderToStaticMarkup(
      <LearnPanel initialRecording={recording({ stepCount: 1 })} onClose={() => {}} onOpenBrowserForLearn={() => {}} />
    );
    expect(one).toContain('1 step captured');
    expect(one).not.toContain('1 steps captured');

    const paused = renderToStaticMarkup(
      <LearnPanel initialRecording={recording({ pausedForVerification: true })} onClose={() => {}} onOpenBrowserForLearn={() => {}} />
    );
    expect(paused).toContain('Recording paused for verification');
    expect(paused).not.toContain('Recording in progress');
    expect(paused).toContain('data-testid="learn-active-recording-paused-note"');
    expect(paused).toContain('Paused for your verification');
  });

  it('disables Resume when no browser opener is wired, instead of a silent no-op', () => {
    const src = learnSrc();
    expect(src).toContain('disabled={!onOpenBrowserForLearn}');
    expect(src).toContain("recordingState?.active && !onOpenBrowserForLearn");
    const html = renderToStaticMarkup(<LearnPanel initialRecording={recording()} onClose={() => {}} />);
    expect(html).toContain('data-testid="learn-active-recording-resume-btn"');
  });

  it('never clears a known recording on a transient refresh failure and ignores stale polls', () => {
    const src = learnSrc();
    const refreshAt = src.indexOf('const refreshRecording');
    const refreshSlice = src.slice(refreshAt, src.indexOf('// Check live recording status', refreshAt));
    expect(refreshSlice).toContain('api.getLearnRecordingStatus()');
    expect(refreshSlice).toContain('recordingRequestRef');
    expect(refreshSlice).not.toContain('setRecordingState(null)');
    expect(src).toContain('visibilitychange');
    expect(src).toContain('document.hidden');
    expect(src).toContain('await refreshRecording()');
  });

  it('does not dispatch stopped/cancelled or enter review while the server still reports active', () => {
    const src = learnSrc();
    const stopSlice = src.slice(src.indexOf('const stopActiveRecording'), src.indexOf('const cancelActiveRecording'));
    expect(stopSlice).toContain('res.state?.active');
    expect(stopSlice).toContain('still active');
    expect(stopSlice.indexOf('still active')).toBeLessThan(stopSlice.indexOf('dispatchLearnRecordingStopped('));
    const cancelSlice = src.slice(src.indexOf('const cancelActiveRecording'), src.indexOf('const saveWorkflow'));
    expect(cancelSlice).toContain('api.cancelLearnRecording()');
    expect(cancelSlice.indexOf('still active')).toBeLessThan(cancelSlice.indexOf('dispatchLearnRecordingCancelled()'));
  });

  it('labels stop vs cancel and save vs save-and-run busy states separately', () => {
    const src = learnSrc();
    expect(src).toContain("recordingBusyAction === 'stop'");
    expect(src).toContain("recordingBusyAction === 'cancel'");
    expect(src).toContain("'Cancelling…'");
    expect(src).toContain("savingAction === 'run'");
    expect(src).toContain("savingAction === 'save'");
    expect(src).toContain("savingAction === 'review'");
    expect(src).not.toContain('setSaving(true)');
    expect(src).not.toContain('setSaving(false)');
    expect(src).not.toContain('setRecordingBusy(true)');
  });

  it('guards workflow searches against out-of-order responses and shows loading immediately', () => {
    const src = learnSrc();
    expect(src).toContain('workflowRequestRef');
    const effectAt = src.indexOf('const timer = window.setTimeout');
    expect(src.slice(effectAt - 200, effectAt)).toContain('setLoading(true)');
    expect(src).toContain('aria-busy={loading || undefined}');
  });
});

describe('LearnPanel labels, density and phone overflow', () => {
  it('associates visible labels with teach fields via htmlFor/id', () => {
    const html = renderToStaticMarkup(<LearnPanel initialView="teach" initialInstructions="Reply" onClose={() => {}} />);
    expect(html).toContain('<h2');
    expect(html).toContain('for="learn-teach-name"');
    expect(html).toContain('id="learn-teach-name"');
    expect(html).toContain('for="learn-teach-aliases"');
    expect(html).toContain('id="learn-teach-aliases"');
    expect(html).toContain('for="learn-teach-instructions"');
    expect(html).toContain('id="learn-teach-instructions"');
    expect(html).not.toContain('aria-label="Workflow name"');
    expect(html).not.toContain('aria-label="Workflow aliases"');
    expect(html).not.toContain('aria-label="Workflow instructions"');
  });

  it('associates visible labels with review fields and names step deletes by their label', () => {
    const html = renderToStaticMarkup(
      <LearnPanel initialView="review" reviewSteps={[plainStep]} suggestedInstructions="Do it" onClose={() => {}} />
    );
    expect(html).toContain('for="learn-review-name"');
    expect(html).toContain('id="learn-review-name"');
    expect(html).toContain('for="learn-review-aliases"');
    expect(html).toContain('for="learn-review-instructions"');
    expect(html).toContain('aria-label="Delete step 1: Client name field"');
    expect(html).toContain('title="Client name field"');
  });

  it('uses one panel scroll instead of nested list scroll traps on phones', () => {
    const src = learnSrc();
    expect(src).toContain('mark-scroll max-h-[60dvh] overflow-y-auto');
    expect(src).not.toContain('max-h-[300px]');
    expect(src).not.toContain('max-h-[240px]');
    expect(src).toContain('title={workflow.name}');
    expect(src).toContain('title={workflow.description}');
    expect(src).toContain('max-w-[38%] truncate');
    expect(src).toContain('title={detail}');
  });

  it('keeps delete confirmation and run availability honest in the accessible name/state', () => {
    const src = learnSrc();
    expect(src).toContain("'Confirm delete ' + workflow.name");
    expect(src).toContain("disabled={runningId !== null}");
    expect(src).toContain('if (deletingId) return;');
  });
});
