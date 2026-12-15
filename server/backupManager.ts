import { Buffer } from 'node:buffer';
import { copyFile, mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

/**
 * SQLite backup manager (A10) — backup-before-dream / nightly backup.
 *
 * This is a plain file-level copy of the main database file, best taken
 * while Mark is idle and no writer is active. Honest WAL caveat: if the
 * database is in WAL mode, recent commits may live only in the `-wal`
 * sidecar, so copying the `.db` file alone can miss them (or, taken
 * mid-write, capture a torn state). Callers should checkpoint or pause
 * writers first; this module deliberately does not copy `-wal`/`-shm`,
 * since assembling a consistent snapshot from sidecars is a different
 * operation than the file copy specified here.
 *
 * No live database, model, or network access: `now` is injectable so the
 * destination name and `createdAt` are deterministic in tests.
 */

export interface BackupFileInfo {
  path: string;
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface BackupResult {
  path: string;
  sizeBytes: number;
  prunedPaths: string[];
  createdAt: string;
}

/** First 16 bytes of every SQLite database file: "SQLite format 3\0". */
const SQLITE_HEADER = Buffer.from([
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
]);

function isMissingError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) return false;
  const code = (err as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * List backup files in `backupsDir`: regular files whose name starts with
 * `prefix` and ends with `.db`, sorted by mtime descending (newest first).
 * A missing directory resolves to `[]` rather than throwing.
 */
export async function listBackupFiles(
  backupsDir: string,
  prefix = 'mark-',
): Promise<BackupFileInfo[]> {
  let entries;
  try {
    entries = await readdir(backupsDir, { withFileTypes: true });
  } catch (err) {
    if (isMissingError(err)) return [];
    throw err;
  }

  const infos: BackupFileInfo[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.db')) {
      continue;
    }
    const fullPath = path.join(backupsDir, entry.name);
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) continue;
      infos.push({
        path: fullPath,
        fileName: entry.name,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
      });
    } catch (err) {
      if (isMissingError(err)) continue;
      throw err;
    }
  }

  infos.sort((a, b) => b.mtimeMs - a.mtimeMs || b.fileName.localeCompare(a.fileName));
  return infos;
}

/**
 * Copy the SQLite database at `dbPath` into `backupsDir` and prune older
 * backups beyond `retention` (default 7, clamped to 1..30).
 *
 * The destination is `prefix + <ISO timestamp with ':' and '.' replaced
 * by '-'> + '.db'`, written via `dest + '.tmp-' + pid` and renamed into
 * place. After the rename the copy is verified (size > 0 and the 16-byte
 * SQLite header); on mismatch the destination is unlinked and an
 * `Error('source is not a SQLite database')` is thrown.
 */
export async function createSqliteBackup(input: {
  dbPath: string;
  backupsDir: string;
  retention?: number;
  now?: Date;
  prefix?: string;
}): Promise<BackupResult> {
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error('now must be a valid Date');

  const dbPath = path.resolve(input.dbPath);
  const backupsDir = path.resolve(input.backupsDir);
  if (dbPath === backupsDir || dbPath.startsWith(backupsDir + path.sep)) {
    throw new Error('backup source inside backups dir');
  }

  let sourceStat;
  try {
    sourceStat = await stat(dbPath);
  } catch (err) {
    if (isMissingError(err)) throw new Error(`backup source does not exist: ${dbPath}`);
    throw err;
  }
  if (!sourceStat.isFile()) {
    throw new Error(`backup source is not a file: ${dbPath}`);
  }

  const retention = Number.isFinite(input.retention ?? NaN)
    ? Math.min(30, Math.max(1, Math.trunc(input.retention as number)))
    : 7;
  const prefix = input.prefix ?? 'mark-';
  const createdAt = now.toISOString();

  await mkdir(backupsDir, { recursive: true });

  const timestamp = createdAt.replace(/[:.]/g, '-');
  const fileName = `${prefix}${timestamp}.db`;
  const dest = path.join(backupsDir, fileName);
  const tmpPath = `${dest}.tmp-${process.pid}`;

  try {
    await copyFile(dbPath, tmpPath);
    await rename(tmpPath, dest);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }

  // Verify the renamed copy really is a non-empty SQLite database.
  const destStat = await stat(dest);
  const sizeBytes = destStat.size;
  let headerOk = false;
  if (sizeBytes > 0) {
    const handle = await open(dest, 'r');
    try {
      const buf = Buffer.alloc(16);
      const { bytesRead } = await handle.read(buf, 0, 16, 0);
      headerOk = bytesRead === 16 && buf.equals(SQLITE_HEADER);
    } finally {
      await handle.close();
    }
  }
  if (sizeBytes === 0 || !headerOk) {
    await unlink(dest).catch(() => undefined);
    throw new Error('source is not a SQLite database');
  }

  // Prune beyond retention, oldest first collection order follows the
  // mtime-descending listing, so prunedPaths is newest-pruned first.
  const prunedPaths: string[] = [];
  const files = await listBackupFiles(backupsDir, prefix);
  for (const file of files.slice(retention)) {
    try {
      await unlink(file.path);
      prunedPaths.push(file.path);
    } catch {
      // Best-effort pruning: a backup that could not be removed is not
      // reported as pruned, and the new backup itself already succeeded.
    }
  }

  return { path: dest, sizeBytes, prunedPaths, createdAt };
}