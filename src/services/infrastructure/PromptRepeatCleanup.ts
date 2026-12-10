import type { Database } from 'bun:sqlite';
import { existsSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { paths } from '../../shared/paths.js';
import { logger } from '../../utils/logger.js';
import { SNAPSHOT_FILE_PATTERN } from '../backup/snapshot-files.js';
import type { CloudSync } from '../sync/CloudSync.js';
import {
  drainChromaRowCleanup,
  hasPendingChromaCleanup,
  queueChromaRowCleanup,
  type ChromaRowDeleter,
} from '../sync/chroma-row-cleanup.js';
import {
  CHROMA_DOC_TYPES,
  checkContentRowDeletable,
  commitContentRowDelete,
} from '../sync/content-row-delete.js';
import {
  buildPromptTrigramIndexInBoundedSteps,
  isPromptTrigramIndexComplete,
  isPromptTrigramIndexSettled,
  promptTrigramIndexExists,
} from './PromptSearchIndex.js';
import { promptKeySql } from '../sqlite/prompt-storage.js';
import { createHash } from 'crypto';

// One-time cleanup of same-session repeated prompts (BRW-SODBY9). An agent that re-sent one
// prompt on every turn (a cron-style "AGENT WATCH" prompt, a 22 KB plan prompt 63,889 times)
// filled user_prompts with exact repeats. For each (session, prompt text) group the earliest
// row is kept and the rest deleted through the same seam as the delete routes, so a deletion
// reaches sync as a tombstone and Chroma as a row cleanup. Off the startup path, in small
// transactions, behind a backup precondition, once (recorded in the database).
//
// Deliberate deviation from "keep only the earliest": the row holding the session's highest
// prompt_number is never deleted. The next prompt of a session is numbered MAX(prompt_number)+1;
// deleting that row would hand the next turn a number its observations already hold.

// Completion is recorded in the database itself (sync_state), never in a file next to it: a
// restored snapshot or a copied database must be judged by what IS in it. A key in sync_state
// travels with the database file; a DATA_DIR marker would not.
export const CLEANUP_DONE_STATE_KEY = 'prompt_repeat_cleanup_done';

const DEFAULT_START_DELAY_MS = 10 * 60_000;
const DEFAULT_RECHECK_MS = 6 * 3_600_000;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_PAUSE_BETWEEN_BATCHES_MS = 50;
const DEFAULT_MAX_BACKUP_AGE_HOURS = 24;
const DEFAULT_MAX_PENDING_TOMBSTONES = 1000;
const DEFAULT_BACKPRESSURE_POLL_MS = 5000;
const SCAN_PAGE_ROWS = 100;

/**
 * The trigram index is built only once few repeats remain (in any origin: a replica keeps rows
 * until the origin's tombstone arrives). Building earlier would index the flood and then delete
 * it, which is the v54 index bloat again.
 */
export const INDEX_GATE_MAX_REPEAT_ROWS = 10_000;
export const INDEX_GATE_MAX_REPEAT_BYTES = 50 * 1024 * 1024;

export interface DoomedPromptRepeat {
  id: number;
  /** The row of the same session and text this one repeats. Re-checked inside the delete transaction. */
  keeperId: number;
  sessionDbId: number;
}

export interface PromptRepeatScan {
  doomed: DoomedPromptRepeat[];
  doomedIds: number[];
  /** Every repeat row (any origin), before this run's deletes. */
  remainingRepeatRows: number;
  remainingRepeatBytes: number;
  /** Local repeats kept because they hold their session's highest prompt_number. */
  keptLatest: number;
  /** Repeats that came from another device; only that device's tombstone removes them. */
  skippedRemote: number;
}

export interface PromptRepeatScanOptions {
  pageRows?: number;
  shouldStop?: () => boolean;
}

export interface PromptRepeatCleanupDeps {
  db: Database;
  getCloudSync(): CloudSync | null;
  getChromaSync(): ChromaRowDeleter | null;
  /** Makes a fresh claude-mem.db snapshot (BackupManager.runNow); absent when backups are not configured. */
  requestSnapshot?(): Promise<unknown>;
  backupsDir?: string;
  maxBackupAgeHours?: number;
  batchSize?: number;
  pauseMs?: number;
  maxPendingTombstones?: number;
  backpressurePollMs?: number;
  startDelayMs?: number;
  recheckMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  shouldStop?: () => boolean;
}

export interface PromptRepeatCleanupResult {
  status: 'done' | 'nothing' | 'refused-no-backup' | 'refused-sync-identity' | 'stopped';
  deleted: number;
  skippedUnreplicated: number;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 0);
    timer.unref?.();
  });
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}

