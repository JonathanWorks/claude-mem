// v69: a trigram FTS5 index over user_prompts.prompt_text, cursor-guarded triggers, and a
// bounded build. The index must stay in step with the table through inserts, deletes and text
// updates, must not grow on bookkeeping updates (the v54 bloat), and must never corrupt when a
// row it does not hold yet is deleted.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LATEST_SCHEMA_VERSION } from '../../src/services/sqlite/connection.js';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import {
  buildPromptTrigramIndexInBoundedSteps,
  isPromptTrigramIndexComplete,
  isPromptTrigramIndexMerged,
  isPromptTrigramIndexSettled,
} from '../../src/services/infrastructure/PromptSearchIndex.js';

const TRIGGERS = ['user_prompts_trigram_ai', 'user_prompts_trigram_ad', 'user_prompts_trigram_au'];
// Names schema v54 drops on every start; v69 must not reuse them.
const V54_DROP_LIST = ['user_prompts_fts', 'user_prompts_ai', 'user_prompts_ad', 'user_prompts_au'];

describe('v69 prompt trigram index', () => {
  let dir: string;
  let dbPath: string;
  let store: SessionStore;
  let sessionDbId: number;
  let promptNumber: number;

  const open = (): SessionStore => new SessionStore(dbPath, { syncOpsEnabled: false });
  const addPrompt = (text: string): number => store.saveUserPrompt('content-1', ++promptNumber, text, sessionDbId);
  const matchIds = (term: string): number[] => (store.db.query(
    'SELECT rowid AS id FROM user_prompts_trigram WHERE user_prompts_trigram MATCH ? ORDER BY rowid'
  ).all(`"${term}"`) as Array<{ id: number }>).map(row => row.id);
  const likeIds = (term: string): number[] => (store.db.query(
    "SELECT id FROM user_prompts WHERE prompt_text LIKE ? ESCAPE '\\' ORDER BY id"
  ).all(`%${term}%`) as Array<{ id: number }>).map(row => row.id);
  const cursor = (): number => (store.db.query('SELECT indexed_through AS c FROM user_prompts_trigram_state WHERE id = 1').get() as { c: number }).c;
  const totalChanges = (): number => (store.db.query('SELECT total_changes() AS n').get() as { n: number }).n;
  const integrityCheck = (): void => {
    store.db.run("INSERT INTO user_prompts_trigram(user_prompts_trigram, rank) VALUES('integrity-check', 1)");
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cmem-trigram-index-'));
    dbPath = join(dir, 'db.sqlite');
    store = open();
    sessionDbId = store.createSDKSession('content-1', 'project', 'first', undefined, 'claude');
    promptNumber = 0;
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('records schema 69, creates the index, state, triggers and Chroma queue, and keeps v54 names free', () => {
    expect(LATEST_SCHEMA_VERSION).toBe(69);
    expect(store.db.query('SELECT version FROM schema_versions WHERE version = 69').get()).not.toBeNull();
    const names = (store.db.query("SELECT name FROM sqlite_master WHERE name LIKE 'user_prompts_%' OR name = 'chroma_row_cleanup_pending'")
      .all() as Array<{ name: string }>).map(row => row.name);
    for (const name of ['user_prompts_trigram', 'user_prompts_trigram_state', 'chroma_row_cleanup_pending', ...TRIGGERS]) {
      expect(names).toContain(name);
    }
    for (const name of V54_DROP_LIST) expect(names).not.toContain(name);
    expect(isPromptTrigramIndexComplete(store.db)).toBe(false);
  });

  it('keeps the index and its cursor across a reopen', async () => {
    addPrompt('alpha beta');
    await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
    expect(isPromptTrigramIndexComplete(store.db)).toBe(true);
    store.close();
    store = open();
    expect(isPromptTrigramIndexComplete(store.db)).toBe(true);
    expect(matchIds('alpha')).toHaveLength(1);
  });

  it('builds in small steps while rows are inserted, deleted and updated between them, and converges with LIKE', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => addPrompt(`needle number ${i} haystack`));
    let step = 0;
    const result = await buildPromptTrigramIndexInBoundedSteps(store.db, {
      rowsPerStep: 2,
      pauseBetweenStepsMs: 0,
      afterStep: () => {
        step += 1;
        if (step === 1) addPrompt('late arrival needle');
        if (step === 2) store.db.run('DELETE FROM user_prompts WHERE id = ?', [ids[8]]); // not indexed yet
        if (step === 3) store.db.run('DELETE FROM user_prompts WHERE id = ?', [ids[0]]); // already indexed
        if (step === 3) store.db.run("UPDATE user_prompts SET prompt_text = 'rewritten needle' WHERE id = ?", [ids[1]]);
        if (step === 4) store.db.run("UPDATE user_prompts SET prompt_text = 'rewritten later needle' WHERE id = ?", [ids[7]]); // not indexed yet
      },
    });
    expect(result.complete).toBe(true);
    expect(result.steps).toBeGreaterThan(3);
    expect(isPromptTrigramIndexComplete(store.db)).toBe(true);
    integrityCheck();
    for (const term of ['needle', 'haystack', 'rewritten', 'arrival', 'number 4']) {
      expect(matchIds(term)).toEqual(likeIds(term));
    }
    expect(matchIds('needle').length).toBeGreaterThan(0);
  });

  it('stops on request and resumes from the cursor', async () => {
    for (let i = 0; i < 6; i++) addPrompt(`resumable ${i} text`);
    let polls = 0;
    const first = await buildPromptTrigramIndexInBoundedSteps(store.db, {
      rowsPerStep: 2, pauseBetweenStepsMs: 0, shouldStop: () => ++polls > 1,
    });
    expect(first).toMatchObject({ steps: 1, rows: 2, complete: false });
    expect(cursor()).toBeGreaterThan(0);
    const second = await buildPromptTrigramIndexInBoundedSteps(store.db, { rowsPerStep: 2, pauseBetweenStepsMs: 0 });
    expect(second.complete).toBe(true);
    integrityCheck();
    expect(matchIds('resumable')).toEqual(likeIds('resumable'));
  });

  describe('final merge', () => {
    it('merges the new index once at the end of the build and leaves it searchable and intact', async () => {
      for (let i = 0; i < 40; i++) addPrompt(`merge candidate ${i} with some searchable body text`);

      const result = await buildPromptTrigramIndexInBoundedSteps(store.db, { rowsPerStep: 1, pauseBetweenStepsMs: 0 });

      expect(result.complete).toBe(true);
      expect(result.steps).toBeGreaterThan(30);
      expect(result.mergeSteps).toBeGreaterThanOrEqual(1); // the merge path was ENTERED
      integrityCheck();
      expect(matchIds('searchable')).toEqual(likeIds('searchable'));
    });

    it('does not merge when stopped before completion, nor when the index was already complete', async () => {
      for (let i = 0; i < 6; i++) addPrompt(`unfinished ${i} text`);
      let polls = 0;
      const stopped = await buildPromptTrigramIndexInBoundedSteps(store.db, {
        rowsPerStep: 2, pauseBetweenStepsMs: 0, shouldStop: () => ++polls > 1,
      });
      expect(stopped).toMatchObject({ complete: false, mergeSteps: 0 });

      const finished = await buildPromptTrigramIndexInBoundedSteps(store.db, { rowsPerStep: 2, pauseBetweenStepsMs: 0 });
      expect(finished.complete).toBe(true);
      expect(finished.mergeSteps).toBeGreaterThanOrEqual(1);

      const again = await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
      expect(again).toMatchObject({ complete: true, steps: 0, rows: 0, mergeSteps: 0 });
    });
  });

  describe('resuming the final merge', () => {
    const dataRows = (): number => (store.db.query('SELECT COUNT(*) AS n FROM user_prompts_trigram_data').get() as { n: number }).n;
    const seedAndStopAtSentinel = async (): Promise<void> => {
      for (let i = 0; i < 40; i++) addPrompt(`resumable merge ${i} with some searchable body text`);
      // Stop the moment the cursor reaches the sentinel: the merge that follows sees a stop.
      const result = await buildPromptTrigramIndexInBoundedSteps(store.db, {
        rowsPerStep: 1, pauseBetweenStepsMs: 0, shouldStop: () => isPromptTrigramIndexComplete(store.db),
      });
      expect(result).toMatchObject({ complete: true, mergeSteps: 0 });
    };

    it('a stop after the sentinel leaves the index complete but unmerged, and the next call runs the merge', async () => {
      await seedAndStopAtSentinel();
      expect(isPromptTrigramIndexComplete(store.db)).toBe(true);
      expect(isPromptTrigramIndexMerged(store.db)).toBe(false);
      expect(isPromptTrigramIndexSettled(store.db)).toBe(false);
      const unmergedRows = dataRows();

      const resumed = await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });

      expect(resumed).toMatchObject({ complete: true, steps: 0, rows: 0 });
      expect(resumed.mergeSteps).toBeGreaterThanOrEqual(1); // the merge path was ENTERED
      expect(dataRows()).toBeLessThan(unmergedRows); // and it compacted the segments
      expect(isPromptTrigramIndexMerged(store.db)).toBe(true);
      expect(isPromptTrigramIndexSettled(store.db)).toBe(true);
      integrityCheck();
      expect(matchIds('searchable')).toEqual(likeIds('searchable'));
    });

    it('a merge stopped part-way is not recorded as merged, and finishes on the next call', async () => {
      await seedAndStopAtSentinel();
      let polls = 0;
      const cut = await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0, shouldStop: () => polls++ > 0 });
      expect(cut.mergeSteps).toBeGreaterThanOrEqual(1);
      expect(isPromptTrigramIndexMerged(store.db)).toBe(false);

      const finished = await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
      expect(finished.mergeSteps).toBeGreaterThanOrEqual(1);
      expect(isPromptTrigramIndexSettled(store.db)).toBe(true);
    });

    it('a fully merged index does no work', async () => {
      for (let i = 0; i < 6; i++) addPrompt(`already merged ${i}`);
      await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
      expect(isPromptTrigramIndexSettled(store.db)).toBe(true);
      const changesBefore = totalChanges();
      let stepsRun = 0;

      const again = await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0, afterStep: () => { stepsRun += 1; } });

      expect(again).toMatchObject({ complete: true, steps: 0, rows: 0, mergeSteps: 0 });
      expect(stepsRun).toBe(0);
      expect(totalChanges()).toBe(changesBefore);
    });

    it('an unmerged flag survives a reopen, so a restart resumes the merge', async () => {
      await seedAndStopAtSentinel();
      store.close();
      store = open();
      expect(isPromptTrigramIndexComplete(store.db)).toBe(true);
      expect(isPromptTrigramIndexSettled(store.db)).toBe(false);
      expect((await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 })).mergeSteps).toBeGreaterThanOrEqual(1);
      expect(isPromptTrigramIndexSettled(store.db)).toBe(true);
    });

    it('adds the merge flag to a cursor table made before it existed, as unmerged', async () => {
      addPrompt('older database');
      await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
      store.db.run('ALTER TABLE user_prompts_trigram_state DROP COLUMN merged');
      store.close();

      store = open();

      expect(isPromptTrigramIndexComplete(store.db)).toBe(true);
      expect(isPromptTrigramIndexMerged(store.db)).toBe(false);
      await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
      expect(isPromptTrigramIndexSettled(store.db)).toBe(true);
    });
  });

  describe('once complete', () => {
    let id: number;

    beforeEach(async () => {
      id = addPrompt('stable original text');
      await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
    });

    it('indexes an insert, drops a delete and re-indexes an update of the text', () => {
      const added = addPrompt('freshly inserted words');
      expect(matchIds('freshly')).toEqual([added]);
      store.db.run("UPDATE user_prompts SET prompt_text = 'swapped contents' WHERE id = ?", [id]);
      expect(matchIds('stable')).toEqual([]);
      expect(matchIds('swapped')).toEqual([id]);
      store.db.run('DELETE FROM user_prompts WHERE id = ?', [added]);
      expect(matchIds('freshly')).toEqual([]);
      integrityCheck();
    });

    it('does not touch the index for bookkeeping updates or an update that keeps the text', () => {
      const unchangedBy = (sql: string, params: Array<string | number | null>): number => {
        const before = totalChanges();
        store.db.run(sql, params);
        return totalChanges() - before;
      };
      // One change is the UPDATE itself; any trigger firing adds index writes on top.
      expect(unchangedBy('UPDATE user_prompts SET sync_rev = ? WHERE id = ?', ['7', id])).toBe(1);
      expect(unchangedBy('UPDATE user_prompts SET synced_at = ? WHERE id = ?', [123, id])).toBe(1);
      expect(unchangedBy('UPDATE user_prompts SET session_db_id = ? WHERE id = ?', [sessionDbId, id])).toBe(1);
      expect(unchangedBy("UPDATE user_prompts SET prompt_text = 'stable original text' WHERE id = ?", [id])).toBe(1);
      expect(unchangedBy("UPDATE user_prompts SET prompt_text = 'changed' WHERE id = ?", [id])).toBeGreaterThan(1);
    });

    it('follows a cascade delete of the session', () => {
      store.db.run('DELETE FROM sdk_sessions WHERE id = ?', [sessionDbId]);
      expect(matchIds('stable')).toEqual([]);
      integrityCheck();
    });
  });

  it('empties and rebuilds the index when a trigger is gone at the next open (a table rebuild drops them)', async () => {
    addPrompt('before the rebuild');
    await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
    store.db.run('DROP TRIGGER user_prompts_trigram_ad');
    const unseen = addPrompt('written while a trigger was missing');
    store.db.run('DELETE FROM user_prompts WHERE prompt_text = ?', ['before the rebuild']);
    expect(isPromptTrigramIndexMerged(store.db)).toBe(true);
    store.close();

    store = open();
    expect(isPromptTrigramIndexComplete(store.db)).toBe(false);
    expect(isPromptTrigramIndexMerged(store.db)).toBe(false);
    expect(cursor()).toBe(0);
    const names = (store.db.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'user_prompts_trigram_%'")
      .all() as Array<{ name: string }>).map(row => row.name).sort();
    expect(names).toEqual([...TRIGGERS].sort());

    // Deleting a row the empty index does not hold must not corrupt it.
    const doomed = addPrompt('delete me before they are indexed');
    store.db.run('DELETE FROM user_prompts WHERE id = ?', [doomed]);
    await buildPromptTrigramIndexInBoundedSteps(store.db, { rowsPerStep: 1, pauseBetweenStepsMs: 0 });
    expect(isPromptTrigramIndexComplete(store.db)).toBe(true);
    integrityCheck();
    expect(matchIds('trigger')).toEqual([unseen]);
    expect(matchIds('rebuild')).toEqual([]);
  });

  it('does not corrupt the index when an unindexed row is deleted mid-build', async () => {
    const ids = Array.from({ length: 6 }, (_, i) => addPrompt(`mid build ${i}`));
    await buildPromptTrigramIndexInBoundedSteps(store.db, {
      rowsPerStep: 2,
      pauseBetweenStepsMs: 0,
      shouldStop: (() => { let calls = 0; return () => ++calls > 1; })(),
    });
    store.db.run('DELETE FROM user_prompts WHERE id = ?', [ids[5]]);
    await buildPromptTrigramIndexInBoundedSteps(store.db, { rowsPerStep: 2, pauseBetweenStepsMs: 0 });
    integrityCheck();
    expect(matchIds('mid build')).toEqual(likeIds('mid build'));
  });
});
