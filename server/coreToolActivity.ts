import type { ToolRunStep } from '../shared/types.ts';
import type { MarkCoreToolEvent } from './markCoreClient.ts';

/** Merge lifecycle events by call ID, not tool name: the same tool may run more than once. */
export function mergeCoreToolEvent(
  steps: ToolRunStep[],
  event: MarkCoreToolEvent,
  fallbackId: string,
  final = false,
): void {
  const index = event.id ? steps.findIndex((step) => step.id === event.id) : -1;
  const previous = index === -1 ? undefined : steps[index];
  const label = event.label && event.label !== event.id && !/^call_[\w-]+$/i.test(event.label)
    ? event.label
    : event.tool;
  const step: ToolRunStep = {
    ...previous,
    id: event.id || fallbackId,
    tool: 'terminal',
    label: label && !/^call_[\w-]+$/i.test(label) ? label : 'Tool action',
    status: event.status === 'error' ? 'error' : final || event.status === 'done' ? 'done' : 'running',
    ...(event.output !== undefined ? { output: event.output } : {}),
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
  };
  if (index === -1) steps.push(step);
  else steps[index] = step;
}
