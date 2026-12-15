import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSqliteBackup, listBackupFiles } from '../server/backupManager.ts';

/** "SQLite format 3\0" — the 16-byte header magic of a real SQLite file. */
const SQLITE_HEADER = Buffer.from([
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
]);

const tmpDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mark-backup-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tmpDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

/** Write a fake-but-header-valid database file; returns its byte length. */
async function writeFakeDb(filePath: string, payload = 'fake-sqlite-payload'): Promise<number> {
  const content = Buffer.concat([SQLITE_HEADER, Buffer.from(payload)]);
  await fs.writeFile(filePath, content);
  return content.length;
}

const NOW = new Date('2026-12-14T03:04:05.006Z');

describe('listBackupFiles', () => {
  it('resolves to [] for a missing directory', async () => {
    const root = await makeTmpDir();
    await expect(listBackupFiles(path.join(root, 'does-not-exist'))).resolves.toEqual([]);
  });

  it('lists only prefix+.db files, sorted by mtime descending, with size/mtime', async () => {
    const root = await makeTmpDir();
    const backupsDir = path.join(root, 'backups');
    await fs.mkdir(backupsDir, { recursive: true });

    const oldPath = path.join(backupsDir, 'mark-old.db');
    const newPath = path.join(backupsDir, 'mark-new.db');
    const oldSize = await writeFakeDb(oldPath, 'old');
    const newSize = await writeFakeDb(newPath, 'newer-payload');
    // Non-matching neighbours that must be filtered out.
    await writeFakeDb(path.join(backupsDir, 'other.db'), 'wrong-prefix');
    await fs.writeFile(path.join(backupsDir, 'mark-notes.txt'), 'wrong-suffix');
    await fs.mkdir(path.join(backupsDir, 'mark-dir.db'));

    const oldDate = new Date('2020-01-01T00:00:00.000Z');
    const newDate = new Date('2020-01-03T00:00:00.000Z');
    await fs.utimes(oldPath, oldDate, oldDate);
    await fs.utimes(newPath, newDate, newDate);

    const files = await listBackupFiles(backupsDir);
    expect(files.map((f) => f.fileName)).toEqual(['mark-new.db', 'mark-old.db']);
    expect(files[0].path).toBe(newPath);
    expect(files[0].sizeBytes).toBe(newSize);
    expect(files[0].mtimeMs).toBeCloseTo(newDate.getTime(), 0);
    expect(files[1].path).toBe(oldPath);
    expect(files[1].sizeBytes).toBe(oldSize);
    expect(files[1].mtimeMs).toBeCloseTo(oldDate.getTime(), 0);
  });
});