/** True when this database's own state records a finished cleanup. */
export function isPromptRepeatCleanupDone(db: Database): boolean {
  return db.query('SELECT 1 FROM sync_state WHERE k = ?').get(CLEANUP_DONE_STATE_KEY) != null;
}

function recordCleanupDone(db: Database, details: Record<string, unknown>): void {
  db.query(`
    INSERT INTO sync_state (k, v) VALUES (?, ?)
    ON CONFLICT(k) DO UPDATE SET v = excluded.v
  `).run(CLEANUP_DONE_STATE_KEY, JSON.stringify({ finishedAt: new Date().toISOString(), ...details }));
}

interface ScannedRow {
  id: number;
  hash: string;
  epoch: number;
  isLocal: boolean;
  promptNumber: number;
  bytes: number;
}

/**
 * Collect one session's rows in id order, page by page. The identity key is computed by SQL
 * (`promptKeySql`, the one rule) and only digested here so a group of 22 KB keys costs 32 bytes
 * each in memory; the digest is a grouping handle, not a second rule.
 */
async function readSessionRows(
  db: Database,
  sessionDbId: number,
  pageRows: number,
  shouldStop: (() => boolean) | undefined,
): Promise<ScannedRow[] | null> {
  const rows: ScannedRow[] = [];
  const page = db.query(`
    SELECT p.id, ${promptKeySql('p')} AS identity_key, length(CAST(p.prompt_text AS BLOB)) AS bytes,
      p.created_at_epoch, p.prompt_number, p.origin_device_id IS NULL AS is_local
    FROM user_prompts p WHERE p.session_db_id = ? AND p.id > ? ORDER BY p.id LIMIT ?
  `);
  let afterId = 0;
  while (true) {
    if (shouldStop?.()) return null;
    const batch = page.all(sessionDbId, afterId, pageRows) as Array<{
      id: number; identity_key: string; bytes: number; created_at_epoch: number; prompt_number: number; is_local: number;
    }>;
    for (const row of batch) {
      rows.push({
        id: row.id,
        hash: createHash('sha256').update(row.identity_key).digest('hex'),
        epoch: row.created_at_epoch,
        isLocal: row.is_local === 1,
        promptNumber: row.prompt_number,
        bytes: row.bytes,
      });
    }
    if (batch.length < pageRows) return rows;
    afterId = batch[batch.length - 1].id;
    await yieldToEventLoop();
  }
}

/**
 * Find every repeated prompt without a GROUP BY or window over the prompt text: that would
 * sort gigabytes on the one synchronous connection and freeze the worker. Sessions with a
 * single prompt are skipped from an index-only count; the rest are read page by page (each
 * row's identity key computed by SQL, `promptKeySql`), digested and grouped per session,
 * yielding to the event loop between pages.
 *
 * Per (session, text) group the keeper is the earliest row across all origins
 * (created_at_epoch, then id). Local repeats are doomed, except the row holding the session's
 * highest prompt_number. Rows from other devices are never deleted here.
 */
export async function scanPromptRepeats(
  db: Database,
  options: PromptRepeatScanOptions = {}
): Promise<PromptRepeatScan> {
  const pageRows = options.pageRows ?? SCAN_PAGE_ROWS;
  const scan: PromptRepeatScan = {
    doomed: [], doomedIds: [], remainingRepeatRows: 0, remainingRepeatBytes: 0, keptLatest: 0, skippedRemote: 0,
  };
  const sessions = db.query(`
    SELECT session_db_id FROM user_prompts WHERE session_db_id IS NOT NULL
    GROUP BY session_db_id HAVING COUNT(*) > 1 ORDER BY session_db_id
  `).all() as Array<{ session_db_id: number }>;

  for (const { session_db_id: sessionDbId } of sessions) {
    const rows = await readSessionRows(db, sessionDbId, pageRows, options.shouldStop);
    if (!rows) break;
    let highestPromptNumber = 0;
    for (const row of rows) highestPromptNumber = Math.max(highestPromptNumber, row.promptNumber);
    const keeperByHash = new Map<string, ScannedRow>();
    for (const row of rows) {
      const keeper = keeperByHash.get(row.hash);
      if (!keeper || row.epoch < keeper.epoch || (row.epoch === keeper.epoch && row.id < keeper.id)) {
        keeperByHash.set(row.hash, row);
      }
    }
    for (const row of rows) {
      const keeper = keeperByHash.get(row.hash)!;
      if (keeper.id === row.id) continue;
      scan.remainingRepeatRows += 1;
      scan.remainingRepeatBytes += row.bytes;
      if (!row.isLocal) scan.skippedRemote += 1;
      else if (row.promptNumber === highestPromptNumber) scan.keptLatest += 1;
      else {
        scan.doomed.push({ id: row.id, keeperId: keeper.id, sessionDbId });
        scan.doomedIds.push(row.id);
      }
    }
  }
  return scan;
}

