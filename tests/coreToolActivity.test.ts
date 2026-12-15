import { describe, expect, it } from 'vitest';
import type { ToolRunStep } from '../shared/types.ts';
import { mergeCoreToolEvent } from '../server/coreToolActivity.ts';

describe('Mark Core tool activity', () => {
  it('shows tool names and updates each call in place', () => {
    const steps: ToolRunStep[] = [];
    mergeCoreToolEvent(steps, { id: 'call_a', tool: 'web_search', status: 'running' }, 'unused');
    mergeCoreToolEvent(steps, { id: 'call_b', tool: 'web_search', status: 'running' }, 'unused');
    mergeCoreToolEvent(steps, { id: 'call_a', tool: 'web_search', status: 'done' }, 'unused');
    mergeCoreToolEvent(steps, { id: 'call_c', tool: 'browser_control', status: 'running' }, 'unused');
    expect(steps.map(({ id, label, status }) => ({ id, label, status }))).toEqual([
      { id: 'call_a', label: 'web_search', status: 'done' },
      { id: 'call_b', label: 'web_search', status: 'running' },
      { id: 'call_c', label: 'browser_control', status: 'running' },
    ]);
  });

  it('reconciles the final event history without duplicate calls', () => {
    const steps: ToolRunStep[] = [];
    const start = { id: 'call_a', tool: 'web_search', status: 'running' };
    const done = { id: 'call_a', tool: 'web_search', status: 'done', output: 'Found results', durationMs: 23 };
    mergeCoreToolEvent(steps, start, 'unused');
    mergeCoreToolEvent(steps, done, 'unused');
    mergeCoreToolEvent(steps, start, 'unused', true);
    mergeCoreToolEvent(steps, done, 'unused', true);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ label: 'web_search', status: 'done', output: 'Found results', durationMs: 23 });
  });

  it('prefers the actual tool name to an opaque call ID', () => {
    const steps: ToolRunStep[] = [];
    mergeCoreToolEvent(steps, { id: 'call_123', tool: 'browser_control', label: 'call_123' }, 'unused');
    expect(steps[0].label).toBe('browser_control');
  });

  it('retains errors and handles non-streaming events without IDs', () => {
    const steps: ToolRunStep[] = [];
    mergeCoreToolEvent(steps, { tool: 'workspace_inspect', label: 'Inspected workspace', status: 'done' }, 'generated', true);
    mergeCoreToolEvent(steps, { id: 'call_error', tool: 'browser_control', status: 'error' }, 'unused', true);
    expect(steps.map(({ id, label, status }) => ({ id, label, status }))).toEqual([
      { id: 'generated', label: 'Inspected workspace', status: 'done' },
      { id: 'call_error', label: 'browser_control', status: 'error' },
    ]);
  });
});
