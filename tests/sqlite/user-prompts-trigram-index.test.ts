import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { LATEST_SCHEMA_VERSION } from '../../src/services/sqlite/connection.js';
import {
  buildPromptTrigramIndexInBoundedSteps,
  isPromptTrigramIndexComplete,
  readPromptTrigramState,
  schedulePromptTrigramIndexBuild,
} from '../../src/services/infrastructure/PromptSearchIndex.js';

let store: SessionStore;
let db: Database;

function addPrompt(text: string, id?: number): number {
  const result = db.prepare(`
    INSERT INTO user_prompts (id, session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
    VALUES (?, 1, 'c1', ?, ?, 'x', 1000)
  `).run(id ?? null, id ?? 1, text);
  return Number(result.lastInsertRowid);
}

function match(term: string): number[] {
  return (db.prepare('SELECT rowid FROM user_prompts_trigram WHERE user_prompts_trigram MATCH ? ORDER BY rowid')
    .all(`"${term}"`) as Array<{ rowid: number }>).map(row => row.rowid);
}

function integrityCheck(): void {
  db.run("INSERT INTO user_prompts_trigram(user_prompts_trigram, rank) VALUES('integrity-check', 1)");
}

/** Reopen the same database with seeded rows in place and the index forced back to empty. */
function resetIndexToEmpty(): void {
  db.run('UPDATE user_prompts_trigram_state SET indexed_through = 0, merged = 0');
  db.run("INSERT INTO user_prompts_trigram(user_prompts_trigram) VALUES('delete-all')");
}

beforeEach(() => {
  store = new SessionStore(':memory:');
  db = store.db;
  db.prepare(`INSERT INTO sdk_sessions (id, content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
    VALUES (1, 'c1', 'm1', 'p', 'x', 1000, 'active')`).run();
});

afterEach(() => {
  store.close();
});