/** Age of the newest claude-mem snapshot file, or null when there is none. */
function newestSnapshotAgeMs(backupsDir: string, now: number): number | null {
  if (!existsSync(backupsDir)) return null;
  let newestMtime: number | null = null;
  for (const name of readdirSync(backupsDir)) {
    if (!SNAPSHOT_FILE_PATTERN.test(name)) continue;
    const mtime = statSync(path.join(backupsDir, name)).mtimeMs;
    if (newestMtime === null || mtime > newestMtime) newestMtime = mtime;
  }
  return newestMtime === null ? null : now - newestMtime;
}

/** True when a recent snapshot exists, asking for one (once) when it does not. */
async function hasRecentBackup(deps: PromptRepeatCleanupDeps): Promise<boolean> {
  const backupsDir = deps.backupsDir ?? paths.backups();
  const maxAgeMs = (deps.maxBackupAgeHours ?? DEFAULT_MAX_BACKUP_AGE_HOURS) * 3_600_000;
  const now = deps.now ?? Date.now;
  const isRecent = (): boolean => {
    const age = newestSnapshotAgeMs(backupsDir, now());
    return age !== null && age <= maxAgeMs;
  };
  if (isRecent()) return true;
  if (!deps.requestSnapshot) return false;
  try {
    await deps.requestSnapshot();
  } catch (error) {
    logger.warn('SYSTEM', 'Prompt repeat cleanup could not make a backup first', { backupsDir }, error instanceof Error ? error : new Error(String(error)));
    return false;
  }
  return isRecent();
}

function pendingTombstones(db: Database, atMost: number): number {
  return (db.query(
    'SELECT COUNT(*) AS pending FROM (SELECT 1 FROM sync_content_outbox WHERE deleted = 1 LIMIT ?)'
  ).get(atMost) as { pending: number }).pending;
}

/** Live sync drains tombstones before live content; pause so a flood of deletes never starves it. */
async function waitForTombstoneBackpressure(deps: PromptRepeatCleanupDeps, cloudSync: CloudSync | null): Promise<boolean> {
  if (!cloudSync?.isConfigured()) return true;
  const limit = deps.maxPendingTombstones ?? DEFAULT_MAX_PENDING_TOMBSTONES;
  const sleep = deps.sleep ?? defaultSleep;
  let announced = false;
  while (pendingTombstones(deps.db, limit + 1) > limit) {
    if (deps.shouldStop?.()) return false;
    if (!announced) {
      logger.info('SYSTEM', 'Prompt repeat cleanup waiting for sync to send its tombstones', { limit });
      announced = true;
    }
    await sleep(deps.backpressurePollMs ?? DEFAULT_BACKPRESSURE_POLL_MS);
  }
  return true;
}

/**
 * Delete one batch in one transaction. Every row is re-checked inside it: the scan ran
 * earlier and rows change (a sync revision rewrote the text, the session was reassigned, a
 * newer prompt took the highest number). Pending Chroma ids are written in the same
 * transaction as the delete, so a crash cannot lose a row's vector cleanup.
 */
