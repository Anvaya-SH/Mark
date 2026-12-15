import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { CuaPanel } from '../src/components/CuaPanel';
import { LearnPanel, learnEmptyLibraryCopy, learnStepDetail, resolveLearnRecordingPoll } from '../src/components/LearnPanel';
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

const secretStep: LearnedWorkflowStep = { id: 'sec1', kind: 'fill_secret', label: 'Password field' };

describe('CuaPanel unverified copy never invents an error or an off state', () => {
  it('without status and without an error, says refresh-to-check and unknown platform', () => {
    const html = renderToStaticMarkup(<CuaPanel status={null} onEmergencyStop={() => {}} />);
    expect(html).toContain('verify — refresh to check');
    expect(html).toContain('Unknown — couldn');
    expect(html).not.toContain('check the error above');
    expect(html).not.toMatch(/>Off</);
    expect(html).not.toContain('Host control off — read-only');
  });

  it('with an error present, keeps pointing at the error above', () => {
    const html = renderToStaticMarkup(<CuaPanel status={null} error="offline" onEmergencyStop={() => {}} />);
    expect(html).toContain('verify — refresh, or check the error above');
    expect(html).toContain('Unavailable');
    expect(html).toContain('offline');
    expect(html).not.toMatch(/>Off</);
  });

  it('still reads verified off/on states from a present status object', () => {
    const allowed = renderToStaticMarkup(
      <CuaPanel
        status={{ ok: true, platform: 'linux', actions: ['screenshot'], hostControlAllowed: true, aborted: false }}
        onEmergencyStop={() => {}}
      />
    );
    expect(allowed).toContain('Host control allowed');
    expect(allowed).toContain('>Off</');
    expect(cuaSrc()).toContain('data-testid="cua-emergency-stop-btn"');
  });
});

describe('LearnPanel recording poll-failure retention (pure resolver)', () => {
  it('a failed poll retains the previous active recording', () => {
    const prev = recording();
    expect(resolveLearnRecordingPoll(prev, null, true)).toBe(prev);
    expect(resolveLearnRecordingPoll(prev, undefined, true)).toBe(prev);
    expect(resolveLearnRecordingPoll(null, null, true)).toBeNull();
  });

  it('a successful poll is authoritative in both directions', () => {
    const next = recording({ sessionId: 'rec-2', stepCount: 5 });
    expect(resolveLearnRecordingPoll(recording(), next, false)).toBe(next);
    expect(resolveLearnRecordingPoll(recording(), recording({ active: false }), false)).toBeNull();
    expect(resolveLearnRecordingPoll(null, undefined, false)).toBeNull();
  });

  it('wires the failed-poll path to retention plus an honest unknown note', () => {
    const src = learnSrc();
    const refreshAt = src.indexOf('const refreshRecording');
    const slice = src.slice(refreshAt, src.indexOf('// Check live recording status', refreshAt));
    expect(slice).toContain('resolveLearnRecordingPoll(prev, null, true)');
    expect(slice).toContain('setRecordingStatusUnknown(true)');
    expect(slice).toContain('setRecordingStatusUnknown(false)');
    expect(slice).not.toContain('setRecordingState(null)');
    expect(src).toContain('data-testid="learn-recording-status-unknown"');
    expect(src).toContain('nothing was stopped');
    expect(src).toContain('last known recording');
  });
});

describe('LearnPanel stop/cancel still-active honesty', () => {
  it('stop says nothing was saved, offers retry/inspect, and only then dispatches', () => {
    const src = learnSrc();
    const slice = src.slice(src.indexOf('const stopActiveRecording'), src.indexOf('const cancelActiveRecording'));
    expect(slice).toContain('still active');
    expect(slice).toContain('nothing was saved or sent to review');
    expect(slice).toContain('Try Stop & Save again, or Resume Show it to inspect it');
    expect(slice.indexOf('still active')).toBeLessThan(slice.indexOf('dispatchLearnRecordingStopped('));
    expect(slice).toContain('may still be active');
  });

  it('cancel says it was not cancelled and does not dispatch while still active', () => {
    const src = learnSrc();
    const slice = src.slice(src.indexOf('const cancelActiveRecording'), src.indexOf('const saveWorkflow'));
    expect(slice).toContain('still active');
    expect(slice).toContain('it was not cancelled');
    expect(slice).toContain('Resume Show it to inspect it');
    expect(slice.indexOf('still active')).toBeLessThan(slice.indexOf('dispatchLearnRecordingCancelled()'));
    expect(slice).toContain('may still be active');
  });
});

