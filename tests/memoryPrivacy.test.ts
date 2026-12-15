import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';

const agy = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ stdout: '{"memories":[]}', stderr: '' })));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const execFile = Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: agy });
  return { ...original, execFile };
});

import { extractDailyMemories, extractHeuristicFromTurn, maybeAutoExtractForTurn } from '../server/memoryEngine.ts';
import { clearRegisteredRedactions, registerRedactedSecret } from '../server/dlp.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  agy.mockClear();
  clearRegisteredRedactions();
});

test('redacts sensitive source lines before sending the daily extraction prompt to agy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mark-memory-privacy-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'password-journal.md'), 'Journal safe line\napi_key: journalvalue\n');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE messages (id TEXT, conversationId TEXT, role TEXT, content TEXT, createdAt TEXT);
      CREATE TABLE home_cards (id TEXT, kind TEXT, payloadJson TEXT, presentationJson TEXT, updatedAt TEXT);
      CREATE TABLE scheduled_tasks (id TEXT, name TEXT, prompt TEXT, scheduleDescribe TEXT, enabled INTEGER);
      CREATE TABLE projects (id TEXT, title TEXT, description TEXT, rootPath TEXT, updatedAt TEXT);
      CREATE TABLE kv_store (key TEXT PRIMARY KEY, valueJson TEXT);
    `);
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('1', 'password: idvalue', 'user', 'Message safe line\npassword: messagevalue\nSecond message safe line', '2026-12-01');
    db.prepare('INSERT INTO home_cards VALUES (?, ?, ?, ?, ?)').run('2', 'secret: kindvalue', JSON.stringify({ title: 'Card safe title\npassword: cardtitlevalue', sentence: 'Card safe text\napi_key: cardtextvalue' }), '{}', '2026-12-01');
    db.prepare('INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?, ?)').run('3', 'Task safe name\ntoken: tasknamevalue', 'Task safe prompt\nsecret: taskpromptvalue', 'Daily\npassword: schedulevalue', 1);
    db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('4', 'Project safe title\nsecret: projecttitlevalue', 'Project safe description\npassword: projectdescvalue', '/tmp/password: pathvalue', '2026-12-01');
    db.prepare('INSERT INTO kv_store VALUES (?, ?)').run('preferences', JSON.stringify({ name: 'Name safe\npassword: namevalue', location: 'Place safe\nsecret: locationvalue', theme: 'dark\napi_key: themevalue', wallpaperMode: 'ambient\ntoken: wallvalue' }));

    await extractDailyMemories(db, { date: '2026-12-02', memoriesDir: dir, writeDigest: false, useLlm: true });
    expect(agy).toHaveBeenCalledOnce();
    const args = agy.mock.calls[0][1] as string[];
    const prompt = args.at(-1)!;
    for (const value of ['Message safe line', 'Second message safe line', 'Card safe title', 'Card safe text', 'Task safe name', 'Task safe prompt', 'Project safe title', 'Project safe description', 'Name safe', 'Place safe', 'Journal safe line']) {
      expect(prompt).toContain(value);
    }
    for (const value of ['idvalue', 'messagevalue', 'kindvalue', 'cardtitlevalue', 'cardtextvalue', 'tasknamevalue', 'taskpromptvalue', 'schedulevalue', 'projecttitlevalue', 'projectdescvalue', 'pathvalue', 'namevalue', 'locationvalue', 'themevalue', 'wallvalue', 'password-journal.md', 'journalvalue']) {
      expect(prompt).not.toContain(value);
    }
  } finally {
    db.close();
  }
});


test('scrubs known and registered credentials and removes complete or truncated private key blocks', async () => {
  const db = new DatabaseSync(':memory:');
  const knownToken = `ghp_${'A'.repeat(30)}`;
  const vaultSecret = 'vault-credential-value-unique';
  registerRedactedSecret(vaultSecret);
  try {
    db.exec('CREATE TABLE messages (id TEXT, conversationId TEXT, role TEXT, content TEXT, createdAt TEXT)');
    const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');
    insert.run('1', 'thread', 'user', `Safe first line\n${knownToken}\n${vaultSecret}\n-----BEGIN RSA PRIVATE KEY-----\ncomplete-key-material\n-----END RSA PRIVATE KEY-----\nSafe final line`, '2026-12-01');
    insert.run('2', 'thread', 'user', `Safe before truncation\n-----BEGIN PRIVATE KEY-----\ntruncated-key-material${'a'.repeat(700)}\n-----END PRIVATE KEY-----`, '2026-12-01');

    await extractDailyMemories(db, { date: '2026-12-02', writeDigest: false, useLlm: true });
    expect(agy).toHaveBeenCalledOnce();
    const prompt = (agy.mock.calls[0][1] as string[]).at(-1)!;
    for (const safe of ['Safe first line', 'Safe final line', 'Safe before truncation']) expect(prompt).toContain(safe);
    for (const secret of [knownToken, vaultSecret, 'complete-key-material', 'truncated-key-material', '-----BEGIN PRIVATE KEY-----']) {
      expect(prompt).not.toContain(secret);
    }
    expect(prompt).toContain('[REDACTED:VAULT#');
  } finally {
    db.close();
  }
});


test('rejects credential-bearing heuristic and model memories before saving', async () => {
  const db = new DatabaseSync(':memory:');
  const knownToken = `ghp_${'B'.repeat(30)}`;
  const vaultSecret = 'vault-credential-value-unique';
  const longVaultSecret = `registered-${'z'.repeat(110)}`;
  registerRedactedSecret(vaultSecret);
  registerRedactedSecret(longVaultSecret);
  try {
    db.exec(`
      CREATE TABLE messages (id TEXT, conversationId TEXT, role TEXT, content TEXT, createdAt TEXT);
      CREATE TABLE projects (id TEXT, title TEXT, description TEXT, updatedAt TEXT);
    `);
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('1', 'thread', 'user', 'Hello there', '2026-12-01');
    db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run('2', `Project ${knownToken}`, 'ordinary project', '2026-12-01');
    db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run('3', `Project ${vaultSecret}`, 'ordinary project', '2026-12-01');

    expect(extractHeuristicFromTurn(`I prefer ${knownToken}`, '', '2026-12-02')).toEqual([]);
    expect(extractHeuristicFromTurn(`I prefer ${vaultSecret}`, '', '2026-12-02')).toEqual([]);
    // The credential exceeds the heuristic's 90-character capture limit.
    expect(extractHeuristicFromTurn(`I prefer ${longVaultSecret}`, '', '2026-12-02')).toEqual([]);

    const response = JSON.stringify({ memories: [
      { content: `User prefers ${knownToken}`, category: 'preference', confidence: 0.9 },
      { content: `User prefers ${vaultSecret}`, category: 'preference', confidence: 0.9 },
      { content: 'User enjoys long walks', category: 'fact', confidence: 0.9 },
    ] });
    agy.mockResolvedValueOnce({ stdout: response, stderr: '' });
    const daily = await extractDailyMemories(db, { date: '2026-12-02', writeDigest: false, useLlm: true });
    const automatic = await maybeAutoExtractForTurn(db, 'thread', 'Hello there', '', async () => response);
    for (const result of [daily, automatic]) {
      expect(result.memories.map((memory) => memory.content)).toEqual(['User enjoys long walks']);
      expect(JSON.stringify(result.memories)).not.toContain(knownToken);
      expect(JSON.stringify(result.memories)).not.toContain(vaultSecret);
    }
  } finally {
    db.close();
  }
});
