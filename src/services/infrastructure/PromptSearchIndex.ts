import { Database } from 'bun:sqlite';
import { logger } from '../../utils/logger.js';

// Substring prompt search used to scan every stored prompt with LIKE. An FTS5 trigram index
// over user_prompts.prompt_text finds the candidate rows instead; LIKE stays the final
// predicate, so what matches does not change. The index is an external-content table kept
// current by three triggers, but only for rows at or below a cursor (indexed_through). Rows
// above it are filled in by the bounded, resumable build below, so the schema migration
// itself never indexes gigabytes of text. The cursor is the sentinel once every row is covered.

export const PROMPT_TRIGRAM_TABLE = 'user_prompts_trigram';
export const PROMPT_TRIGRAM_STATE_TABLE = 'user_prompts_trigram_state';
export const PROMPT_TRIGRAM_TRIGGER_NAMES = [
  'user_prompts_trigram_ai',
  'user_prompts_trigram_ad',
  'user_prompts_trigram_au',
] as const;

/** Largest signed 64-bit integer. Compared in SQL: it does not survive a JS number. */
export const PROMPT_TRIGRAM_COMPLETE = '9223372036854775807';

export const PROMPT_TRIGRAM_TABLE_SQL = `CREATE VIRTUAL TABLE ${PROMPT_TRIGRAM_TABLE} USING fts5(
  prompt_text, content='user_prompts', content_rowid='id', tokenize='trigram')`;

