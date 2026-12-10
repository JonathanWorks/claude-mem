import type { Database } from 'bun:sqlite';
import { logger } from '../../utils/logger.js';
import { mergeFtsTableInBoundedSteps } from './FtsMaintenance.js';

// Prompt search by substring (searchUserPrompts) scans every prompt row. A trigram FTS5 index
// answers the same query from an index (schema v69). The index is filled in bounded steps
// off the startup path, behind a cursor, so a multi-gigabyte backlog never holds the writer.
//
// Cursor invariant: user_prompts_trigram holds exactly the rows with id <= indexed_through
// (user_prompts_trigram_state). The v69 triggers only touch rows inside that range, because an
// FTS5 'delete' for a rowid that was never indexed corrupts an external-content index. The
// index is complete once the cursor reaches PROMPT_INDEX_COMPLETE_SENTINEL, which every
// future id is below; search reads only a complete index.
//
// The build ends with one bounded FTS5 'merge' of the new index: an insert-only build leaves
// many small b-tree segments, and merging them once keeps the 1-2 ms lookups. (The one-time
// FtsMaintenance reclaim cannot do it: it is skipped on every host that already ran it.)
// Later inserts and deletes are small and left to FTS5's own automerge.
//
// The merge runs AFTER the cursor reaches the sentinel, so a stop or crash can land between the
// two. Its completion is therefore recorded apart from the cursor (`merged` in
// user_prompts_trigram_state, set only when the merge ran to its end), and a complete but
// unmerged index resumes the merge on the next call. Search needs only the cursor; the
// scheduler is settled only when both are done (isPromptTrigramIndexSettled).

/** SQLite's largest INTEGER. Compared in SQL: a JS number cannot hold it exactly. */
export const PROMPT_INDEX_COMPLETE_SENTINEL_SQL = '9223372036854775807';

const DEFAULT_ROWS_PER_STEP = 100;
const DEFAULT_PAUSE_BETWEEN_STEPS_MS = 25;

export interface PromptTrigramIndexBuildOptions {
  rowsPerStep?: number;
  pauseBetweenStepsMs?: number;
  /** Polled before each step; true stops the build (the cursor keeps what is done). */
  shouldStop?: () => boolean;
  /** Called after each committed step (tests interleave writes here). */
  afterStep?: (step: number) => void;
}

export interface PromptTrigramIndexBuildResult {
  steps: number;
  rows: number;
  complete: boolean;
  /** FTS5 merge steps run after the build completed (0 when this call did not finish the build). */
  mergeSteps: number;
}

/** True only when the v69 index exists and has indexed every prompt row. False on any error. */
export function isPromptTrigramIndexComplete(db: Database): boolean {
  try {
    const row = db.query(
      `SELECT indexed_through = ${PROMPT_INDEX_COMPLETE_SENTINEL_SQL} AS complete
       FROM user_prompts_trigram_state WHERE id = 1`
    ).get() as { complete: number } | null;
    if (!row || row.complete !== 1) return false;
    db.query('SELECT 1 FROM user_prompts_trigram LIMIT 1').get();
    return true;
  } catch {
    return false;
  }
}

/** True only when the final merge of the complete index ran to its end. False on any error. */
export function isPromptTrigramIndexMerged(db: Database): boolean {
  try {
    const row = db.query('SELECT merged FROM user_prompts_trigram_state WHERE id = 1').get() as { merged: number } | null;
    return row?.merged === 1;
  } catch {
    return false;
  }
}

/** Nothing left to build or merge: the cursor is complete and the final merge finished. */
export function isPromptTrigramIndexSettled(db: Database): boolean {
  return isPromptTrigramIndexComplete(db) && isPromptTrigramIndexMerged(db);
}

/** True when the index table and its cursor exist (FTS5 with the trigram tokenizer was available at v69). */
export function promptTrigramIndexExists(db: Database): boolean {
  try {
    return db.query('SELECT 1 FROM user_prompts_trigram_state WHERE id = 1').get() != null
      && db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_prompts_trigram'").get() != null;
  } catch {
    return false;
  }
}

function pause(milliseconds: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}

/**
 * Index the next page of prompt rows in one short transaction. The last page sets the
 * sentinel in the same transaction, so there is no instant where the index reads complete
 * but misses a row, or reads incomplete with every row indexed and a trigger-less gap.
 * Returns the rows indexed and whether the index is now complete.
 */