function deleteBatch(
  db: Database,
  cloudSync: CloudSync | null,
  batch: DoomedPromptRepeat[],
): { deleted: number; skippedUnreplicated: number } {
  return db.transaction(() => {
    let deleted = 0;
    let skippedUnreplicated = 0;
    const readRow = db.query(
      'SELECT session_db_id, prompt_number, origin_device_id FROM user_prompts WHERE id = ?'
    );
    // The safety net: the keeper must have the same identity key (the one SQL rule) AND byte-identical
    // stored text. True repeats always do; if the grouping and the rule ever disagree, both rows stay.
    const keeperMatches = db.query(`
      SELECT 1 FROM user_prompts doomed
      JOIN user_prompts keeper ON keeper.id = ? AND keeper.session_db_id = doomed.session_db_id
      WHERE doomed.id = ?
        AND ${promptKeySql('doomed')} = ${promptKeySql('keeper')}
        AND CAST(doomed.prompt_text AS BLOB) = CAST(keeper.prompt_text AS BLOB)
    `);
    const readHighest = db.query('SELECT MAX(prompt_number) AS highest FROM user_prompts WHERE session_db_id = ?');
    for (const doomed of batch) {
      const row = readRow.get(doomed.id) as {
        session_db_id: number | null; prompt_number: number; origin_device_id: string | null;
      } | null;
      if (!row || row.origin_device_id !== null || row.session_db_id !== doomed.sessionDbId) continue;
      if (!keeperMatches.get(doomed.keeperId, doomed.id)) continue;
      const { highest } = readHighest.get(doomed.sessionDbId) as { highest: number };
      if (row.prompt_number === highest) continue;
      const originLocalId = String(doomed.id);
      if (!checkContentRowDeletable(db, cloudSync, 'prompt', originLocalId).ok) {
        skippedUnreplicated += 1;
        continue;
      }
      queueChromaRowCleanup(db, CHROMA_DOC_TYPES.prompt, doomed.id);
      commitContentRowDelete(db, cloudSync, 'prompt', 'user_prompts', originLocalId);
      deleted += 1;
    }
    return { deleted, skippedUnreplicated };
  }).immediate();
}

/**
 * Run the one-time cleanup. Refuses (recording nothing, so the scheduler retries) when sync is
 * configured without a device id, or when doomed rows exist and no backup newer than
 * maxBackupAgeHours can be found or made. A run with nothing to delete needs no backup.
 */
export async function runPromptRepeatCleanup(deps: PromptRepeatCleanupDeps): Promise<PromptRepeatCleanupResult> {
  if (isPromptRepeatCleanupDone(deps.db)) return { status: 'nothing', deleted: 0, skippedUnreplicated: 0 };

  const cloudSync = deps.getCloudSync();
  if (cloudSync?.isConfigured() && !cloudSync.localDeviceId()) {
    logger.warn('SYSTEM', 'Prompt repeat cleanup refused: cloud sync is configured but has no device id, and an unreplicated delete would strand replicas');
    return { status: 'refused-sync-identity', deleted: 0, skippedUnreplicated: 0 };
  }

  const scan = await scanPromptRepeats(deps.db, { shouldStop: deps.shouldStop });
  if (deps.shouldStop?.()) return { status: 'stopped', deleted: 0, skippedUnreplicated: 0 };
  const counts = {
    doomed: scan.doomed.length,
    keptLatest: scan.keptLatest,
    remoteRepeats: scan.skippedRemote,
    repeatRows: scan.remainingRepeatRows,
    repeatBytes: scan.remainingRepeatBytes,
  };

  if (scan.doomed.length === 0) {
    logger.info('SYSTEM', 'Prompt repeat cleanup found nothing to delete', counts);
    recordCleanupDone(deps.db, { deleted: 0, ...counts });
    return { status: 'nothing', deleted: 0, skippedUnreplicated: 0 };
  }
  if (!await hasRecentBackup(deps)) {
    logger.warn('SYSTEM', 'Prompt repeat cleanup refused: no claude-mem.db backup newer than the limit exists and none could be made. Nothing was deleted', {
      ...counts,
      maxBackupAgeHours: deps.maxBackupAgeHours ?? DEFAULT_MAX_BACKUP_AGE_HOURS,
    });
    return { status: 'refused-no-backup', deleted: 0, skippedUnreplicated: 0 };
  }

  logger.info('SYSTEM', 'Prompt repeat cleanup deleting repeated prompts', counts);
  const batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
  const sleep = deps.sleep ?? defaultSleep;
  let deleted = 0;
  let skippedUnreplicated = 0;
  for (let start = 0; start < scan.doomed.length; start += batchSize) {
    if (deps.shouldStop?.() || !await waitForTombstoneBackpressure(deps, cloudSync)) {
      logger.info('SYSTEM', 'Prompt repeat cleanup stopped before finishing; it resumes on the next run', { deleted });
      return { status: 'stopped', deleted, skippedUnreplicated };
    }
    const result = deleteBatch(deps.db, cloudSync, scan.doomed.slice(start, start + batchSize));
    deleted += result.deleted;
    skippedUnreplicated += result.skippedUnreplicated;
    await sleep(deps.pauseMs ?? DEFAULT_PAUSE_BETWEEN_BATCHES_MS);
  }

  logger.info('SYSTEM', 'Prompt repeat cleanup finished', { deleted, skippedUnreplicated, ...counts });
  recordCleanupDone(deps.db, { deleted, skippedUnreplicated, ...counts });
  return { status: 'done', deleted, skippedUnreplicated };
}