describe('createSqliteBackup', () => {
  it('creates a sanitized-name backup with matching size/content and createdAt', async () => {
    const root = await makeTmpDir();
    const dbPath = path.join(root, 'mark.db');
    const size = await writeFakeDb(dbPath);
    const sourceBytes = await fs.readFile(dbPath);
    const backupsDir = path.join(root, 'backups');

    const result = await createSqliteBackup({ dbPath, backupsDir, now: NOW });

    const expectedName = 'mark-2026-12-14T03-04-05-006Z.db';
    expect(result.path).toBe(path.join(backupsDir, expectedName));
    expect(path.basename(result.path)).toBe(expectedName);
    expect(result.createdAt).toBe(NOW.toISOString());
    expect(result.sizeBytes).toBe(size);
    expect(result.prunedPaths).toEqual([]);
    expect((await fs.readFile(result.path)).equals(sourceBytes)).toBe(true);
    expect((await listBackupFiles(backupsDir)).map((f) => f.fileName)).toEqual([expectedName]);
  });

  it('prunes beyond retention=2 after seeding 3 older backups', async () => {
    const root = await makeTmpDir();
    const dbPath = path.join(root, 'mark.db');
    await writeFakeDb(dbPath);
    const backupsDir = path.join(root, 'backups');
    await fs.mkdir(backupsDir, { recursive: true });

    const seeded: Array<{ name: string; date: Date }> = [
      { name: 'mark-old-1.db', date: new Date('2020-01-01T00:00:00.000Z') },
      { name: 'mark-old-2.db', date: new Date('2020-01-02T00:00:00.000Z') },
      { name: 'mark-old-3.db', date: new Date('2020-01-03T00:00:00.000Z') },
    ];
    for (const { name, date } of seeded) {
      const seededPath = path.join(backupsDir, name);
      await writeFakeDb(seededPath, name);
      await fs.utimes(seededPath, date, date);
    }

    const result = await createSqliteBackup({ dbPath, backupsDir, retention: 2, now: NOW });

    // 4 files total, keep newest 2 (the new backup + mark-old-3), prune the rest.
    expect(result.prunedPaths).toHaveLength(2);
    expect(new Set(result.prunedPaths)).toEqual(
      new Set([path.join(backupsDir, 'mark-old-1.db'), path.join(backupsDir, 'mark-old-2.db')]),
    );
    for (const pruned of result.prunedPaths) {
      await expect(fs.stat(pruned)).rejects.toThrow();
    }
    const remaining = await listBackupFiles(backupsDir);
    expect(remaining.map((f) => f.fileName).sort()).toEqual(
      ['mark-old-3.db', path.basename(result.path)].sort(),
    );
  });

  it('clamps retention below 1 up to 1', async () => {
    const root = await makeTmpDir();
    const dbPath = path.join(root, 'mark.db');
    await writeFakeDb(dbPath);
    const backupsDir = path.join(root, 'backups');
    await fs.mkdir(backupsDir, { recursive: true });
    for (const [name, iso] of [
      ['mark-old-1.db', '2020-01-01T00:00:00.000Z'],
      ['mark-old-2.db', '2020-01-02T00:00:00.000Z'],
    ] as const) {
      const seededPath = path.join(backupsDir, name);
      await writeFakeDb(seededPath, name);
      const date = new Date(iso);
      await fs.utimes(seededPath, date, date);
    }

    const result = await createSqliteBackup({ dbPath, backupsDir, retention: 0, now: NOW });
    expect(result.prunedPaths).toHaveLength(2);
    expect((await listBackupFiles(backupsDir)).map((f) => f.fileName)).toEqual([
      path.basename(result.path),
    ]);
  });

  it('rejects a non-SQLite source and leaves no destination or temp file behind', async () => {
    const root = await makeTmpDir();
    const dbPath = path.join(root, 'not-sqlite.db');
    await fs.writeFile(dbPath, 'this is definitely not a sqlite database file');
    const backupsDir = path.join(root, 'backups');

    await expect(createSqliteBackup({ dbPath, backupsDir, now: NOW })).rejects.toThrow(
      'source is not a SQLite database',
    );
    expect(await fs.readdir(backupsDir)).toEqual([]);
    await expect(listBackupFiles(backupsDir)).resolves.toEqual([]);
  });

  it('rejects an empty source as not a SQLite database', async () => {
    const root = await makeTmpDir();
    const dbPath = path.join(root, 'empty.db');
    await fs.writeFile(dbPath, '');
    const backupsDir = path.join(root, 'backups');

    await expect(createSqliteBackup({ dbPath, backupsDir, now: NOW })).rejects.toThrow(
      'source is not a SQLite database',
    );
    expect(await fs.readdir(backupsDir)).toEqual([]);
  });

  it('rejects a missing source with a clear error', async () => {
    const root = await makeTmpDir();
    const backupsDir = path.join(root, 'backups');

    await expect(
      createSqliteBackup({ dbPath: path.join(root, 'missing.db'), backupsDir, now: NOW }),
    ).rejects.toThrow(/does not exist/);
    await expect(listBackupFiles(backupsDir)).resolves.toEqual([]);
  });

  it('rejects a directory as the source', async () => {
    const root = await makeTmpDir();
    const dbPath = path.join(root, 'a-directory.db');
    await fs.mkdir(dbPath);

    await expect(
      createSqliteBackup({ dbPath, backupsDir: path.join(root, 'backups'), now: NOW }),
    ).rejects.toThrow(/is not a file/);
  });

  it('rejects a source located inside the backups directory', async () => {
    const root = await makeTmpDir();
    const backupsDir = path.join(root, 'backups');
    await fs.mkdir(backupsDir, { recursive: true });
    const inner = path.join(backupsDir, 'inner.db');
    await writeFakeDb(inner);

    await expect(createSqliteBackup({ dbPath: inner, backupsDir, now: NOW })).rejects.toThrow(
      'backup source inside backups dir',
    );
    // Nothing new was written next to the source.
    expect(await fs.readdir(backupsDir)).toEqual(['inner.db']);
  });
});