function indexNextPage(db: Database, rowsPerStep: number): { rows: number; complete: boolean } {
  return db.transaction(() => {
    const state = db.query(
      `SELECT indexed_through AS cursor, indexed_through = ${PROMPT_INDEX_COMPLETE_SENTINEL_SQL} AS complete
       FROM user_prompts_trigram_state WHERE id = 1`
    ).get() as { cursor: number; complete: number } | null;
    if (!state) throw new Error('user_prompts_trigram_state has no cursor row; reopen the database to repair the prompt index');
    if (state.complete === 1) return { rows: 0, complete: true };

    const page = db.query(
      'SELECT id FROM user_prompts WHERE id > ? ORDER BY id LIMIT ?'
    ).all(state.cursor, rowsPerStep) as Array<{ id: number }>;
    if (page.length > 0) {
      const lastId = page[page.length - 1].id;
      db.prepare(
        `INSERT INTO user_prompts_trigram(rowid, prompt_text)
         SELECT id, prompt_text FROM user_prompts WHERE id > ? AND id <= ? ORDER BY id`
      ).run(state.cursor, lastId);
      db.prepare('UPDATE user_prompts_trigram_state SET indexed_through = ? WHERE id = 1').run(lastId);
    }
    if (page.length < rowsPerStep) {
      db.prepare(`UPDATE user_prompts_trigram_state SET indexed_through = ${PROMPT_INDEX_COMPLETE_SENTINEL_SQL} WHERE id = 1`).run();
      return { rows: page.length, complete: true };
    }
    return { rows: page.length, complete: false };
  }).immediate();
}

/**
 * Run the final merge of a complete index and record it, unless a stop was requested: a merge
 * cut short is valid but unfinished, so `merged` stays 0 and the next call resumes it. A failed
 * merge leaves the complete index searchable and is retried the same way.
 */
async function mergeCompleteIndex(db: Database, options: PromptTrigramIndexBuildOptions, pauseMs: number): Promise<number> {
  let mergeSteps = 0;
  try {
    mergeSteps = await mergeFtsTableInBoundedSteps(db, 'user_prompts_trigram', {
      pauseBetweenMergeStepsMs: pauseMs,
      shouldStop: options.shouldStop,
    });
    if (!options.shouldStop?.()) {
      db.prepare('UPDATE user_prompts_trigram_state SET merged = 1 WHERE id = 1').run();
    }
  } catch (error) {
    logger.warn('SYSTEM', 'Prompt trigram index merge failed; the index stays usable unmerged and the merge is retried', { mergeSteps }, error instanceof Error ? error : new Error(String(error)));
  }
  return mergeSteps;
}

/**
 * Build the trigram prompt index in bounded steps: rowsPerStep rows per transaction, a pause
 * between steps so requests keep being served, resumable from the cursor after a stop or a
 * crash. A complete index whose final merge has not finished resumes that merge. Does nothing
 * when the index is complete and merged, or unavailable.
 */
export async function buildPromptTrigramIndexInBoundedSteps(
  db: Database,
  options: PromptTrigramIndexBuildOptions = {}
): Promise<PromptTrigramIndexBuildResult> {
  const rowsPerStep = options.rowsPerStep ?? DEFAULT_ROWS_PER_STEP;
  const pauseMs = options.pauseBetweenStepsMs ?? DEFAULT_PAUSE_BETWEEN_STEPS_MS;
  if (!promptTrigramIndexExists(db)) return { steps: 0, rows: 0, complete: false, mergeSteps: 0 };

  let steps = 0;
  let rows = 0;
  let complete = isPromptTrigramIndexComplete(db);
  while (!complete) {
    if (options.shouldStop?.()) return { steps, rows, complete: false, mergeSteps: 0 };
    const page = indexNextPage(db, rowsPerStep);
    if (page.rows > 0) steps += 1;
    rows += page.rows;
    options.afterStep?.(steps);
    complete = page.complete;
    if (!complete) await pause(pauseMs);
  }

  if (isPromptTrigramIndexMerged(db)) return { steps, rows, complete: true, mergeSteps: 0 };
  const mergeSteps = await mergeCompleteIndex(db, options, pauseMs);
  logger.info('SYSTEM', 'Prompt trigram index build finished', { steps, rows, mergeSteps, merged: isPromptTrigramIndexMerged(db) });
  return { steps, rows, complete: true, mergeSteps };
}
