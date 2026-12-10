// BRW-SODBY9 part 2: one-time cleanup of same-session repeated prompts. The deletes must go
// through the shared delete seam (sync tombstones, durable Chroma cleanup), keep the earliest
// row of each group, never reuse a prompt number, run only behind a recent backup, resume
// after a stop and run once.
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { CloudSync } from '../../src/services/sync/CloudSync.js';
import { drainChromaRowCleanup } from '../../src/services/sync/chroma-row-cleanup.js';
import {
  isPromptRepeatCleanupDone,
  runPromptRepeatCleanup,
  scanPromptRepeats,
  schedulePromptRepeatCleanupThenIndex,
  type PromptRepeatCleanupDeps,
} from '../../src/services/infrastructure/PromptRepeatCleanup.js';
import {
  buildPromptTrigramIndexInBoundedSteps,
  isPromptTrigramIndexComplete,
  isPromptTrigramIndexSettled,
} from '../../src/services/infrastructure/PromptSearchIndex.js';

const HOUR_MS = 3_600_000;

describe('prompt repeat cleanup', () => {
  let dir: string;
  let backupsDir: string;
  let store: SessionStore;
  let sessionDbId: number;
  let sync: CloudSync | null;
  let nextOriginId: number;

  const insertPrompt = (
    text: string,
    promptNumber: number,
    epoch: number,
    options: { session?: number | null; origin?: string } = {},
  ): number => {
    const session = options.session === undefined ? sessionDbId : options.session;
    const remote = options.origin !== undefined;
    const result = store.db.prepare(`
      INSERT INTO user_prompts
        (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch, origin_device_id, origin_local_id)
      VALUES (?, 'content-1', ?, ?, '2026-01-01T00:00:00.000Z', ?, ?, ?)
    `).run(session, promptNumber, text, epoch, remote ? options.origin! : null, remote ? String(nextOriginId++) : null);
    return Number(result.lastInsertRowid);
  };

  const remainingIds = (): number[] => (store.db.query('SELECT id FROM user_prompts ORDER BY id').all() as Array<{ id: number }>).map(row => row.id);
  const pendingChroma = (): number[] => (store.db.query('SELECT sqlite_id FROM chroma_row_cleanup_pending ORDER BY sqlite_id').all() as Array<{ sqlite_id: number }>).map(row => row.sqlite_id);

  const writeBackup = (ageHours: number): string => {
    mkdirSync(backupsDir, { recursive: true });
    const file = join(backupsDir, `claude-mem-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    writeFileSync(file, 'snapshot');
    const when = new Date(Date.now() - ageHours * HOUR_MS);
    utimesSync(file, when, when);
    return file;
  };

  const deps = (overrides: Partial<PromptRepeatCleanupDeps> = {}): PromptRepeatCleanupDeps => ({
    db: store.db,
    getCloudSync: () => sync,
    getChromaSync: () => null,
    backupsDir,
    pauseMs: 0,
    sleep: async () => {},
    ...overrides,
  });

  const makeSync = (): CloudSync => new CloudSync(store.db, {
    CLAUDE_MEM_CLOUD_SYNC_TOKEN: 'test-token',
    CLAUDE_MEM_CLOUD_SYNC_USER_ID: 'test-user',
    CLAUDE_MEM_CLOUD_SYNC_HUB_URL: 'https://hub.test',
    CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID: 'device-cleanup',
    CLAUDE_MEM_CLOUD_SYNC_DEVICE_NAME: 'test',
  }, {
    settingsPath: join(dir, 'settings.json'),
    fetchImpl: mock(async () => new Response('{}', { status: 500 })) as typeof fetch,
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cmem-prompt-repeat-'));
    backupsDir = join(dir, 'backups');
    store = new SessionStore(join(dir, 'db.sqlite'), { syncOpsEnabled: false });
    sessionDbId = store.createSDKSession('content-1', 'project', 'x', undefined, 'claude');
    sync = null;
    nextOriginId = 1;
  });

  afterEach(() => {
    sync?.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('which rows are deleted', () => {
    it('keeps the earliest row of each (session, text) group, ties broken by id, and deletes the rest', async () => {
      const a30 = insertPrompt('same text', 1, 30);
      const a10 = insertPrompt('same text', 2, 10);
      const a10b = insertPrompt('same text', 3, 10);
      const other = insertPrompt('other text', 4, 40);
      writeBackup(0);

      const result = await runPromptRepeatCleanup(deps());

      expect(result).toEqual({ status: 'done', deleted: 2, skippedUnreplicated: 0 });
      expect(remainingIds()).toEqual([a10, other]);
      expect([a30, a10b].every(id => !remainingIds().includes(id))).toBe(true);
    });

    it('never deletes the row holding the highest prompt number, so the next prompt is not renumbered', async () => {
      const first = insertPrompt('loop', 1, 10);
      const second = insertPrompt('loop', 2, 20);
      const latest = insertPrompt('loop', 3, 30);
      writeBackup(0);

      const result = await runPromptRepeatCleanup(deps());

      expect(result.deleted).toBe(1);
      expect(remainingIds()).toEqual([first, latest]);
      expect(remainingIds()).not.toContain(second);
      expect(store.getPromptNumberFromUserPrompts('content-1', sessionDbId)).toBe(3);
      const next = store.saveUserPrompt('content-1', 4, 'next', sessionDbId);
      expect(next).toBeGreaterThan(latest);
    });

    it('leaves other sessions, orphan rows and other devices\' rows alone, and counts the repeats it cannot delete', async () => {
      const otherSession = store.createSDKSession('content-2', 'project', 'x', undefined, 'claude');
      insertPrompt('shared text', 1, 10);
      const sameTextOtherSession = insertPrompt('shared text', 1, 11, { session: otherSession });
      const orphanA = insertPrompt('orphan text', 1, 10, { session: null });
      const orphanB = insertPrompt('orphan text', 2, 11, { session: null });
      const keeper = insertPrompt('remote repeat', 2, 10);
      const remote = insertPrompt('remote repeat', 3, 20, { origin: 'device-other' });
      insertPrompt('tail', 4, 30);
      writeBackup(0);

      const scan = await scanPromptRepeats(store.db);
      expect(scan.doomedIds).toEqual([]);
      expect(scan.skippedRemote).toBe(1);
      expect(scan.remainingRepeatRows).toBe(1);
      expect(scan.remainingRepeatBytes).toBe('remote repeat'.length);

      await runPromptRepeatCleanup(deps());
      expect(remainingIds()).toEqual(expect.arrayContaining([sameTextOtherSession, orphanA, orphanB, keeper, remote]));
      expect(remainingIds()).toHaveLength(7);
    });

    it('does not delete a row whose text changed between the scan and the delete, or that became the highest number', async () => {
      const keeper = insertPrompt('stable', 1, 10);
      const rewritten = insertPrompt('stable', 2, 20);
      const promoted = insertPrompt('stable', 3, 30);
      const newest = insertPrompt('newest', 4, 40);
      const stale = writeBackup(30);
      const requestSnapshot = mock(async () => {
        // Runs between the scan and the delete, like a sync revision or a session delete would.
        store.db.run("UPDATE user_prompts SET prompt_text = 'edited elsewhere' WHERE id = ?", [rewritten]);
        store.db.run('DELETE FROM user_prompts WHERE id = ?', [newest]);
        utimesSync(stale, new Date(), new Date());
      });

      const result = await runPromptRepeatCleanup(deps({ requestSnapshot }));

      expect(result.deleted).toBe(0);
      expect(remainingIds()).toEqual([keeper, rewritten, promoted]);
    });
  });

  describe('delete seam', () => {
    it('queues one tombstone per deleted prompt through CloudSync.queueDelete when sync is configured', async () => {
      sync = makeSync();
      const queueDelete = spyOn(sync, 'queueDelete');
      const keeper = insertPrompt('flood', 1, 10);
      const doomedIds = [insertPrompt('flood', 2, 11), insertPrompt('flood', 3, 12)];
      insertPrompt('flood', 4, 13);
      writeBackup(0);

      const result = await runPromptRepeatCleanup(deps({ batchSize: 2 }));

      expect(result.deleted).toBe(2);
      expect(queueDelete.mock.calls.map(call => [call[0], call[1]])).toEqual(doomedIds.map(id => ['prompt', String(id)]));
      const tombstones = store.db.query("SELECT origin_local_id FROM sync_content_outbox WHERE kind = 'prompt' AND deleted = 1 ORDER BY id").all() as Array<{ origin_local_id: string }>;
      expect(tombstones.map(row => row.origin_local_id)).toEqual(doomedIds.map(String));
      expect(remainingIds()).toContain(keeper);
      expect(remainingIds()).not.toContain(doomedIds[0]);
    });

    it('deletes directly without sync, but skips rows a sync entity head says replicas hold', async () => {
      insertPrompt('repeat', 1, 10);
      const plain = insertPrompt('repeat', 2, 11);
      const replicated = insertPrompt('repeat', 3, 12);
      insertPrompt('repeat', 4, 13);
      store.db.run(`INSERT INTO sync_entity_heads
        (entity_id, kind, origin_device_id, origin_local_id, entity_rev, operation_sha256, deleted, updated_at_epoch)
        VALUES ('entity-1', 'prompt', 'device-old', ?, '1', 'sha', 0, 1)`, [String(replicated)]);
      writeBackup(0);

      const result = await runPromptRepeatCleanup(deps());

      expect(result).toEqual({ status: 'done', deleted: 1, skippedUnreplicated: 1 });
      expect(remainingIds()).not.toContain(plain);
      expect(remainingIds()).toContain(replicated);
      expect(store.db.query('SELECT COUNT(*) AS n FROM sync_content_outbox').get()).toEqual({ n: 0 });
    });

    it('refuses the whole run when sync is configured but has no device id', async () => {
      insertPrompt('repeat', 1, 10);
      insertPrompt('repeat', 2, 11);
      insertPrompt('tail', 3, 12);
      writeBackup(0);
      const noIdentity = { isConfigured: () => true, localDeviceId: () => '', queueDelete: mock(() => '1') } as unknown as CloudSync;

      const result = await runPromptRepeatCleanup(deps({ getCloudSync: () => noIdentity }));

      expect(result.status).toBe('refused-sync-identity');
      expect(remainingIds()).toHaveLength(3);
      expect(isPromptRepeatCleanupDone(store.db)).toBe(false);
    });

    it('waits while too many tombstones are unsent and queues nothing meanwhile', async () => {
      sync = makeSync();
      const queueDelete = spyOn(sync, 'queueDelete');
      const stray = [insertPrompt('stray one', 1, 1), insertPrompt('stray two', 2, 2)];
      for (const id of stray) sync.queueDelete('prompt', String(id));
      queueDelete.mockClear();
      insertPrompt('repeat', 3, 10);
      insertPrompt('repeat', 4, 11);
      insertPrompt('tail', 5, 12);
      writeBackup(0);
      let sleeps = 0;
      const callsWhenSleeping: number[] = [];

      const result = await runPromptRepeatCleanup(deps({
        maxPendingTombstones: 1,
        sleep: async () => {
          sleeps += 1;
          callsWhenSleeping.push(queueDelete.mock.calls.length);
          if (sleeps === 2) store.db.run('DELETE FROM sync_content_outbox');
        },
      }));

      expect(result.deleted).toBe(1);
      expect(sleeps).toBeGreaterThanOrEqual(2);
      expect(callsWhenSleeping.slice(0, 2)).toEqual([0, 0]);
    });
  });

  describe('Chroma cleanup', () => {
    it('records each deleted prompt for Chroma in the delete transaction, and drains the queue', async () => {
      insertPrompt('repeat', 1, 10);
      const doomed = [insertPrompt('repeat', 2, 11), insertPrompt('repeat', 3, 12)];
      insertPrompt('tail', 4, 13);
      writeBackup(0);

      await runPromptRepeatCleanup(deps());
      expect(pendingChroma()).toEqual(doomed);

      const deleteRowDocuments = mock(async () => 1);
      const cleaned = await drainChromaRowCleanup(store.db, { deleteRowDocuments });
      expect(cleaned).toBe(2);
      expect(deleteRowDocuments.mock.calls).toEqual(doomed.map(id => ['user_prompt', id]));
      expect(pendingChroma()).toEqual([]);
    });

    it('keeps an id queued when Chroma fails, and retries it on the next pass', async () => {
      store.db.run("INSERT INTO chroma_row_cleanup_pending (doc_type, sqlite_id) VALUES ('user_prompt', 7), ('user_prompt', 8)");
      const failing = { deleteRowDocuments: mock(async (_type: string, id: number) => { if (id === 7) throw new Error('chroma down'); return 1; }) };

      expect(await drainChromaRowCleanup(store.db, failing)).toBe(1);
      expect(pendingChroma()).toEqual([7]);

      expect(await drainChromaRowCleanup(store.db, { deleteRowDocuments: async () => 1 })).toBe(1);
      expect(pendingChroma()).toEqual([]);
    });
  });

  describe('backup precondition', () => {
    const seedRepeats = (): void => {
      insertPrompt('repeat', 1, 10);
      insertPrompt('repeat', 2, 11);
      insertPrompt('tail', 3, 12);
    };

    it('refuses without any backup: nothing deleted, nothing recorded', async () => {
      seedRepeats();
      const result = await runPromptRepeatCleanup(deps());
      expect(result).toEqual({ status: 'refused-no-backup', deleted: 0, skippedUnreplicated: 0 });
      expect(remainingIds()).toHaveLength(3);
      expect(isPromptRepeatCleanupDone(store.db)).toBe(false);
    });

    it('refuses with a backup older than the limit', async () => {
      seedRepeats();
      writeBackup(30);
      expect((await runPromptRepeatCleanup(deps())).status).toBe('refused-no-backup');
      expect(remainingIds()).toHaveLength(3);
    });

    it('ignores files that are not claude-mem snapshots', async () => {
      seedRepeats();
      mkdirSync(backupsDir, { recursive: true });
      writeFileSync(join(backupsDir, 'notes.txt'), 'x');
      writeFileSync(join(backupsDir, 'claude-mem-1.db.partial'), 'x');
      expect((await runPromptRepeatCleanup(deps())).status).toBe('refused-no-backup');
    });

    it('runs with a fresh backup', async () => {
      seedRepeats();
      writeBackup(1);
      expect((await runPromptRepeatCleanup(deps())).status).toBe('done');
      expect(remainingIds()).toHaveLength(2);
    });

    it('asks for one snapshot when the newest is stale, and runs once it exists', async () => {
      seedRepeats();
      writeBackup(30);
      const requestSnapshot = mock(async () => { writeBackup(0); });
      expect((await runPromptRepeatCleanup(deps({ requestSnapshot }))).status).toBe('done');
      expect(requestSnapshot).toHaveBeenCalledTimes(1);
    });

    it('refuses when the requested snapshot fails', async () => {
      seedRepeats();
      const requestSnapshot = mock(async () => { throw new Error('disk full'); });
      expect((await runPromptRepeatCleanup(deps({ requestSnapshot }))).status).toBe('refused-no-backup');
      expect(remainingIds()).toHaveLength(3);
    });

    it('needs no backup when there is nothing to delete, and records it as done', async () => {
      insertPrompt('one', 1, 10);
      insertPrompt('two', 2, 11);
      expect((await runPromptRepeatCleanup(deps())).status).toBe('nothing');
      expect(isPromptRepeatCleanupDone(store.db)).toBe(true);
    });
  });

  describe('resumable and once', () => {
    it('stops after a batch, resumes from a re-scan, and ends with the same rows as an uninterrupted run', async () => {
      insertPrompt('flood', 1, 10);
      for (let n = 2; n <= 7; n++) insertPrompt('flood', n, 10 + n);
      insertPrompt('tail', 8, 100);
      writeBackup(0);
      let polls = 0;

      const first = await runPromptRepeatCleanup(deps({ batchSize: 2, shouldStop: () => ++polls > 4 }));
      expect(first.status).toBe('stopped');
      expect(first.deleted).toBeGreaterThan(0);
      expect(first.deleted).toBeLessThan(6);
      expect(isPromptRepeatCleanupDone(store.db)).toBe(false);

      const second = await runPromptRepeatCleanup(deps({ batchSize: 2 }));
      expect(second.status).toBe('done');
      expect(first.deleted + second.deleted).toBe(6);
      expect(remainingIds()).toEqual([1, 8]);
    });

    it('does nothing once the database records it done', async () => {
      insertPrompt('flood', 1, 10);
      insertPrompt('flood', 2, 11);
      insertPrompt('tail', 3, 12);
      writeBackup(0);
      expect((await runPromptRepeatCleanup(deps())).status).toBe('done');
      insertPrompt('flood', 4, 13);
      insertPrompt('tail 2', 5, 14);
      const again = await runPromptRepeatCleanup(deps());
      expect(again).toEqual({ status: 'nothing', deleted: 0, skippedUnreplicated: 0 });
      expect(remainingIds()).toHaveLength(4);
    });
  });

  describe('completion lives in the database, not beside it', () => {
    it('a restored database that still holds repeats is cleaned again after a finished run', async () => {
      insertPrompt('flood', 1, 10);
      insertPrompt('flood', 2, 11);
      insertPrompt('tail', 3, 12);
      writeBackup(0);
      expect((await runPromptRepeatCleanup(deps())).status).toBe('done');
      expect(isPromptRepeatCleanupDone(store.db)).toBe(true);

      // A pre-cleanup snapshot restored into the same data dir: same files next to it, repeats inside.
      const restored = new SessionStore(join(dir, 'restored.sqlite'), { syncOpsEnabled: false });
      try {
        const restoredSession = restored.createSDKSession('content-r', 'project', 'x', undefined, 'claude');
        for (let n = 1; n <= 4; n++) restored.saveUserPrompt('content-r', n, n < 4 ? 'flood' : 'tail', restoredSession);
        expect(isPromptRepeatCleanupDone(restored.db)).toBe(false);

        const result = await runPromptRepeatCleanup({ ...deps(), db: restored.db });

        expect(result.status).toBe('done');
        expect(result.deleted).toBe(2);
        expect(isPromptRepeatCleanupDone(restored.db)).toBe(true);
      } finally {
        restored.close();
      }
    });

    it('a stale file marker in the data directory short-circuits nothing', async () => {
      writeFileSync(join(dir, '.prompt-repeat-cleanup.json'), JSON.stringify({ finishedAt: 'long ago' }));
      insertPrompt('flood', 1, 10);
      insertPrompt('flood', 2, 11);
      insertPrompt('tail', 3, 12);
      writeBackup(0);

      expect((await runPromptRepeatCleanup(deps())).status).toBe('done');
      expect(remainingIds()).toHaveLength(2);
    });

    it('the scheduler does not treat a database without the record as settled', () => {
      insertPrompt('flood', 1, 10);
      insertPrompt('flood', 2, 11);
      const handle = schedulePromptRepeatCleanupThenIndex(deps({ startDelayMs: 60_000 }));
      expect(handle).not.toBeNull();
      handle?.cancel();
    });
  });

  describe('whole-text identity', () => {
    const longText = (tail: string): string => 'p'.repeat(5000) + tail;

    it('does not delete distinct long prompts that store as the same clamped text', async () => {
      const a = store.saveUserPrompt('content-1', 1, longText('-first'), sessionDbId);
      const b = store.saveUserPrompt('content-1', 2, longText('-second'), sessionDbId);
      const c = store.saveUserPrompt('content-1', 3, longText('-first'), sessionDbId);
      store.saveUserPrompt('content-1', 4, 'tail', sessionDbId);
      writeBackup(0);

      const result = await runPromptRepeatCleanup(deps());

      expect(result.deleted).toBe(1);
      expect(remainingIds()).toContain(a);
      expect(remainingIds()).toContain(b);
      expect(remainingIds()).not.toContain(c);
    });
  });

  describe('legacy rows without a whole-text hash', () => {
    const clamped = 'q'.repeat(3999) + '…';

    it('never deletes clamped no-hash rows that share their stored text (the probe)', async () => {
      const a = insertPrompt(clamped, 1, 1000);
      const b = insertPrompt(clamped, 2, 2000);
      const c = insertPrompt(clamped, 3, 3000);
      const scan = await scanPromptRepeats(store.db);
      expect(scan.doomed).toEqual([]);
      writeBackup(0);

      const result = await runPromptRepeatCleanup(deps());

      expect(result.deleted).toBe(0);
      expect(remainingIds()).toEqual([a, b, c]);
    });

    it('still deletes unclamped no-hash repeats and same-hash repeats', async () => {
      const a = insertPrompt('same ask', 1, 1000);
      const b = insertPrompt('same ask', 2, 2000);
      const h1 = insertPrompt(clamped, 3, 3000);
      const h2 = insertPrompt(clamped, 4, 4000);
      store.db.query('UPDATE user_prompts SET native_prompt_hash = ? WHERE id IN (?, ?)').run('h'.repeat(64), h1, h2);
      insertPrompt('tail', 5, 5000);
      writeBackup(0);

      const scan = await scanPromptRepeats(store.db);
      expect(scan.doomed.map(d => d.id).sort()).toEqual([b, h2].sort());
      const result = await runPromptRepeatCleanup(deps());

      expect(result.deleted).toBe(2);
      expect(remainingIds()).toContain(a);
      expect(remainingIds()).toContain(h1);
      expect(remainingIds()).not.toContain(b);
      expect(remainingIds()).not.toContain(h2);
    });
  });

  describe('one identity rule, in SQL (round 6)', () => {
    const emoji = '😀'.repeat(2500);
    const sha = (char: string): string => char.repeat(64);

    const setHash = (id: number, hash: string): void => {
      store.db.query('UPDATE user_prompts SET native_prompt_hash = ? WHERE id = ?').run(hash, id);
    };
    const textOf = (id: number): string => (store.db.query('SELECT prompt_text FROM user_prompts WHERE id = ?').get(id) as { prompt_text: string }).prompt_text;

    it('does not delete an imported full-text no-hash copy of a hashed prompt (the X1 probe)', async () => {
      const hashed = store.saveUserPrompt('content-1', 1, emoji, sessionDbId);
      const imported = insertPrompt(emoji, 2, 2000); // full text, unclamped, no hash
      insertPrompt('tail', 3, 3000);
      expect(textOf(hashed)).not.toBe(textOf(imported));
      writeBackup(0);

      const scan = await scanPromptRepeats(store.db);
      expect(scan.doomed).toEqual([]);
      const result = await runPromptRepeatCleanup(deps());

      expect(result.deleted).toBe(0);
      expect(remainingIds()).toContain(hashed);
      expect(remainingIds()).toContain(imported);
    });

    it('does not delete a row whose clamp test SQL fails on an embedded NUL (the X2 probe)', async () => {
      const nul = 'a'.repeat(2000) + '…' + '\0' + 'x';
      const first = insertPrompt(nul, 1, 1000);
      const second = insertPrompt(nul, 2, 2000);
      insertPrompt('tail', 3, 3000);
      writeBackup(0);

      const result = await runPromptRepeatCleanup(deps());

      expect(result.deleted).toBe(0);
      expect(remainingIds()).toContain(first);
      expect(remainingIds()).toContain(second);
    });

    it('the delete recheck keeps a row whose key matches its keeper but whose stored text differs', async () => {
      // Same hash means "same prompt", yet the stored text differs: the safety net keeps both.
      const keeper = insertPrompt('stored one way', 1, 1000);
      const other = insertPrompt('stored another', 2, 2000);
      setHash(keeper, sha('d'));
      setHash(other, sha('d'));
      insertPrompt('tail', 3, 3000);
      writeBackup(0);

      const scan = await scanPromptRepeats(store.db);
      expect(scan.doomed.map(d => d.id)).toEqual([other]); // the scan is the grouping: it does doom it
      const entered = spyOn(store.db, 'transaction');
      const result = await runPromptRepeatCleanup(deps());

      expect(entered).toHaveBeenCalled(); // the delete path ran; the recheck is what kept the row
      expect(result.deleted).toBe(0);
      expect(remainingIds()).toContain(other);
    });

    it('never deletes a row whose stored text differs from its keeper, and still deletes true repeats', async () => {
      const rows: Array<{ id: number; trueRepeatOfPrevious: boolean }> = [];
      const add = (text: string, hash: string | null, trueRepeat: boolean): void => {
        const id = insertPrompt(text, rows.length + 1, 1000 + rows.length);
        if (hash) setHash(id, hash);
        rows.push({ id, trueRepeatOfPrevious: trueRepeat });
      };
      const clamped = 'q'.repeat(3999) + '…';
      add('plain', null, false);
      add('plain', null, true);
      add(clamped, null, false);
      add(clamped, null, false);
      add('😀'.repeat(2499) + '…', null, false);
      add('😀'.repeat(2499) + '…', null, false);
      add('a'.repeat(2000) + '…' + '\0' + 'x', null, false);
      add('a'.repeat(2000) + '…' + '\0' + 'x', null, false);
      add(clamped, sha('1'), false);
      add(clamped, sha('1'), true);
      add(emoji, sha('2'), false);
      add(emoji, null, false); // imported full-text copy of a hashed prompt
      add('same text', sha('3'), false);
      add('same text', null, false);
      add('hashed twin', sha('4'), false);
      add('hashed twin', sha('4'), true);
      insertPrompt('tail', rows.length + 1, 9999);
      const before = new Map(rows.map(({ id }) => [id, textOf(id)]));
      writeBackup(0);

      const result = await runPromptRepeatCleanup(deps());

      const remaining = new Set(remainingIds());
      const deleted = rows.filter(row => !remaining.has(row.id));
      expect(result.deleted).toBe(deleted.length);
      expect(deleted.map(row => row.id).sort()).toEqual(rows.filter(row => row.trueRepeatOfPrevious).map(row => row.id).sort());
      const survivingTexts = new Set([...remaining].map(id => textOf(id)));
      for (const row of deleted) expect(survivingTexts.has(before.get(row.id)!)).toBe(true);
    });
  });

  describe('scheduler', () => {
    it('cleans up, then builds the index, then drains Chroma, and settles', async () => {
      insertPrompt('flood', 1, 10);
      const doomed = [insertPrompt('flood', 2, 11), insertPrompt('flood', 3, 12)];
      insertPrompt('tail', 4, 13);
      writeBackup(0);
      const deleteRowDocuments = mock(async () => 1);

      const handle = schedulePromptRepeatCleanupThenIndex(deps({
        startDelayMs: 1,
        recheckMs: 5,
        getChromaSync: () => ({ deleteRowDocuments }),
      }));
      expect(handle).not.toBeNull();
      const deadline = Date.now() + 5000;
      while ((!isPromptTrigramIndexComplete(store.db) || pendingChroma().length > 0) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      handle?.cancel();

      expect(isPromptRepeatCleanupDone(store.db)).toBe(true);
      expect(remainingIds()).toHaveLength(2);
      expect(isPromptTrigramIndexComplete(store.db)).toBe(true);
      expect(deleteRowDocuments.mock.calls.map(call => call[1])).toEqual(doomed);
      expect(schedulePromptRepeatCleanupThenIndex(deps({ getChromaSync: () => ({ deleteRowDocuments }) }))).toBeNull();
    });

    it('resumes the final merge of a complete but unmerged index without the repeat gate, then settles', async () => {
      insertPrompt('one', 1, 10);
      insertPrompt('two', 2, 11);
      writeBackup(0);
      await runPromptRepeatCleanup(deps());
      expect(isPromptRepeatCleanupDone(store.db)).toBe(true);
      // The worker stopped after the cursor reached the sentinel and before the merge.
      await buildPromptTrigramIndexInBoundedSteps(store.db, {
        pauseBetweenStepsMs: 0, shouldStop: () => isPromptTrigramIndexComplete(store.db),
      });
      expect(isPromptTrigramIndexComplete(store.db)).toBe(true);
      expect(isPromptTrigramIndexSettled(store.db)).toBe(false);

      const handle = schedulePromptRepeatCleanupThenIndex(deps({ startDelayMs: 1, recheckMs: 60_000 }));
      expect(handle).not.toBeNull(); // not settled: the scheduler arms for the merge
      const deadline = Date.now() + 5000;
      while (!isPromptTrigramIndexSettled(store.db) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      handle?.cancel();

      expect(isPromptTrigramIndexSettled(store.db)).toBe(true);
      expect(schedulePromptRepeatCleanupThenIndex(deps())).toBeNull();
    });

    it('does not build the index while many repeats remain on this device (other devices must delete theirs)', async () => {
      insertPrompt('flood', 1, 10);
      // Remote repeats are not deleted here; a large enough pile keeps the gate closed.
      const bigText = 'x'.repeat(1024 * 1024);
      for (let n = 2; n <= 60; n++) insertPrompt(bigText, n, 10 + n, { origin: 'device-other' });
      insertPrompt(bigText, 61, 100);
      // Rows of one long prompt are repeats only when they kept its whole-text hash.
      store.db.query('UPDATE user_prompts SET native_prompt_hash = ? WHERE prompt_text = ?').run('b'.repeat(64), bigText);
      writeBackup(0);

      const handle = schedulePromptRepeatCleanupThenIndex(deps({ startDelayMs: 1, recheckMs: 60_000 }));
      await new Promise(resolve => setTimeout(resolve, 1500));
      handle?.cancel();

      expect(isPromptRepeatCleanupDone(store.db)).toBe(true);
      expect(isPromptTrigramIndexComplete(store.db)).toBe(false);
    });

    it('does nothing after cancel', async () => {
      insertPrompt('flood', 1, 10);
      insertPrompt('flood', 2, 11);
      insertPrompt('tail', 3, 12);
      writeBackup(0);
      const handle = schedulePromptRepeatCleanupThenIndex(deps({ startDelayMs: 20 }));
      handle?.cancel();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(remainingIds()).toHaveLength(3);
    });
  });
});
