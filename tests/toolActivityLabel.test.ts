import { describe, expect, it } from 'vitest';
import { readableStepLabel, readableToolLabel } from '../src/lib/toolActivity';

describe('tool activity labels', () => {
  it('shows tool names instead of correlation IDs', () => {
    expect(readableToolLabel('call_00_yf47x9', 'web_search')).toBe('web_search');
    expect(readableToolLabel('call_abc')).toBe('Tool action');
    expect(readableToolLabel(undefined, 'browser_control')).toBe('browser_control');
    expect(readableStepLabel('call_old', 'terminal')).toBe('Tool action');
    expect(readableStepLabel('call_old', 'web_search')).toBe('web_search');
  });
});
