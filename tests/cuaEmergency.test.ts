import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Durable Emergency Stop: state lives in the SQLite KV store (server/db.ts),
// so it must survive a server restart. These tests therefore run against a
// real temp-file database — never the runner's :memory: DB — and simulate a
// restart by dropping the module registry and re-importing, which opens a
// brand-new DatabaseSync connection to the same file. No server module may
// be imported (statically or otherwise) before MARK_DB_PATH points at the
// temp file, or db.ts would bind to the wrong database.

vi.setConfig({ testTimeout: 20000 });

const ORIGINAL_DB_PATH = process.env.MARK_DB_PATH;
let dir = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mark-cua-emergency-'));
  process.env.MARK_DB_PATH = join(dir, 'mark.db');
});

afterAll(() => {
  if (ORIGINAL_DB_PATH === undefined) delete process.env.MARK_DB_PATH;
  else process.env.MARK_DB_PATH = ORIGINAL_DB_PATH;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Fresh module instances over the same DB file == a server restart. */
async function importFresh() {
  vi.resetModules();
  const computerUse = await import('../server/computerUse.ts');
  const db = await import('../server/db.ts');
  return { computerUse, db };
}

describe('durable Computer Use Emergency Stop', () => {
  it('defaults to off on a fresh database', async () => {
    const { computerUse, db } = await importFresh();
    expect(computerUse.isComputerUseAborted()).toBe(false);
    expect(db.getComputerUseEmergencyStopped()).toBe(false);
  });

  it('persists an engaged stop across a simulated restart', async () => {
    const first = await importFresh();
    expect(first.computerUse.abortComputerUse()).toEqual({ aborted: true });
    expect(first.computerUse.isComputerUseAborted()).toBe(true);
    expect(first.db.getComputerUseEmergencyStopped()).toBe(true);

    const restarted = await importFresh();
    expect(restarted.computerUse.isComputerUseAborted()).toBe(true);
    expect(restarted.db.getComputerUseEmergencyStopped()).toBe(true);
  });

  it('clears only on an explicit reset, and that persists too', async () => {
    const restarted = await importFresh();
    // Still engaged after the restart — nothing resets it automatically.
    expect(restarted.computerUse.isComputerUseAborted()).toBe(true);

    expect(restarted.computerUse.resetComputerUseAbort()).toEqual({ aborted: false });
    expect(restarted.computerUse.isComputerUseAborted()).toBe(false);
    expect(restarted.db.getComputerUseEmergencyStopped()).toBe(false);

    const restartedAgain = await importFresh();
    expect(restartedAgain.computerUse.isComputerUseAborted()).toBe(false);
    expect(restartedAgain.db.getComputerUseEmergencyStopped()).toBe(false);
  });

  it('can be engaged again after a reset', async () => {
    const { computerUse, db } = await importFresh();
    expect(computerUse.abortComputerUse()).toEqual({ aborted: true });
    expect(db.getComputerUseEmergencyStopped()).toBe(true);

    const restarted = await importFresh();
    expect(restarted.computerUse.isComputerUseAborted()).toBe(true);
  });
});
