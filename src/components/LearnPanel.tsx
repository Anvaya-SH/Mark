
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { LearnedWorkflow, LearnedWorkflowSource, LearnedWorkflowStep, LearnRecordingState } from '@shared/types';
import { api } from '../lib/api';
import { Badge, Button } from './ui/Button';
import { Input } from './ui/fields';
import { MarkBackIcon, MarkCloseIcon, MarkDeleteIcon, MarkGlobeIcon, MarkSearchIcon, MarkSparkleIcon } from './MarkIcons';

export const LEARN_RECORDING_STOPPED_EVENT = 'mark:learn-recording-stopped';
export const LEARN_RECORDING_CANCELLED_EVENT = 'mark:learn-recording-cancelled';

export interface LearnRecordingStoppedDetail {
  steps: LearnedWorkflowStep[];
  suggestedInstructions: string;
  state?: LearnRecordingState;
}

export interface LearnReviewData {
  steps: LearnedWorkflowStep[];
  suggestedInstructions?: string;
}

export function dispatchLearnRecordingStopped(detail: LearnRecordingStoppedDetail): void {
  try {
    window.dispatchEvent(new CustomEvent<LearnRecordingStoppedDetail>(LEARN_RECORDING_STOPPED_EVENT, { detail }));
  } catch {
    // No window (tests / SSR) — the panel simply never opens.
  }
}

export function dispatchLearnRecordingCancelled(): void {
  try {
    window.dispatchEvent(new CustomEvent(LEARN_RECORDING_CANCELLED_EVENT));
  } catch {
    // ignore
  }
}

export function learnSourceLabel(source: LearnedWorkflowSource | string): string {
  if (source === 'text') return 'Text';
  if (source === 'show') return 'Shown';
  return 'Mixed';
}

/** Secret steps are never shown with their value — always as a redacted marker. */
export function isSecretLearnStep(step: LearnedWorkflowStep): boolean {
  return step.kind === 'fill_secret' || Boolean(step.secretHint);
}

export function learnStepDetail(step: LearnedWorkflowStep): string {
  if (isSecretLearnStep(step)) {
    return 'Redacted' + (step.secretHint ? ' — ' + step.secretHint : ' — secret');
  }
  const parts = [step.value, step.url, step.key].filter((part) => typeof part === 'string' && part.trim());
  return parts.join(' · ');
}

export function parseLearnAliases(text: string): string[] {
  return text.split(',').map((alias) => alias.trim()).filter(Boolean);
}

/** Remove exactly one captured step by index — steps may share an id. */
export function removeLearnStepAt(steps: LearnedWorkflowStep[], index: number): LearnedWorkflowStep[] {
  return steps.filter((_, i) => i !== index);
}

/**
 * Recording poll resolution: a successful poll is authoritative (inactive
 * clears the banner), but a FAILED poll must never clear a known active
 * recording — the previous state is retained until a poll succeeds.
 */
export function resolveLearnRecordingPoll(
  previous: LearnRecordingState | null,
  fetched: LearnRecordingState | null | undefined,
  failed: boolean
): LearnRecordingState | null {
  if (failed) return previous ?? null;
  return fetched?.active ? fetched : null;
}

/** Empty-library copy: a no-match search must not claim nothing is saved. */
export function learnEmptyLibraryCopy(query: string): string {
  const q = query.trim();
  return q
    ? `No workflows match “${q}”. Clear the search to see all saved workflows.`
    : 'No saved workflows yet. Teach by text, or Show it in the browser, to save your first one.';
}

export type LearnPanelView = 'library' | 'teach' | 'review';

export interface LearnPanelProps {
  initialView?: LearnPanelView;
  initialInstructions?: string;
  editingWorkflow?: LearnedWorkflow | null;
  reviewSteps?: LearnedWorkflowStep[];
  suggestedInstructions?: string;
  /** Recording state known at open; the panel still re-checks live status on mount. */
  initialRecording?: LearnRecordingState | null;
  onClose?: () => void;
  onOpenBrowserForLearn?: () => void;
  /** ChatView supplies start-recording + open-browser; the panel falls back to the same calls itself. */
  onShowIt?: () => void | Promise<void>;
  onRunWorkflow?: (workflow: LearnedWorkflow) => void | Promise<boolean | void>;
}