export const PROMPT_TRIGRAM_STATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${PROMPT_TRIGRAM_STATE_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  indexed_through INTEGER NOT NULL DEFAULT 0,
  merged INTEGER NOT NULL DEFAULT 0
)`;

const COVERED = `old.id <= (SELECT indexed_through FROM ${PROMPT_TRIGRAM_STATE_TABLE} WHERE id = 1)`;

// An FTS5 'delete' for a rowid that was never indexed corrupts the index, hence the guard.
export const PROMPT_TRIGRAM_TRIGGERS_SQL: Record<(typeof PROMPT_TRIGRAM_TRIGGER_NAMES)[number], string> = {
  user_prompts_trigram_ai: `CREATE TRIGGER user_prompts_trigram_ai AFTER INSERT ON user_prompts
    WHEN new.id <= (SELECT indexed_through FROM ${PROMPT_TRIGRAM_STATE_TABLE} WHERE id = 1)
    BEGIN
      INSERT INTO ${PROMPT_TRIGRAM_TABLE}(rowid, prompt_text) VALUES (new.id, new.prompt_text);
    END`,
  user_prompts_trigram_ad: `CREATE TRIGGER user_prompts_trigram_ad AFTER DELETE ON user_prompts
    WHEN ${COVERED}
    BEGIN
      INSERT INTO ${PROMPT_TRIGRAM_TABLE}(${PROMPT_TRIGRAM_TABLE}, rowid, prompt_text)
        VALUES ('delete', old.id, old.prompt_text);
    END`,
  user_prompts_trigram_au: `CREATE TRIGGER user_prompts_trigram_au AFTER UPDATE OF prompt_text ON user_prompts
    WHEN ${COVERED} AND old.prompt_text IS NOT new.prompt_text
    BEGIN
      INSERT INTO ${PROMPT_TRIGRAM_TABLE}(${PROMPT_TRIGRAM_TABLE}, rowid, prompt_text)
        VALUES ('delete', old.id, old.prompt_text);
      INSERT INTO ${PROMPT_TRIGRAM_TABLE}(rowid, prompt_text) VALUES (new.id, new.prompt_text);
    END`,
};

const DEFAULT_ROWS_PER_STEP = 100;
const DEFAULT_PAUSE_MS = 25;
const DEFAULT_PAGES_PER_MERGE_STEP = 256;
const DEFAULT_START_DELAY_MS = 120_000;

export interface PromptTrigramState {
  /** Cursor as decimal text (the sentinel is past Number.MAX_SAFE_INTEGER). */
  indexedThrough: string;
  complete: boolean;
  merged: boolean;
}

/** Null when the state table is absent (no index on this database). */
export function readPromptTrigramState(db: Database): PromptTrigramState | null {
  try {
    const row = db.prepare(`
      SELECT CAST(indexed_through AS TEXT) AS cursor,
             indexed_through = ${PROMPT_TRIGRAM_COMPLETE} AS complete,
             merged
      FROM ${PROMPT_TRIGRAM_STATE_TABLE} WHERE id = 1
    `).get() as { cursor: string; complete: number; merged: number } | null;
    if (!row) return null;
    return { indexedThrough: row.cursor, complete: row.complete === 1, merged: row.merged === 1 };
  } catch {
    return null;
  }
}

/** True only when the index covers every row and its table exists; false on any error. */
export function isPromptTrigramIndexComplete(db: Database): boolean {
  try {
    const row = db.prepare(`
      SELECT 1 AS ok FROM ${PROMPT_TRIGRAM_STATE_TABLE}
      WHERE id = 1 AND indexed_through = ${PROMPT_TRIGRAM_COMPLETE}
        AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${PROMPT_TRIGRAM_TABLE}')
    `).get();
    return row != null;
  } catch {
    return false;
  }
}

export interface PromptTrigramBuildOptions {
  rowsPerStep?: number;
  pauseMs?: number;
  pagesPerMergeStep?: number;
  shouldStop?: () => boolean;
}

export interface PromptTrigramBuildResult {
  rowsIndexed: number;
  steps: number;
  mergeSteps: number;
  complete: boolean;
  merged: boolean;
  stopped: boolean;
}

function pause(milliseconds: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}

function totalChanges(db: Database): number {
  return (db.query('SELECT total_changes() AS changes').get() as { changes: number }).changes;
}

/**
 * One build step in one transaction: index the next rowsPerStep rows above the cursor and
 * advance the cursor. A step that finds no rows sets the sentinel in the same transaction, so
 * a row inserted meanwhile is either seen by this step's check or indexed by the trigger.
 */
function indexNextRows(db: Database, rowsPerStep: number): number {
  return db.transaction((): number => {
    const state = db.prepare(`SELECT indexed_through AS cursor FROM ${PROMPT_TRIGRAM_STATE_TABLE} WHERE id = 1`)
      .get() as { cursor: number };
    const page = db.prepare(
      'SELECT MAX(id) AS hi, COUNT(*) AS n FROM (SELECT id FROM user_prompts WHERE id > ? ORDER BY id LIMIT ?)',
    ).get(state.cursor, rowsPerStep) as { hi: number | null; n: number };
    if (page.hi === null) {
      db.prepare(`UPDATE ${PROMPT_TRIGRAM_STATE_TABLE} SET indexed_through = ${PROMPT_TRIGRAM_COMPLETE} WHERE id = 1`).run();
      return 0;
    }
    db.prepare(`
      INSERT INTO ${PROMPT_TRIGRAM_TABLE}(rowid, prompt_text)
      SELECT id, prompt_text FROM user_prompts WHERE id > ? AND id <= ? ORDER BY id
    `).run(state.cursor, page.hi);
    db.prepare(`UPDATE ${PROMPT_TRIGRAM_STATE_TABLE} SET indexed_through = ? WHERE id = 1`).run(page.hi);
    return page.n;
  }).immediate();
}

/**
 * Build (or resume) the index in bounded steps, then merge its b-trees in bounded steps and
 * record that in the state table. Every step commits on its own, so a stop or a crash at any
 * point resumes from the committed cursor or merge flag. The event loop gets a pause between
 * steps; the stop flag is checked before each one.
 */
export async function buildPromptTrigramIndexInBoundedSteps(
  db: Database,
  options: PromptTrigramBuildOptions = {},
): Promise<PromptTrigramBuildResult> {
  const rowsPerStep = options.rowsPerStep ?? DEFAULT_ROWS_PER_STEP;
  const pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
  const pagesPerMergeStep = options.pagesPerMergeStep ?? DEFAULT_PAGES_PER_MERGE_STEP;
  const shouldStop = options.shouldStop ?? (() => false);
  const result: PromptTrigramBuildResult = {
    rowsIndexed: 0, steps: 0, mergeSteps: 0, complete: false, merged: false, stopped: false,
  };

  let state = readPromptTrigramState(db);
  if (!state) return result;

  while (!state.complete) {
    if (shouldStop()) {
      result.stopped = true;
      return result;
    }
    result.rowsIndexed += indexNextRows(db, rowsPerStep);
    result.steps += 1;
    state = readPromptTrigramState(db);
    if (!state) return result;
    if (!state.complete) await pause(pauseMs);
  }
  result.complete = true;

  if (state.merged) {
    result.merged = true;
    return result;
  }
  const mergeStep = db.prepare(`INSERT INTO ${PROMPT_TRIGRAM_TABLE}(${PROMPT_TRIGRAM_TABLE}, rank) VALUES('merge', ?)`);
  while (true) {
    if (shouldStop()) {
      result.stopped = true;
      return result;
    }
    const before = totalChanges(db);
    mergeStep.run(result.mergeSteps === 0 ? -pagesPerMergeStep : pagesPerMergeStep);
    result.mergeSteps += 1;
    if (totalChanges(db) - before < 2) break;
    await pause(pauseMs);
  }
  db.prepare(`UPDATE ${PROMPT_TRIGRAM_STATE_TABLE} SET merged = 1 WHERE id = 1`).run();
  result.merged = true;
  logger.info('SYSTEM', 'Prompt trigram index built', {
    rowsIndexed: result.rowsIndexed, steps: result.steps, mergeSteps: result.mergeSteps,
  });
  return result;
}

export interface PromptTrigramScheduleOptions extends PromptTrigramBuildOptions {
  startDelayMs?: number;
}

/**
 * Start the build on an unref'd timer so worker startup never waits for it. Returns null when
 * there is no index or it is already complete and merged; otherwise a handle whose cancel()
 * clears the timer and stops a running build at its next step.
 */
export function schedulePromptTrigramIndexBuild(
  db: Database,
  options: PromptTrigramScheduleOptions = {},
): { cancel(): void } | null {
  const state = readPromptTrigramState(db);
  if (!state || (state.complete && state.merged)) return null;

  let cancelled = false;
  const timer = setTimeout(() => {
    if (cancelled) return;
    buildPromptTrigramIndexInBoundedSteps(db, {
      ...options,
      shouldStop: () => cancelled || (options.shouldStop?.() ?? false),
    }).catch(error => {
      logger.warn('SYSTEM', 'Prompt trigram index build stopped before finishing', {}, error instanceof Error ? error : new Error(String(error)));
    });
  }, options.startDelayMs ?? DEFAULT_START_DELAY_MS);
  timer.unref?.();
  return {
    cancel(): void {
      cancelled = true;
      clearTimeout(timer);
    },
  };
}
