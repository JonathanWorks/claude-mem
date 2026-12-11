import { existsSync, mkdirSync, readdirSync, renameSync, statfsSync, statSync, unlinkSync } from 'fs';
import path from 'path';
import { logger } from '../../../utils/logger.js';
import { runSqliteFileJob, type SqliteFileJob } from '../../backup/sqlite-file-job.js';

// The safety copy a real repeat cleanup takes of the live database before its first delete.
// It is the cleanup's OWN snapshot, produced by the same job BackupManager uses (VACUUM INTO in
// a child Bun process, made standalone, PRAGMA quick_check must be ok), so completeness comes
// from how it was made, not from inspecting some other file's header or mtime.

/** Free space needed on the snapshot volume, as a multiple of the live database file size. */
export const CLEANUP_SNAPSHOT_DISK_FACTOR = 1.1;

const PARTIAL_SNAPSHOT_PATTERN = /\.db\.partial(-wal|-shm|-journal)?$/;

export class CleanupSnapshotError extends Error {
  constructor(
    readonly status: 500 | 507,
    message: string,
    readonly detail: { freeBytes?: number; requiredBytes?: number } = {},
  ) {
    super(message);
    this.name = 'CleanupSnapshotError';
  }
}

export interface CleanupSnapshotDeps {
  liveDbPath: string;
  /** Dedicated directory; only files in it are ever written or pruned. */
  snapshotDir: string;
  now: () => number;
  runJob: (job: SqliteFileJob) => Promise<unknown>;
  /** Free bytes on the snapshot volume, or null when the reading is not credible. */
  freeBytes: (dir: string) => number | null;
}

export interface CleanupSnapshot {
  path: string;
  bytes: number;
  durationMs: number;
}

/**
 * statfs of the nearest existing ancestor. Bun <= 1.3.14 on darwin-x64 returns a misaligned
 * struct (bsize = 0, https://github.com/oven-sh/bun/issues/31133); that reading is not
 * credible, so it reports null and the snapshot write itself is the check.
 */
export function defaultFreeBytes(dir: string): number | null {
  let probe = dir;
  while (!existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  try {
    const stats = statfsSync(probe);
    const bsize = Number(stats.bsize);
    const bavail = Number(stats.bavail);
    if (!Number.isFinite(bsize) || !Number.isFinite(bavail) || bsize <= 0) {
      logger.warn('DB', 'statfs returned non-credible values; skipping the cleanup snapshot disk check', { bsize, bavail });
      return null;
    }
    return bavail * bsize;
  } catch (error: unknown) {
    logger.warn('DB', 'statfs failed; skipping the cleanup snapshot disk check', { probe }, error instanceof Error ? error : new Error(String(error)));
    return null;
  }
}

export const defaultCleanupSnapshotRunner = runSqliteFileJob;

function removeWithSidecars(file: string): void {
  for (const candidate of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
    if (existsSync(candidate)) unlinkSync(candidate);
  }
}

/**
 * Leaves `keepPath` (the snapshot this run just made and verified) as the only snapshot in the
 * directory: every other `*.db` (with its sidecars) and every stale `.partial` is removed. There
 * is deliberately no recency ranking: a name or an mtime is only as good as the clock that wrote
 * it, and a clock once ahead would make a stale file outrank the real snapshot. A file that
 * cannot be removed is logged and skipped; it never stops the rest or fails the run.
 */
function pruneOtherSnapshots(snapshotDir: string, keepPath: string): number {
  let pruned = 0;
  for (const name of readdirSync(snapshotDir)) {
    const candidate = path.join(snapshotDir, name);
    if (candidate === keepPath) continue;
    const isSnapshot = name.endsWith('.db');
    if (!isSnapshot && !PARTIAL_SNAPSHOT_PATTERN.test(name)) continue;
    try {
      if (isSnapshot) removeWithSidecars(candidate);
      else unlinkSync(candidate);
      pruned++;
    } catch (error: unknown) {
      logger.warn('DB', 'Cleanup snapshot retention failed for one file; the new snapshot is intact', { path: candidate }, error instanceof Error ? error : new Error(String(error)));
    }
  }
  return pruned;
}

/**
 * Snapshot the live database before a delete. Throws CleanupSnapshotError: 507 when the volume
 * lacks live size + 10% (naming both numbers), 500 for anything else (naming the cause). On any
 * throw no partial file is left, and every other snapshot is removed only after this one verified, so a run leaves exactly its own.
 */
export async function takeCleanupSnapshot(deps: CleanupSnapshotDeps): Promise<CleanupSnapshot> {
  const startedAt = deps.now();
  let liveBytes: number;
  try {
    liveBytes = statSync(deps.liveDbPath).size;
    mkdirSync(deps.snapshotDir, { recursive: true });
  } catch (error: unknown) {
    throw new CleanupSnapshotError(500, `Cleanup snapshot could not start: ${error instanceof Error ? error.message : String(error)}`);
  }

  const requiredBytes = Math.ceil(liveBytes * CLEANUP_SNAPSHOT_DISK_FACTOR);
  const freeBytes = deps.freeBytes(deps.snapshotDir);
  if (freeBytes !== null && freeBytes < requiredBytes) {
    throw new CleanupSnapshotError(
      507,
      `Insufficient disk for the cleanup snapshot: ${freeBytes} bytes free, ${requiredBytes} required (live database ${liveBytes} bytes + 10%)`,
      { freeBytes, requiredBytes },
    );
  }

  const finalPath = path.join(deps.snapshotDir, `${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}.db`);
  const partialPath = `${finalPath}.partial`;
  try {
    for (const name of readdirSync(deps.snapshotDir)) {
      if (PARTIAL_SNAPSHOT_PATTERN.test(name)) unlinkSync(path.join(deps.snapshotDir, name));
    }
    await deps.runJob({ kind: 'snapshot', source: deps.liveDbPath, target: partialPath });
    renameSync(partialPath, finalPath);
  } catch (error: unknown) {
    removeWithSidecars(partialPath);
    throw new CleanupSnapshotError(500, `Cleanup snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const bytes = statSync(finalPath).size;
  let prunedCount = 0;
  try {
    prunedCount = pruneOtherSnapshots(deps.snapshotDir, finalPath);
  } catch (error: unknown) {
    logger.warn('DB', 'Cleanup snapshot retention failed; the new snapshot is intact', { path: finalPath }, error instanceof Error ? error : new Error(String(error)));
  }
  logger.info('DB', 'Cleanup snapshot created', { path: finalPath, liveBytes, bytes, pruned: prunedCount });
  return { path: finalPath, bytes, durationMs: deps.now() - startedAt };
}