describe('v69 prompt trigram index', () => {
  it('creates the index, state row and three triggers, and is idempotent on reopen', () => {
    expect(LATEST_SCHEMA_VERSION).toBe(69);
    const names = (db.query("SELECT name FROM sqlite_master WHERE name LIKE 'user_prompts_trigram%' ORDER BY name").all() as Array<{ name: string }>)
      .map(row => row.name);
    expect(names).toEqual(expect.arrayContaining([
      'user_prompts_trigram', 'user_prompts_trigram_state', 'user_prompts_trigram_ad', 'user_prompts_trigram_ai', 'user_prompts_trigram_au',
    ]));
    expect(db.query('SELECT version FROM schema_versions WHERE version = 69').all()).toHaveLength(1);

    addPrompt('hello world');
    const before = readPromptTrigramState(db);
    const again = new SessionStore(db);
    expect(readPromptTrigramState(again.db)).toEqual(before);
    expect(db.query('SELECT version FROM schema_versions WHERE version = 69').all()).toHaveLength(1);
  });

  it('starts complete on an empty table, so inserts are indexed by the trigger alone', () => {
    expect(isPromptTrigramIndexComplete(db)).toBe(true);
    const id = addPrompt('findable text');
    expect(match('findable')).toEqual([id]);
  });

  it('resets to an empty, incomplete index when a trigger is missing on open', () => {
    addPrompt('alpha beta');
    db.run('DROP TRIGGER user_prompts_trigram_ad');
    new SessionStore(db);
    const state = readPromptTrigramState(db)!;
    expect(state.complete).toBe(false);
    expect(state.indexedThrough).toBe('0');
    expect(isPromptTrigramIndexComplete(db)).toBe(false);
    expect(db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'user_prompts_trigram_%'").get()).toEqual({ n: 3 });
  });
});

describe('bounded build', () => {
  beforeEach(() => {
    // Rows land before the index covers them: reset the (empty-table complete) state.
    for (let i = 1; i <= 7; i++) addPrompt(`prompt number ${i} term${i}`, i);
    resetIndexToEmpty();
  });

  it('advances the cursor per step, stops on request and resumes to completion', async () => {
    let steps = 0;
    const first = await buildPromptTrigramIndexInBoundedSteps(db, {
      rowsPerStep: 2, pauseMs: 0, shouldStop: () => steps++ >= 2,
    });
    expect(first.stopped).toBe(true);
    expect(first.rowsIndexed).toBe(4);
    expect(readPromptTrigramState(db)).toMatchObject({ indexedThrough: '4', complete: false });
    expect(isPromptTrigramIndexComplete(db)).toBe(false);

    const second = await buildPromptTrigramIndexInBoundedSteps(db, { rowsPerStep: 2, pauseMs: 0 });
    expect(second).toMatchObject({ complete: true, merged: true, stopped: false, rowsIndexed: 3 });
    expect(isPromptTrigramIndexComplete(db)).toBe(true);
    for (let i = 1; i <= 7; i++) expect(match(`term${i}`)).toEqual([i]);
    integrityCheck();
  });

  it('a stop during the merge leaves the index complete but unmerged, and the next run merges', async () => {
    let calls = 0;
    const partial = await buildPromptTrigramIndexInBoundedSteps(db, {
      rowsPerStep: 100, pauseMs: 0, pagesPerMergeStep: 1,
      shouldStop: () => calls++ >= 2, // build step, then stop before the first merge step
    });
    expect(partial).toMatchObject({ complete: true, merged: false, stopped: true, mergeSteps: 0 });
    expect(readPromptTrigramState(db)).toMatchObject({ complete: true, merged: false });
    expect(isPromptTrigramIndexComplete(db)).toBe(true);

    const rest = await buildPromptTrigramIndexInBoundedSteps(db, { pauseMs: 0 });
    expect(rest.mergeSteps).toBeGreaterThanOrEqual(1);
    expect(readPromptTrigramState(db)).toMatchObject({ complete: true, merged: true });
    integrityCheck();
  });

  it('keeps the index consistent with writes above and below the cursor during the build', async () => {
    await buildPromptTrigramIndexInBoundedSteps(db, { rowsPerStep: 3, pauseMs: 0, shouldStop: (() => { let n = 0; return () => n++ >= 1; })() });
    expect(readPromptTrigramState(db)!.indexedThrough).toBe('3');

    db.run("UPDATE user_prompts SET prompt_text = 'rewritten below cursor' WHERE id = 2");
    db.run("UPDATE user_prompts SET prompt_text = 'rewritten above cursor' WHERE id = 6");
    db.run('DELETE FROM user_prompts WHERE id = 1');
    db.run('DELETE FROM user_prompts WHERE id = 7');
    const late = addPrompt('inserted late');

    await buildPromptTrigramIndexInBoundedSteps(db, { rowsPerStep: 3, pauseMs: 0 });
    integrityCheck();
    expect(match('term2')).toEqual([]);
    expect(match('rewritten')).toEqual([2, 6]);
    expect(match('term1')).toEqual([]);
    expect(match('term7')).toEqual([]);
    expect(match('inserted')).toEqual([late]);
  });
});

describe('triggers after completion', () => {
  it('track insert, text update, delete and cascade delete; bookkeeping updates do not touch the index', () => {
    const id = addPrompt('original wording');
    expect(match('original')).toEqual([id]);

    db.run("UPDATE user_prompts SET prompt_text = 'changed wording' WHERE id = ?", [id]);
    expect(match('original')).toEqual([]);
    expect(match('changed')).toEqual([id]);

    const before = (db.query('SELECT total_changes() AS n').get() as { n: number }).n;
    db.run('UPDATE user_prompts SET created_at_epoch = 2000 WHERE id = ?', [id]);
    db.run("UPDATE user_prompts SET prompt_text = prompt_text WHERE id = ?", [id]);
    expect((db.query('SELECT total_changes() AS n').get() as { n: number }).n - before).toBe(2);
    integrityCheck();

    db.run('DELETE FROM user_prompts WHERE id = ?', [id]);
    expect(match('changed')).toEqual([]);

    const cascaded = addPrompt('goes with session');
    expect(match('goes with')).toEqual([cascaded]);
    db.run('DELETE FROM sdk_sessions WHERE id = 1');
    expect(match('goes with')).toEqual([]);
    integrityCheck();
  });
});

describe('scheduler', () => {
  it('returns null when there is nothing to build and a cancellable handle otherwise', () => {
    expect(schedulePromptTrigramIndexBuild(db)).toBeNull();
    addPrompt('some text');
    resetIndexToEmpty();
    const handle = schedulePromptTrigramIndexBuild(db, { startDelayMs: 60_000 });
    expect(handle).not.toBeNull();
    handle!.cancel();
    expect(readPromptTrigramState(db)!.complete).toBe(false);
  });
});