/** Nothing left for the scheduler to do: cleanup recorded done, index complete and merged (or unavailable), no Chroma ids waiting. */
function isSettled(deps: PromptRepeatCleanupDeps): boolean {
  try {
    if (!isPromptRepeatCleanupDone(deps.db)) return false;
    const indexPending = promptTrigramIndexExists(deps.db) && !isPromptTrigramIndexSettled(deps.db);
    if (indexPending) return false;
    return !deps.getChromaSync() || !hasPendingChromaCleanup(deps.db);
  } catch {
    // A closed or unreadable database: nothing more can be done from here.
    return true;
  }
}

async function buildIndexWhenFewRepeatsRemain(deps: PromptRepeatCleanupDeps): Promise<void> {
  if (!promptTrigramIndexExists(deps.db) || isPromptTrigramIndexSettled(deps.db)) return;
  // A complete index only owes its final merge: no repeat gate, the rows are already indexed.
  if (isPromptTrigramIndexComplete(deps.db)) {
    await buildPromptTrigramIndexInBoundedSteps(deps.db, { shouldStop: deps.shouldStop });
    return;
  }
  const scan = await scanPromptRepeats(deps.db, { shouldStop: deps.shouldStop });
  if (scan.remainingRepeatRows > INDEX_GATE_MAX_REPEAT_ROWS || scan.remainingRepeatBytes > INDEX_GATE_MAX_REPEAT_BYTES) {
    logger.info('SYSTEM', 'Prompt trigram index waits: too many repeated prompts remain (other devices must delete theirs first)', {
      repeatRows: scan.remainingRepeatRows,
      repeatBytes: scan.remainingRepeatBytes,
    });
    return;
  }
  await buildPromptTrigramIndexInBoundedSteps(deps.db, { shouldStop: deps.shouldStop });
}

/**
 * Schedule cleanup, then the trigram index build, then the Chroma drain, on an unref'd timer
 * chain so startup never waits for it. Anything unfinished (refused, gated, paused, failed)
 * runs again after recheckMs. Returns null when everything is already settled.
 */
export function schedulePromptRepeatCleanupThenIndex(deps: PromptRepeatCleanupDeps): { cancel(): void } | null {
  if (isSettled(deps)) return null;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stoppable: PromptRepeatCleanupDeps = { ...deps, shouldStop: () => cancelled || (deps.shouldStop?.() ?? false) };

  const arm = (delayMs: number): void => {
    if (cancelled) return;
    timer = setTimeout(() => { void tick(); }, delayMs);
    timer.unref?.();
  };

  const tick = async (): Promise<void> => {
    try {
      await runPromptRepeatCleanup(stoppable);
      if (isPromptRepeatCleanupDone(stoppable.db)) await buildIndexWhenFewRepeatsRemain(stoppable);
      const chroma = stoppable.getChromaSync();
      if (chroma && !cancelled) await drainChromaRowCleanup(stoppable.db, chroma, { shouldStop: stoppable.shouldStop });
    } catch (error) {
      logger.warn('SYSTEM', 'Prompt repeat cleanup stopped on an error; it retries later', {}, error instanceof Error ? error : new Error(String(error)));
    }
    if (!cancelled && !isSettled(stoppable)) arm(deps.recheckMs ?? DEFAULT_RECHECK_MS);
  };

  arm(deps.startDelayMs ?? DEFAULT_START_DELAY_MS);
  return {
    cancel(): void {
      cancelled = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