const textareaClass =
  'w-full min-w-0 max-w-full resize-y rounded-[16px] border border-[var(--stroke-primary)] bg-[var(--composer-bg)] px-3.5 py-2.5 text-[14px] leading-[19px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)] focus:border-[var(--stroke-composer)]';

const fieldLabelClass = 'block text-[12.5px] font-medium text-[var(--text-secondary)]';

export const LearnPanel: React.FC<LearnPanelProps> = ({
  initialView,
  initialInstructions = '',
  editingWorkflow = null,
  reviewSteps,
  suggestedInstructions = '',
  initialRecording = null,
  onClose,
  onOpenBrowserForLearn,
  onShowIt,
  onRunWorkflow,
}) => {
  const [view, setView] = useState<LearnPanelView>(
    initialView ?? (reviewSteps && reviewSteps.length > 0 ? 'review' : 'library')
  );
  const [workflows, setWorkflows] = useState<LearnedWorkflow[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const [editing, setEditing] = useState<LearnedWorkflow | null>(editingWorkflow);
  const [name, setName] = useState(editingWorkflow?.name ?? '');
  const [aliasesText, setAliasesText] = useState(editingWorkflow?.aliases?.join(', ') ?? '');
  const [instructions, setInstructions] = useState(editingWorkflow?.instructions ?? initialInstructions);
  const [formError, setFormError] = useState<string | null>(null);
  const [savingAction, setSavingAction] = useState<'save' | 'run' | 'review' | null>(null);
  const saving = savingAction !== null;

  const [capturedSteps, setCapturedSteps] = useState<LearnedWorkflowStep[]>(reviewSteps ?? []);
  const [reviewInstructions, setReviewInstructions] = useState(suggestedInstructions);

  const [showBusy, setShowBusy] = useState(false);
  const [recordingState, setRecordingState] = useState<LearnRecordingState | null>(initialRecording?.active ? initialRecording : null);
  const [recordingBusyAction, setRecordingBusyAction] = useState<'stop' | 'cancel' | null>(null);
  const recordingBusy = recordingBusyAction !== null;
  const [recordingStatusUnknown, setRecordingStatusUnknown] = useState(false);
  // Synchronous duplicate-save guard: rendered disabled state alone can miss
  // a same-tick double click that lands before the busy state paints.
  const savingRef = useRef(false);
  // Latest-wins guards: a slow earlier poll/search must never overwrite a newer result.
  const recordingRequestRef = useRef(0);
  const workflowRequestRef = useRef(0);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadWorkflows = useCallback(async (q: string) => {
    const requestId = ++workflowRequestRef.current;
    setLoading(true);
    setListError(null);
    try {
      const res = await api.listWorkflows({ q: q.trim() || undefined, limit: 50 });
      if (requestId !== workflowRequestRef.current) return;
      setWorkflows(res.workflows || []);
    } catch (err) {
      if (requestId !== workflowRequestRef.current) return;
      setListError(err instanceof Error ? err.message : 'Could not load saved workflows.');
      // Keep the last loaded list under the error instead of flashing it away.
    } finally {
      if (requestId === workflowRequestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Show loading immediately on a new query instead of presenting stale results as current.
    setLoading(true);
    const timer = window.setTimeout(() => {
      void loadWorkflows(query);
    }, query ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [query, loadWorkflows]);

  const refreshRecording = useCallback(async (): Promise<LearnRecordingState | null> => {
    const requestId = ++recordingRequestRef.current;
    try {
      const res = await api.getLearnRecordingStatus();
      if (requestId !== recordingRequestRef.current) return null;
      const state = resolveLearnRecordingPoll(null, res.state, false);
      setRecordingState(state);
      setRecordingStatusUnknown(false);
      return state;
    } catch {
      // A transient failure must not hide a recording that is actually running:
      // keep the last known state visible until a later poll succeeds.
      setRecordingState((prev) => resolveLearnRecordingPoll(prev, null, true));
      setRecordingStatusUnknown(true);
      return null;
    }
  }, []);

  // Check live recording status when the panel opens, and keep it fresh while
  // open — a recording left running (modal closed / tab switched) must stay
  // visible here instead of silently continuing in the background.
  useEffect(() => {
    void refreshRecording();
    const onVisible = () => {
      if (!document.hidden) void refreshRecording();
    };
    document.addEventListener('visibilitychange', onVisible);
    const id = window.setInterval(() => {
      if (!document.hidden) void refreshRecording();
    }, 3000);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshRecording]);

  const goToLibrary = useCallback(() => {
    setFormError(null);
    setView('library');
    void loadWorkflows(query);
  }, [loadWorkflows, query]);

  const openTeach = useCallback(() => {
    setEditing(null);
    setName('');
    setAliasesText('');
    setInstructions(initialInstructions);
    setFormError(null);
    setView('teach');
  }, [initialInstructions]);

  const openEdit = useCallback((workflow: LearnedWorkflow) => {
    setEditing(workflow);
    setName(workflow.name);
    setAliasesText((workflow.aliases || []).join(', '));
    setInstructions(workflow.instructions || '');
    setFormError(null);
    setView('teach');
  }, []);

  const handleShowIt = useCallback(async () => {
    if (showBusy) return;
    // Already recording: reopen the browser cleanly instead of no-oping or
    // starting a second recording over the active one.
    if (recordingState?.active) {
      onOpenBrowserForLearn?.();
      return;
    }
    setShowBusy(true);
    setFormError(null);
    try {
      if (onShowIt) {
        await onShowIt();
      } else {
        await api.startLearnRecording();
        onOpenBrowserForLearn?.();
      }
      await refreshRecording();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not start showing it in the browser.');
    } finally {
      setShowBusy(false);
    }
  }, [onShowIt, onOpenBrowserForLearn, showBusy, recordingState, refreshRecording]);

  const resumeShowIt = useCallback(() => {
    onOpenBrowserForLearn?.();
  }, [onOpenBrowserForLearn]);

  const stopActiveRecording = useCallback(async () => {
    if (recordingBusy) return;
    setRecordingBusyAction('stop');
    setFormError(null);
    try {
      const res = await api.stopLearnRecording();
      setRecordingState(res.state?.active ? res.state : null);
      setRecordingStatusUnknown(false);
      if (res.state?.active) {
        setFormError(
          'Stop was requested, but the recording session is still active — nothing was saved or sent to review. Try Stop & Save again, or Resume Show it to inspect it.'
        );
        return;
      }
      const steps = res.steps || res.state?.steps || [];
      const suggested = res.suggestedInstructions || '';
      dispatchLearnRecordingStopped({ steps, suggestedInstructions: suggested, state: res.state });
      // In the real chat App remounts this panel in review via learnReview;
      // switch locally too so standalone use lands in review either way.
      setCapturedSteps(steps);
      setReviewInstructions(suggested);
      setName('');
      setAliasesText('');
      setView('review');
    } catch (err) {
      const message = err instanceof Error ? err.message : null;
      setFormError(
        message
          ? `Could not stop the recording — it may still be active: ${message}`
          : 'Could not stop the recording — it may still be active.'
      );
    } finally {
      setRecordingBusyAction(null);
    }
  }, [recordingBusy]);

  const cancelActiveRecording = useCallback(async () => {
    if (recordingBusy) return;
    setRecordingBusyAction('cancel');
    setFormError(null);
    try {
      const res = await api.cancelLearnRecording();
      setRecordingState(res.state?.active ? res.state : null);
      setRecordingStatusUnknown(false);
      if (res.state?.active) {
        setFormError(
          'Cancel was requested, but the recording session is still active — it was not cancelled. Try Cancel again, or Resume Show it to inspect it.'
        );
        return;
      }
      dispatchLearnRecordingCancelled();
    } catch (err) {
      const message = err instanceof Error ? err.message : null;
      setFormError(
        message
          ? `Could not cancel the recording — it may still be active: ${message}`
          : 'Could not cancel the recording — it may still be active.'
      );
    } finally {
      setRecordingBusyAction(null);
    }
  }, [recordingBusy]);

  const saveWorkflow = useCallback(
    async (runAfter: boolean) => {
      const trimmedName = name.trim();
      const trimmedInstructions = instructions.trim();
      if (!trimmedName || !trimmedInstructions || saving || savingRef.current) return;
      savingRef.current = true;
      setSavingAction(runAfter ? 'run' : 'save');
      setFormError(null);
      try {
        const payload = {
          name: trimmedName,
          aliases: parseLearnAliases(aliasesText),
          source: (editing?.source ?? 'text') as LearnedWorkflowSource,
          instructions: trimmedInstructions,
          ...(editing ? { steps: editing.steps || [] } : {}),
        };
        const saved = editing
          ? (await api.updateWorkflow(editing.id, payload)).workflow
          : (await api.createWorkflow(payload)).workflow;
        // Remember the saved workflow so a failed run retries as an update, not a duplicate.
        setEditing(saved);
        if (runAfter && onRunWorkflow) {
          const ok = await onRunWorkflow(saved);
          if (ok !== false) onClose?.();
          return;
        }
        if (runAfter) {
          // Saved (editing now points at it, so a retry updates rather than
          // duplicates) but honestly not run: this view cannot run it.
          setFormError('Saved, but not run — this view has no run handler wired. Use Run from the library in chat.');
          return;
        }
        setEditing(null);
        goToLibrary();
      } catch (err) {
        setFormError(err instanceof Error ? err.message : 'Could not save this workflow.');
      } finally {
        savingRef.current = false;
        setSavingAction(null);
      }
    },
    [aliasesText, editing, goToLibrary, instructions, name, onClose, onRunWorkflow, saving]
  );

  const saveReviewedWorkflow = useCallback(async () => {
    const trimmedName = name.trim();
    if (!trimmedName || saving || savingRef.current) return;
    savingRef.current = true;
    setSavingAction('review');
    setFormError(null);
    try {
      await api.createWorkflow({
        name: trimmedName,
        aliases: parseLearnAliases(aliasesText),
        source: 'show',
        instructions: reviewInstructions.trim(),
        steps: capturedSteps,
      });
      setCapturedSteps([]);
      goToLibrary();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not save this workflow.');
    } finally {
      savingRef.current = false;
      setSavingAction(null);
    }
  }, [aliasesText, capturedSteps, goToLibrary, name, reviewInstructions, saving]);

  const handleRun = useCallback(
    async (workflow: LearnedWorkflow) => {
      if (!onRunWorkflow || runningId) return;
      setRunningId(workflow.id);
      setFormError(null);
      try {
        const ok = await onRunWorkflow(workflow);
        if (ok !== false) onClose?.();
      } catch (err) {
        setFormError(err instanceof Error ? err.message : 'Could not run this workflow.');
      } finally {
        setRunningId(null);
      }
    },
    [onClose, onRunWorkflow, runningId]
  );

  const handleDelete = useCallback(
    async (workflow: LearnedWorkflow) => {
      if (deletingId) return;
      if (confirmDeleteId !== workflow.id) {
        setConfirmDeleteId(workflow.id);
        return;
      }
      setDeletingId(workflow.id);
      setFormError(null);
      try {
        await api.deleteWorkflow(workflow.id);
        setConfirmDeleteId(null);
        await loadWorkflows(query);
      } catch (err) {
        setFormError(err instanceof Error ? err.message : 'Could not delete this workflow.');
      } finally {
        setDeletingId(null);
      }
    },
    [confirmDeleteId, deletingId, loadWorkflows, query]
  );

  const deleteCapturedStep = useCallback((index: number) => {
    setCapturedSteps((prev) => removeLearnStepAt(prev, index));
  }, []);

  const title = view === 'teach' ? (editing ? 'Edit workflow' : 'Teach by text') : view === 'review' ? 'Review shown steps' : 'Learned workflows';
  const recordingPaused = recordingState?.pausedForVerification === true;
  const recordingStepCount = recordingState?.stepCount ?? recordingState?.steps?.length ?? 0;

  return (
    <div
      data-testid="learn-panel"
      role="region"
      aria-label="Learned workflows"
      className="surface-panel modeT mb-2 w-full max-w-full rounded-[20px] border border-[var(--stroke-primary)] p-4 mark-scroll max-h-[60dvh] overflow-y-auto"
    >
      <div className="flex items-start gap-3">
        <div aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
          <MarkSparkleIcon size={16} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <h2 className="text-[15px] font-medium leading-[19px] text-[var(--text-primary)]">{title}</h2>
            <code className="font-mono text-[12px] text-[var(--color-info)]">/learn</code>
          </div>
          <p className="mt-0.5 text-[12.5px] leading-[17px] text-[var(--text-secondary)]">
            {view === 'library'
              ? 'Saved workflows you taught Mark — run, edit or delete them here.'
              : view === 'review'
                ? 'Shown in the browser — check each step, then name and save it as a workflow.'
                : 'Describe the steps once; Mark reuses them whenever you run this workflow.'}
          </p>
        </div>
        {onClose && (
          <Button
            type="button"
            size="sm"
            material="clear"
            bare
            className="!h-8 w-8 !px-0 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            onClick={onClose}
            aria-label="Close learned workflows"
            data-testid="learn-panel-close-btn"
            icon={<MarkCloseIcon size={13} />}
          />
        )}
      </div>

      {formError && (
        <div
          role="alert"
          data-testid="learn-form-error"
          className="mt-3 rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2 text-[12.5px] leading-[17px] text-[var(--text-secondary)]"
        >
          {formError}
        </div>
      )}

      {recordingState?.active && (
        <div
          data-testid="learn-active-recording-banner"
          role="region"
          aria-label="Active Show-it recording"
          className="mt-3 flex flex-wrap items-center gap-2 rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2.5"
        >
          <span className="flex shrink-0 items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
            <span aria-hidden="true" className={'size-2 shrink-0 rounded-full bg-rose-500' + (recordingPaused ? '' : ' motion-safe:animate-pulse')} />
            {recordingPaused ? 'Recording paused for verification' : 'Recording in progress'}
          </span>
          <span data-testid="learn-active-recording-steps" className="shrink-0 text-[12px] text-[var(--text-secondary)]">
            {recordingStepCount} {recordingStepCount === 1 ? 'step' : 'steps'} captured
          </span>
          {recordingPaused && (
            <span data-testid="learn-active-recording-paused-note" role="status" className="basis-full text-[11.5px] leading-[17px] text-[var(--system-orange)]">
              Paused for your verification — complete it in the browser, then continue.
            </span>
          )}
          <span className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
            <Button
              type="button"
              size="sm"
              material="tinted"
              disabled={!onOpenBrowserForLearn}
              onClick={resumeShowIt}
              data-testid="learn-active-recording-resume-btn"
            >
              Resume Show it
            </Button>
            <Button
              type="button"
              size="sm"
              material="clear"
              disabled={recordingBusy}
              aria-busy={recordingBusyAction === 'stop' || undefined}
              onClick={() => void stopActiveRecording()}
              data-testid="learn-active-recording-stop-btn"
            >
              {recordingBusyAction === 'stop' ? 'Saving…' : 'Stop & Save'}
            </Button>
            <Button
              type="button"
              size="sm"
              material="clear"
              disabled={recordingBusy}
              aria-busy={recordingBusyAction === 'cancel' || undefined}
              onClick={() => void cancelActiveRecording()}
              data-testid="learn-active-recording-cancel-btn"
            >
              {recordingBusyAction === 'cancel' ? 'Cancelling…' : 'Cancel'}
            </Button>
          </span>
        </div>
      )}

      {recordingStatusUnknown && (
        <p
          data-testid="learn-recording-status-unknown"
          role="status"
          className="mt-3 rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2 text-[12px] leading-[17px] text-[var(--text-secondary)]"
        >
          {recordingState?.active
            ? 'Status check failed — showing the last known recording until the next successful check.'
            : "Couldn't verify whether a Show-it recording is running — checking again automatically; nothing was stopped."}
        </p>
      )}

      {view === 'library' && (
        <div className="mt-3">
          <label htmlFor="learn-search" className="sr-only">Search workflows</label>
          <Input
            id="learn-search"
            size="md"
            className="w-full flex-1"
            value={query}
            onValueChange={setQuery}
            placeholder="Search workflows…"
            aria-label="Search workflows"
            data-testid="learn-search-input"
            start={<MarkSearchIcon size={14} />}
          />
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" material="tinted" onClick={openTeach} data-testid="learn-teach-text-btn">
              Teach by text
            </Button>
            <Button
              type="button"
              size="sm"
              material="clear"
              disabled={showBusy || !!(recordingState?.active && !onOpenBrowserForLearn)}
              aria-busy={showBusy || undefined}
              onClick={() => void handleShowIt()}
              data-testid="learn-show-it-btn"
              icon={<MarkGlobeIcon size={14} />}
            >
              {showBusy ? 'Starting…' : recordingState?.active ? 'Resume Show it' : 'Show it'}
            </Button>
          </div>

          <div data-testid="learn-workflow-list" aria-busy={loading || undefined} className="mt-3 space-y-1.5">
            {loading ? (
              <p data-testid="learn-loading" role="status" className="px-1 py-2 text-[12.5px] text-[var(--text-secondary)]">
                Loading workflows…
              </p>
            ) : listError ? (
              <p data-testid="learn-error" role="alert" className="px-1 py-2 text-[12.5px] text-[var(--text-secondary)]">
                {listError}
              </p>
            ) : workflows.length === 0 ? (
              <p data-testid="learn-empty-state" className="px-1 py-2 text-[12.5px] leading-[17px] text-[var(--text-secondary)]">
                {learnEmptyLibraryCopy(query)}
              </p>
            ) : (
              workflows.map((workflow) => (
                <div
                  key={workflow.id}
                  data-testid="learn-workflow-item"
                  data-workflow-id={workflow.id}
                  className="flex flex-wrap items-center gap-2 rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1 basis-[160px]">
                    <div title={workflow.name} className="truncate text-[13.5px] font-medium text-[var(--text-primary)]">{workflow.name}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <Badge>{learnSourceLabel(workflow.source)}</Badge>
                      <span className="text-[11.5px] text-[var(--text-tertiary)]">
                        {(workflow.steps || []).length} {(workflow.steps || []).length === 1 ? 'step' : 'steps'}
                      </span>
                      {workflow.runCount > 0 && (
                        <span className="text-[11.5px] text-[var(--text-tertiary)]">· {workflow.runCount} runs</span>
                      )}
                    </div>
                    {workflow.description && (
                      <p title={workflow.description} className="mt-0.5 truncate text-[11.5px] text-[var(--text-secondary)]">{workflow.description}</p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      material="tinted"
                      disabled={runningId !== null}
                      aria-busy={runningId === workflow.id || undefined}
                      onClick={() => void handleRun(workflow)}
                      data-testid={'learn-run-btn-' + workflow.id}
                      aria-label={'Run ' + workflow.name}
                    >
                      {runningId === workflow.id ? 'Running…' : 'Run'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      material="clear"
                      onClick={() => openEdit(workflow)}
                      data-testid={'learn-edit-btn-' + workflow.id}
                      aria-label={'Edit ' + workflow.name}
                    >
                      Edit
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      material="clear"
                      disabled={deletingId !== null}
                      aria-busy={deletingId === workflow.id || undefined}
                      onClick={() => void handleDelete(workflow)}
                      data-testid={'learn-delete-btn-' + workflow.id}
                      aria-label={confirmDeleteId === workflow.id ? 'Confirm delete ' + workflow.name : 'Delete ' + workflow.name}
                      className={confirmDeleteId === workflow.id ? 'text-[var(--system-red)]' : ''}
                    >
                      {deletingId === workflow.id ? 'Deleting…' : confirmDeleteId === workflow.id ? 'Confirm delete' : 'Delete'}
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>
          <p className="mt-2 text-[12px] leading-[17px] text-[var(--text-secondary)]">
            You can also run one from chat: run the workflow by name, e.g. run the Client Response workflow.
          </p>
        </div>
      )}

      {view === 'teach' && (
        <div className="mt-3 space-y-3">
          <Button
            type="button"
            size="sm"
            material="clear"
            bare
            className="!h-8 !px-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            onClick={goToLibrary}
            data-testid="learn-back-btn"
            icon={<MarkBackIcon size={13} />}
          >
            Back
          </Button>
          <div>
            <label htmlFor="learn-teach-name" className={fieldLabelClass}>Name</label>
            <Input
              id="learn-teach-name"
              size="md"
              className="mt-1 w-full flex-1"
              value={name}
              onValueChange={setName}
              placeholder="e.g. Client Response"
              data-testid="learn-name-input"
            />
          </div>
          <div>
            <label htmlFor="learn-teach-aliases" className={fieldLabelClass}>Aliases / triggers</label>
            <Input
              id="learn-teach-aliases"
              size="md"
              className="mt-1 w-full flex-1"
              value={aliasesText}
              onValueChange={setAliasesText}
              placeholder="Comma-separated, e.g. client reply, Acme follow-up"
              data-testid="learn-aliases-input"
            />
          </div>
          <div>
            <label htmlFor="learn-teach-instructions" className={fieldLabelClass}>Instructions</label>
            <textarea
              id="learn-teach-instructions"
              className={textareaClass + ' mt-1'}
              rows={5}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="Describe the steps Mark should follow…"
              data-testid="learn-instructions-input"
            />
            <p className="mt-1 text-[12px] leading-[17px] text-[var(--text-secondary)]">
              Use {'{{parameter}}'} placeholders for values that change each run. Instructions can cover desktop,
              browser, agent or client tasks — Mark runs them as a background task when you run this workflow.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" material="clear" onClick={goToLibrary} data-testid="learn-cancel-btn">
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              material="clear"
              disabled={saving || !name.trim() || !instructions.trim()}
              aria-busy={savingAction === 'run' || undefined}
              onClick={() => void saveWorkflow(true)}
              data-testid="learn-save-run-btn"
            >
              {savingAction === 'run' ? 'Saving & running…' : 'Save & Run'}
            </Button>
            <Button
              type="button"
              size="sm"
              material="tinted"
              disabled={saving || !name.trim() || !instructions.trim()}
              aria-busy={savingAction === 'save' || undefined}
              onClick={() => void saveWorkflow(false)}
              data-testid="learn-save-btn"
              className="ml-auto"
            >
              {savingAction === 'save' ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      )}

      {view === 'review' && (
        <div className="mt-3 space-y-3" data-testid="learn-review-view">
          <div data-testid="learn-review-steps" className="space-y-1.5">
            {capturedSteps.length === 0 ? (
              <p className="px-1 py-2 text-[12.5px] text-[var(--text-secondary)]">No steps captured.</p>
            ) : (
              capturedSteps.map((step, index) => {
                const secret = isSecretLearnStep(step);
                const detail = learnStepDetail(step);
                const stepKey = step.id || 'step-' + index;
                return (
                  <div
                    key={stepKey + '-' + index}
                    data-testid="learn-review-step"
                    className="flex items-center gap-2 rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2"
                  >
                    <span className="w-5 shrink-0 text-center text-[11.5px] font-medium text-[var(--text-tertiary)]">{index + 1}</span>
                    <span title={step.kind} className="max-w-[38%] truncate rounded-full bg-[var(--fill-tertiary)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                      {step.kind}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span title={step.label} className="block truncate text-[13px] font-medium text-[var(--text-primary)]">{step.label}</span>
                      {detail && (
                        <span
                          title={detail}
                          className={'block truncate text-[11.5px] ' + (secret ? 'font-medium text-[var(--system-red)]' : 'text-[var(--text-secondary)]')}
                          data-testid={secret ? 'learn-step-redacted-' + stepKey : undefined}
                        >
                          {detail}
                        </span>
                      )}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      material="clear"
                      bare
                      className="!h-8 w-8 !px-0 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      onClick={() => deleteCapturedStep(index)}
                      aria-label={'Delete step ' + (index + 1) + (step.label ? ': ' + step.label : '')}
                      data-testid={'learn-step-delete-btn-' + stepKey}
                      icon={<MarkDeleteIcon size={13} />}
                    />
                  </div>
                );
              })
            )}
          </div>

          <div>
            <label htmlFor="learn-review-name" className={fieldLabelClass}>Workflow name</label>
            <Input
              id="learn-review-name"
              size="md"
              className="mt-1 w-full flex-1"
              value={name}
              onValueChange={setName}
              placeholder="Name this workflow…"
              data-testid="learn-name-input"
            />
          </div>
          <div>
            <label htmlFor="learn-review-aliases" className={fieldLabelClass}>Aliases / triggers</label>
            <Input
              id="learn-review-aliases"
              size="md"
              className="mt-1 w-full flex-1"
              value={aliasesText}
              onValueChange={setAliasesText}
              placeholder="Comma-separated, e.g. client reply, Acme follow-up"
              data-testid="learn-aliases-input"
            />
          </div>
          <div>
            <label htmlFor="learn-review-instructions" className={fieldLabelClass}>Instructions</label>
            <textarea
              id="learn-review-instructions"
              className={textareaClass + ' mt-1'}
              rows={4}
              value={reviewInstructions}
              onChange={(e) => setReviewInstructions(e.target.value)}
              placeholder="Suggested instructions from your demonstration…"
              data-testid="learn-review-instructions-input"
            />
            <p className="mt-1 text-[12px] leading-[17px] text-[var(--text-secondary)]">
              Suggested from your demonstration — edit it or add extra instructions before saving. Secret fields are
              saved redacted, never with their values.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" material="clear" onClick={goToLibrary} data-testid="learn-review-cancel-btn">
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              material="tinted"
              disabled={saving || !name.trim()}
              aria-busy={savingAction === 'review' || undefined}
              onClick={() => void saveReviewedWorkflow()}
              data-testid="learn-save-workflow-btn"
              className="ml-auto"
            >
              {savingAction === 'review' ? 'Saving…' : 'Save workflow'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};
