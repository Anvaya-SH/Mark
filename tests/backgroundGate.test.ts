import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createBackgroundGate,
  resolveBackgroundDurationsFromEnv,
  DEFAULT_BACKGROUND_IDLE_MS,
  DEFAULT_BACKGROUND_MAX_WAIT_MS,
  type BackgroundGate,
} from '../server/backgroundGate';

/** Start a foreground turn whose end the test controls explicitly. */
function startTurn(gate: BackgroundGate) {
  let finish!: (value: string) => void;
  const turn = gate.runForeground(() => new Promise<string>((resolve) => { finish = resolve; }));
  return { turn, end: (value = 'reply') => finish(value) };
}

describe('backgroundGate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('idle: a queued call starts only after the foreground idle window', async () => {
    const gate = createBackgroundGate({ idleMs: 2000, maxWaitMs: 30000 });
    const fg = startTurn(gate);
    const run = vi.fn(async () => 'done');
    const promise = gate.schedule(run);

    await vi.advanceTimersByTimeAsync(5000);
    expect(run).not.toHaveBeenCalled();

    fg.end();
    await expect(fg.turn).resolves.toBe('reply');
    await vi.advanceTimersByTimeAsync(1999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledOnce();
    await expect(promise).resolves.toBe('done');
  });

  it('idle: a rapid follow-up turn resets the window without dropping queued work', async () => {
    const gate = createBackgroundGate({ idleMs: 2000, maxWaitMs: 60000 });
    const run = vi.fn(async () => 'extracted');

    const fg1 = startTurn(gate);
    const promise = gate.schedule(run);
    fg1.end();
    await fg1.turn;

    await vi.advanceTimersByTimeAsync(1000);
    const fg2 = startTurn(gate);
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).not.toHaveBeenCalled();

    fg2.end();
    await fg2.turn;
    await vi.advanceTimersByTimeAsync(1999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledOnce();
    await expect(promise).resolves.toBe('extracted');
  });

  it('expiry: a task waiting maxWaitMs starts even while foreground is busy', async () => {
    const gate = createBackgroundGate({ idleMs: 2000, maxWaitMs: 10000 });
    const fg = startTurn(gate);
    const run = vi.fn(async () => 'forced');
    const promise = gate.schedule(run);

    await vi.advanceTimersByTimeAsync(9999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledOnce();
    await expect(promise).resolves.toBe('forced');

    fg.end();
    await fg.turn;
  });

  it('FIFO: queued calls run in order, strictly one at a time', async () => {
    const gate = createBackgroundGate({ idleMs: 100, maxWaitMs: 30000 });
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const make = (name: string) => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`start:${name}`);
      await Promise.resolve();
      order.push(`end:${name}`);
      active -= 1;
      return name;
    };
    const p1 = gate.schedule(make('title'));
    const p2 = gate.schedule(make('home'));
    const p3 = gate.schedule(make('memory'));

    await vi.advanceTimersByTimeAsync(100);
    await expect(p1).resolves.toBe('title');
    await expect(p2).resolves.toBe('home');
    await expect(p3).resolves.toBe('memory');
    expect(maxActive).toBe(1);
    expect(order).toEqual([
      'start:title', 'end:title',
      'start:home', 'end:home',
      'start:memory', 'end:memory',
    ]);
  });

  it('failure: rejection reaches the caller and the queue keeps draining', async () => {
    const gate = createBackgroundGate({ idleMs: 0, maxWaitMs: 30000 });
    const bad = gate.schedule(async () => { throw new Error('provider busy'); });
    const badAssertion = expect(bad).rejects.toThrow('provider busy');
    const good = vi.fn(async () => 'ok');
    const next = gate.schedule(good);

    await badAssertion;
    await expect(next).resolves.toBe('ok');
    expect(good).toHaveBeenCalledOnce();
  });
});

describe('background gate durations from env', () => {
  it('defaults to 2000ms idle / 30000ms max wait and honors overrides', () => {
    expect(resolveBackgroundDurationsFromEnv({})).toEqual({
      idleMs: DEFAULT_BACKGROUND_IDLE_MS,
      maxWaitMs: DEFAULT_BACKGROUND_MAX_WAIT_MS,
    });
    expect(resolveBackgroundDurationsFromEnv({
      MARK_BACKGROUND_IDLE_MS: '0',
      MARK_BACKGROUND_MAX_WAIT_MS: '45000',
    })).toEqual({ idleMs: 0, maxWaitMs: 45000 });
    expect(resolveBackgroundDurationsFromEnv({
      MARK_BACKGROUND_IDLE_MS: 'not-a-number',
      MARK_BACKGROUND_MAX_WAIT_MS: '-5',
    })).toEqual({
      idleMs: DEFAULT_BACKGROUND_IDLE_MS,
      maxWaitMs: DEFAULT_BACKGROUND_MAX_WAIT_MS,
    });
  });
});