describe('LearnPanel duplicate-save prevention and per-action busy labels', () => {
  it('guards both saves synchronously with a ref, cleared in finally', () => {
    const src = learnSrc();
    expect(src).toContain('const savingRef = useRef(false);');
    expect(src.split('|| savingRef.current) return').length - 1).toBeGreaterThanOrEqual(2);
    expect(src.split('savingRef.current = true;').length - 1).toBeGreaterThanOrEqual(2);
    expect(src.split('savingRef.current = false;').length - 1).toBeGreaterThanOrEqual(2);
    expect(src).toContain('disabled={saving || !name.trim() || !instructions.trim()}');
  });

  it('labels every async action busy while it runs (text and aria-busy)', () => {
    const src = learnSrc();
    expect(src).toContain("'Saving & running…'");
    expect(src).toContain("'Cancelling…'");
    expect(src).toContain("'Running…'");
    expect(src).toContain("'Deleting…'");
    expect(src).toContain("'Starting…'");
    expect(src).toContain("aria-busy={savingAction === 'run' || undefined}");
    expect(src).toContain("aria-busy={savingAction === 'save' || undefined}");
    expect(src).toContain("aria-busy={savingAction === 'review' || undefined}");
    expect(src).toContain("aria-busy={recordingBusyAction === 'stop' || undefined}");
    expect(src).toContain("aria-busy={recordingBusyAction === 'cancel' || undefined}");
    expect(src).toContain('aria-busy={showBusy || undefined}');
    expect(src).toContain('aria-busy={runningId === workflow.id || undefined}');
    expect(src).toContain('aria-busy={deletingId === workflow.id || undefined}');
  });

  it('disables every row delete while any delete is in flight', () => {
    const src = learnSrc();
    expect(src).toContain('disabled={deletingId !== null}');
    expect(src).toContain('if (deletingId) return;');
  });

  it('says saved-but-not-run when Save & Run has no run handler wired', () => {
    expect(learnSrc()).toContain('Saved, but not run');
  });
});

describe('LearnPanel labels and empty states', () => {
  it('associates the search field with a real label element', () => {
    const html = renderToStaticMarkup(<LearnPanel onClose={() => {}} />);
    expect(html).toContain('for="learn-search"');
    expect(html).toContain('id="learn-search"');
    expect(html).toContain('data-testid="learn-search-input"');
  });

  it('every teach/review/search input has a matching htmlFor label', () => {
    const src = learnSrc();
    for (const id of ['learn-search', 'learn-teach-name', 'learn-teach-aliases', 'learn-teach-instructions', 'learn-review-name', 'learn-review-aliases', 'learn-review-instructions']) {
      expect(src).toContain(`htmlFor="${id}"`);
      expect(src).toContain(`id="${id}"`);
    }
  });

  it('empty copy distinguishes a no-match search from an empty library', () => {
    expect(learnEmptyLibraryCopy('')).toBe('No saved workflows yet. Teach by text, or Show it in the browser, to save your first one.');
    expect(learnEmptyLibraryCopy('  acme ')).toBe('No workflows match “acme”. Clear the search to see all saved workflows.');
    expect(learnEmptyLibraryCopy('acme')).not.toContain('No saved workflows yet');
    expect(learnSrc()).toContain('{learnEmptyLibraryCopy(query)}');
    expect(learnSrc()).toContain('data-testid="learn-empty-state"');
  });

  it('keeps the last loaded list under a load error instead of clearing it', () => {
    const src = learnSrc();
    const loadAt = src.indexOf('const loadWorkflows');
    const slice = src.slice(loadAt, src.indexOf('useEffect(() => {', loadAt));
    expect(slice).toContain('setListError');
    expect(slice).not.toContain('setWorkflows([])');
  });
});

describe('LearnPanel safety copy stays intact', () => {
  it('secret steps render redacted, never with a value', () => {
    expect(learnStepDetail(secretStep)).toBe('Redacted — secret');
    const html = renderToStaticMarkup(<LearnPanel initialView="review" reviewSteps={[secretStep]} onClose={() => {}} />);
    expect(html).toContain('learn-step-redacted-sec1');
    expect(html).toContain('Redacted — secret');
  });

  it('verification-paused recording copy is unchanged and never auto-solves', () => {
    const html = renderToStaticMarkup(
      <LearnPanel initialRecording={recording({ pausedForVerification: true })} onClose={() => {}} onOpenBrowserForLearn={() => {}} />
    );
    expect(html).toContain('Recording paused for verification');
    expect(html).toContain('Paused for your verification — complete it in the browser, then continue.');
  });
});
