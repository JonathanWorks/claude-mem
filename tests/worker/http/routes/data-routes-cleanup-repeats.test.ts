import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import type { Request, Response } from 'express';
import { SessionStore } from '../../../../src/services/sqlite/SessionStore.js';
import { logger } from '../../../../src/utils/logger.js';
import { CloudSync } from '../../../../src/services/sync/CloudSync.js';
import { DataRoutes } from '../../../../src/services/worker/http/routes/DataRoutes.js';
import { runSqliteFileJob, type SqliteFileJob } from '../../../../src/services/backup/sqlite-file-job.js';

const CONFIRM = { confirm: 'delete-repeats' };

type Handler = (req: Request, res: Response) => void;
interface Reply { status: number; body: any }

describe('POST /api/prompts/cleanup-repeats', () => {
  let db: Database;
  let tempDir: string;
  let snapshotDir: string;
  let liveDbPath: string;
  let snapshotJob: (job: SqliteFileJob) => Promise<unknown>;
  let snapshotJobCalls: SqliteFileJob[];
  let freeBytes: number | null;
  let clock: number;
  let store: SessionStore;
  let sync: CloudSync | { isConfigured(): boolean; status(): { deviceId: string | null } } | null;
  let handler: Handler;
  let broadcasts: Array<Record<string, unknown>>;
  let onBroadcast: () => void;
  let chromaCalls: number[];
  let batchSize: number;

  const HOUR = 3_600_000;

  function addSession(n: number): void {
    db.prepare(`INSERT INTO sdk_sessions (id, content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
      VALUES (?, ?, ?, 'p', 'x', 1000, 'active')`).run(n, `c${n}`, `m${n}`);
  }

  function addPrompt(session: number, number: number, text: string, extra: { epoch?: number; origin?: string } = {}): number {
    const result = db.prepare(`INSERT INTO user_prompts
      (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch, origin_device_id)
      VALUES (?, ?, ?, ?, 'x', ?, ?)`).run(session, `c${session}`, number, text, extra.epoch ?? 1000 + number, extra.origin ?? null);
    return Number(result.lastInsertRowid);
  }

  function remainingIds(): number[] {
    return (db.prepare('SELECT id FROM user_prompts ORDER BY id').all() as Array<{ id: number }>).map(row => row.id);
  }

  function call(query: Record<string, unknown> = CONFIRM, headers: Record<string, string> = {}): Promise<Reply> {
    return new Promise(resolve => {
      let status = 200;
      const response = {
        status(code: number) { status = code; return this; },
        json(body: unknown) { resolve({ status, body }); return this; },
      } as unknown as Response;
      handler({ query, headers, path: '/api/prompts/cleanup-repeats' } as unknown as Request, response);
    });
  }

  function build(): void {
    const routes = new DataRoutes(
      {} as any,
      {
        getSessionStore: () => store,
        getCloudSync: () => sync,
        getChromaSync: () => ({
          deleteRowDocuments: (_type: string, id: number) => { chromaCalls.push(id); return Promise.resolve(1); },
        }),
      } as any,
      {} as any,
      { broadcast: (event: Record<string, unknown>) => { broadcasts.push(event); onBroadcast(); } } as any,
      {} as any,
      Date.now(),
      {
        liveDbPath,
        cleanupSnapshotDir: snapshotDir,
        cleanupSnapshotJob: job => { snapshotJobCalls.push(job); return snapshotJob(job); },
        cleanupFreeBytes: () => freeBytes,
        now: () => clock++,
        repeatCleanupBatchSize: batchSize,
      },
    );
    const handlers: Handler[] = [];
    routes.setupRoutes({
      get: mock(() => {}),
      delete: mock(() => {}),
      post: mock((path: string, ...fns: Handler[]) => {
        if (path === '/api/prompts/cleanup-repeats') handlers.push(fns[fns.length - 1]);
      }),
    } as any);
    handler = handlers[0];
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cmem-cleanup-repeats-'));
    snapshotDir = join(tempDir, 'backups', 'cleanup-repeats');
    liveDbPath = join(tempDir, 'live.db');
    writeFileSync(liveDbPath, Buffer.alloc(1000));
    snapshotJobCalls = [];
    snapshotJob = async job => { writeFileSync(job.target, 'fake snapshot'); };
    freeBytes = 1_000_000;
    clock = Date.UTC(2026, 11, 10, 12, 0, 0);
    db = new Database(':memory:');
    store = new SessionStore(db);
    sync = null;
    broadcasts = [];
    chromaCalls = [];
    onBroadcast = () => {};
    batchSize = 50;
    build();
  });

  afterEach(() => {
    if (sync && 'stop' in sync) sync.stop();
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('rows that must not be deleted', () => {
    const clamped = `${'x'.repeat(3989)}…`;
    const cases: Array<[string, (session: number) => void]> = [
      ['same text in a different session', () => {
        addSession(2);
        addPrompt(1, 1, 'shared'); addPrompt(2, 1, 'shared');
        addPrompt(1, 2, 'tail-1'); addPrompt(2, 2, 'tail-2');
      }],
      ['a one-byte difference', () => {
        addPrompt(1, 1, 'same text'); addPrompt(1, 2, 'same text.'); addPrompt(1, 3, 'tail');
      }],
      ['the media placeholder', () => {
        addPrompt(1, 1, '[media prompt]'); addPrompt(1, 2, '[media prompt]'); addPrompt(1, 3, 'tail');
      }],
      ['empty or blank text', () => {
        addPrompt(1, 1, '  '); addPrompt(1, 2, '  '); addPrompt(1, 3, ''); addPrompt(1, 4, ''); addPrompt(1, 5, 'tail');
      }],
      ['text cut at the storage clamp', () => {
        addPrompt(1, 1, clamped); addPrompt(1, 2, clamped); addPrompt(1, 3, 'tail');
      }],
      ['rows replicated from another device', () => {
        addPrompt(1, 1, 'dup', { origin: 'dev-b' }); addPrompt(1, 2, 'dup', { origin: 'dev-b' });
        addPrompt(1, 3, 'dup'); addPrompt(1, 4, 'tail');
      }],
      ['the first row when the repeat is the session newest prompt', () => {
        addPrompt(1, 1, 'dup'); addPrompt(1, 2, 'dup');
      }],
    ];
    for (const [name, seed] of cases) {
      it(`keeps everything for ${name}`, async () => {
        addSession(1);
        seed(1);
        const before = remainingIds();
        const reply = await call();
        expect(reply.status).toBe(200);
        expect(reply.body).toMatchObject({ candidates: 0, deleted: 0 });
        expect(remainingIds()).toEqual(before);
      });
    }

    it('deletes a 3989-character text that does not end in the ellipsis (just under the clamp)', async () => {
      addSession(1);
      const text = 'y'.repeat(3989);
      addPrompt(1, 1, text); const dup = addPrompt(1, 2, text); addPrompt(1, 3, 'tail');
      const reply = await call();
      expect(reply.body.deleted).toBe(1);
      expect(remainingIds()).not.toContain(dup);
    });
  });

  it('keeps the earliest row by created_at_epoch then id, and the newest prompt; deletes the rest', async () => {
    addSession(1);
    const a = addPrompt(1, 1, 'repeat me', { epoch: 300 });
    const b = addPrompt(1, 2, 'repeat me', { epoch: 100 });
    const c = addPrompt(1, 3, 'repeat me', { epoch: 200 });
    const d = addPrompt(1, 4, 'repeat me', { epoch: 100 });
    const tail = addPrompt(1, 5, 'tail');
    const reply = await call();
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ dryRun: false, groups: 1, candidates: 3, deleted: 3, skippedRecheck: 0, failed: 0 });
    expect(reply.body.snapshot.path).toContain(snapshotDir);
    expect(remainingIds()).toEqual([b, tail]);
    expect([a, c, d].every(id => !remainingIds().includes(id))).toBe(true);
    expect(broadcasts.map(event => event.id).sort()).toEqual([a, c, d].sort());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(chromaCalls.sort()).toEqual([a, c, d].sort());
  });

  it('writes a sync tombstone per deleted prompt when cloud sync is configured', async () => {
    sync = new CloudSync(db, {
      CLAUDE_MEM_CLOUD_SYNC_TOKEN: 'test-token',
      CLAUDE_MEM_CLOUD_SYNC_USER_ID: 'test-user',
      CLAUDE_MEM_CLOUD_SYNC_HUB_URL: 'https://hub.test',
      CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID: 'device-cleanup',
      CLAUDE_MEM_CLOUD_SYNC_DEVICE_NAME: 'test',
    }, {
      settingsPath: join(tempDir, 'settings.json'),
      fetchImpl: mock(async () => new Response('{}', { status: 500 })) as typeof fetch,
    });
    build();
    addSession(1);
    addPrompt(1, 1, 'dup'); addPrompt(1, 2, 'dup'); addPrompt(1, 3, 'dup'); addPrompt(1, 4, 'tail');
    const reply = await call();
    expect(reply.body.deleted).toBe(2);
    const outbox = db.prepare("SELECT deleted FROM sync_content_outbox WHERE kind = 'prompt'").all() as Array<{ deleted: number }>;
    expect(outbox).toHaveLength(2);
    expect(outbox.every(row => row.deleted === 1)).toBe(true);
    expect(remainingIds()).toEqual([1, 4]);
  });

  it('refuses with 503 and deletes nothing when sync is configured without a device id', async () => {
    sync = { isConfigured: () => true, status: () => ({ deviceId: null }) };
    build();
    addSession(1);
    addPrompt(1, 1, 'dup'); addPrompt(1, 2, 'dup'); addPrompt(1, 3, 'tail');
    const reply = await call();
    expect(reply.status).toBe(503);
    expect(remainingIds()).toEqual([1, 2, 3]);
  });

  describe('cleanup snapshot', () => {
    function seedRepeat(): void {
      addSession(1);
      addPrompt(1, 1, 'dup'); addPrompt(1, 2, 'dup'); addPrompt(1, 3, 'tail');
    }

    const settled = (): Promise<void> => new Promise(resolve => setImmediate(resolve)); // the flag clears right after the reply

    function snapshotNames(): string[] {
      return existsSync(snapshotDir) ? readdirSync(snapshotDir).sort() : [];
    }

    it('takes its own snapshot of the live database through the job before the first delete', async () => {
      seedRepeat();
      let rowsAtSnapshot = -1;
      snapshotJob = async job => {
        rowsAtSnapshot = remainingIds().length;
        writeFileSync(job.target, 'fake snapshot');
      };
      const reply = await call();
      expect(reply.status).toBe(200);
      expect(snapshotJobCalls).toHaveLength(1);
      expect(snapshotJobCalls[0]).toMatchObject({ kind: 'snapshot', source: liveDbPath });
      expect(snapshotJobCalls[0].kind === 'snapshot' && snapshotJobCalls[0].target.startsWith(snapshotDir)).toBe(true);
      expect(rowsAtSnapshot).toBe(3);
      expect(remainingIds()).toEqual([1, 3]);
      expect(reply.body.snapshot).toMatchObject({ bytes: 'fake snapshot'.length });
      expect(reply.body.snapshot.path).toBe(join(snapshotDir, snapshotNames()[0]));
      expect(typeof reply.body.snapshot.durationMs).toBe('number');
      expect(reply.body).not.toHaveProperty('backupUsed');
    });

    it('snapshots a WAL-mode live database with its unfolded WAL rows, verified, before any delete', async () => {
      const walPath = join(tempDir, 'wal-live.db');
      const live = new Database(walPath);
      live.run('PRAGMA journal_mode = WAL');
      live.run('PRAGMA wal_autocheckpoint = 0');
      const walStore = new SessionStore(live);
      store = walStore;
      db = live;
      liveDbPath = walPath;
      snapshotJob = runSqliteFileJob;
      build();
      addSession(1);
      for (let n = 1; n <= 40; n++) addPrompt(1, n, n <= 20 ? 'dup' : `unique ${n}`);
      expect(existsSync(`${walPath}-wal`)).toBe(true);
      const reply = await call();
      expect(reply.status).toBe(200);
      expect(reply.body.deleted).toBe(19);
      expect(snapshotJobCalls).toHaveLength(1);
      const snapshot = new Database(reply.body.snapshot.path, { readonly: true });
      try {
        // Taken before the deletes: it still holds all 40 rows, including those only in the WAL.
        expect((snapshot.query('SELECT COUNT(*) AS n FROM user_prompts').get() as { n: number }).n).toBe(40);
        expect((snapshot.query('PRAGMA quick_check').get() as { quick_check: string }).quick_check).toBe('ok');
        expect((snapshot.query('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('delete');
      } finally {
        snapshot.close();
      }
      expect(existsSync(`${reply.body.snapshot.path}-wal`)).toBe(false);
      expect(remainingIds()).toHaveLength(21);
    });

    it('answers 500 naming the error and deletes nothing when the snapshot job fails', async () => {
      seedRepeat();
      snapshotJob = async job => {
        writeFileSync(job.target, 'half written');
        throw new Error('database failed quick_check: injected');
      };
      const reply = await call();
      expect(reply.status).toBe(500);
      expect(reply.body.error).toContain('injected');
      expect(snapshotJobCalls).toHaveLength(1);
      expect(remainingIds()).toEqual([1, 2, 3]);
      expect(broadcasts).toEqual([]);
      expect(snapshotNames()).toEqual([]);
    });

    it('answers 507 naming both numbers and deletes nothing when live size + 10% does not fit', async () => {
      seedRepeat();
      freeBytes = 1099;
      const reply = await call();
      expect(reply.status).toBe(507);
      expect(reply.body).toMatchObject({ freeBytes: 1099, requiredBytes: 1100 });
      expect(reply.body.error).toContain('1099');
      expect(reply.body.error).toContain('1100');
      expect(snapshotJobCalls).toHaveLength(0);
      expect(remainingIds()).toEqual([1, 2, 3]);
    });

    it('proceeds when free space is exactly live size + 10%', async () => {
      seedRepeat();
      freeBytes = 1100;
      expect((await call()).status).toBe(200);
    });

    it('proceeds when the free-space reading is not credible', async () => {
      seedRepeat();
      freeBytes = null;
      expect((await call()).status).toBe(200);
    });

    it('leaves only its own snapshot in its own directory, pruning after the new one verified', async () => {
      mkdirSync(snapshotDir, { recursive: true });
      for (const old of ['2026-01-01T00-00-00-000Z.db', '2026-01-02T00-00-00-000Z.db']) {
        writeFileSync(join(snapshotDir, old), 'old');
      }
      writeFileSync(join(snapshotDir, '2026-01-02T00-00-00-000Z.db-wal'), 'sidecar');
      writeFileSync(join(snapshotDir, '2026-01-03T00-00-00-000Z.db.partial'), 'stale partial');
      writeFileSync(join(snapshotDir, 'notes.txt'), 'not a snapshot');
      const sibling = join(tempDir, 'backups', 'claude-mem-2026-01-01T00-00-00-000Z.db');
      writeFileSync(sibling, 'a BackupManager snapshot');
      seedRepeat();
      const reply = await call();
      expect(reply.status).toBe(200);
      expect(snapshotJobCalls).toHaveLength(1); // the snapshot path was entered
      const names = snapshotNames();
      expect(names).toHaveLength(2); // its own snapshot + notes.txt, which is not a snapshot
      expect(names).toContain('notes.txt');
      expect(names).toContain(basename(reply.body.snapshot.path));
      expect(existsSync(sibling)).toBe(true);
    });

    it('leaves only its own snapshot when future-named and future-mtime files were present', async () => {
      mkdirSync(snapshotDir, { recursive: true });
      const future = new Date(Date.UTC(2099, 0, 1));
      for (const name of ['2099-01-01T00-00-00-000Z.db', '2099-01-02T00-00-00-000Z.db', '2026-01-01T00-00-00-000Z.db']) {
        writeFileSync(join(snapshotDir, name), 'future');
        utimesSync(join(snapshotDir, name), future, future);
      }
      seedRepeat();
      const reply = await call();
      expect(reply.status).toBe(200);
      expect(snapshotJobCalls).toHaveLength(1);
      expect(reply.body.snapshot.bytes).toBe('fake snapshot'.length);
      expect(snapshotNames()).toEqual([basename(reply.body.snapshot.path)]);
    });

    it('answers 200 with its snapshot and logs a warning when pruning throws, still pruning the rest', async () => {
      mkdirSync(snapshotDir, { recursive: true });
      const undeletable = join(snapshotDir, '2026-01-01T00-00-00-000Z.db'); // a directory: unlink throws
      mkdirSync(join(undeletable, 'inner'), { recursive: true });
      writeFileSync(join(snapshotDir, '2026-01-02T00-00-00-000Z.db'), 'x');
      const warn = spyOn(logger, 'warn');
      seedRepeat();
      const reply = await call();
      expect(reply.status).toBe(200);
      expect(existsSync(reply.body.snapshot.path)).toBe(true);
      expect(warn.mock.calls.some(c => String(c[1]).includes('retention failed'))).toBe(true);
      expect(existsSync(join(snapshotDir, '2026-01-02T00-00-00-000Z.db'))).toBe(false);
      warn.mockRestore();
    });

    it('prunes nothing when the new snapshot fails', async () => {
      mkdirSync(snapshotDir, { recursive: true });
      for (const old of ['2026-01-01T00-00-00-000Z.db', '2026-01-02T00-00-00-000Z.db']) {
        writeFileSync(join(snapshotDir, old), 'old');
      }
      seedRepeat();
      snapshotJob = async () => { throw new Error('boom'); };
      expect((await call()).status).toBe(500);
      expect(snapshotNames()).toEqual(['2026-01-01T00-00-00-000Z.db', '2026-01-02T00-00-00-000Z.db']);
    });

    it('takes no snapshot for a dry run, with no parameters, or when nothing is a candidate', async () => {
      seedRepeat();
      expect((await call({ dryRun: '1' })).body.snapshot).toBeNull();
      await settled();
      expect((await call({})).body.snapshot).toBeNull();
      await settled();
      db.run('DELETE FROM user_prompts WHERE id = 2');
      const none = await call();
      expect(none.body).toMatchObject({ candidates: 0, snapshot: null });
      expect(snapshotJobCalls).toHaveLength(0);
      expect(snapshotNames()).toEqual([]);
      expect(existsSync(snapshotDir)).toBe(false);
    });

    it('clears the running flag after a refused snapshot so the next call is not a 409', async () => {
      seedRepeat();
      freeBytes = 1;
      expect((await call()).status).toBe(507);
      await settled();
      freeBytes = 1_000_000;
      expect((await call()).status).toBe(200);
    });
  });

  it('skips a candidate whose keeper changed between the scan and the delete', async () => {
    batchSize = 1;
    build();
    addSession(1);
    addPrompt(1, 1, 'dup'); addPrompt(1, 2, 'dup'); addPrompt(1, 3, 'dup'); addPrompt(1, 4, 'tail');
    onBroadcast = () => { db.run("UPDATE user_prompts SET prompt_text = 'edited' WHERE id = 1"); };
    const reply = await call();
    expect(reply.body).toMatchObject({ candidates: 2, deleted: 1, skippedRecheck: 1 });
    expect(remainingIds()).toEqual([1, 3, 4]);
  });

  it('answers 409 to a second call while a run is in progress, then accepts one again', async () => {
    addSession(1);
    addPrompt(1, 1, 'dup'); addPrompt(1, 2, 'dup'); addPrompt(1, 3, 'tail');
    const first = call();
    const second = await call();
    expect(second.status).toBe(409);
    expect((await first).status).toBe(200);
    await new Promise(resolve => setImmediate(resolve)); // the flag clears right after the reply
    expect((await call()).status).toBe(200);
  });

  it('answers 403 to a request from a foreign localhost origin', async () => {
    addSession(1);
    addPrompt(1, 1, 'dup'); addPrompt(1, 2, 'dup'); addPrompt(1, 3, 'tail');
    const reply = await call({}, { origin: 'http://evil.example', host: '127.0.0.1:3008' });
    expect(reply.status).toBe(403);
    expect(remainingIds()).toEqual([1, 2, 3]);
  });

  describe('query parsing: no parameters is a dry run, a real run needs confirm=delete-repeats', () => {
    function seedRepeat(): void {
      addSession(1);
      addPrompt(1, 1, 'dup'); addPrompt(1, 2, 'dup'); addPrompt(1, 3, 'tail');
    }

    it('treats no parameters as a dry run: the scan runs, nothing is deleted', async () => {
      seedRepeat();
      const reply = await call({});
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ dryRun: true, groups: 1, candidates: 1, deleted: 0, sampleIds: [2] });
      expect(remainingIds()).toEqual([1, 2, 3]);
      expect(broadcasts).toEqual([]);
    });

    it('runs for real with exactly confirm=delete-repeats', async () => {
      seedRepeat();
      const reply = await call({ confirm: 'delete-repeats' });
      expect(reply.body).toMatchObject({ dryRun: false, deleted: 1 });
      expect(remainingIds()).toEqual([1, 3]);
    });

    const rejected: Array<[string, Record<string, unknown>, string]> = [
      ['dryrun (wrong case)', { dryrun: '1' }, 'dryrun'],
      ['dry_run', { dry_run: '1' }, 'dry_run'],
      ['a bracketed key as a parsed object', { dryRun: { a: '1' } }, 'dryRun'],
      ['a bracketed key kept literally', { 'dryRun[a]': '1' }, 'dryRun[a]'],
      ['an unknown key beside a valid confirm', { confirm: 'delete-repeats', force: '1' }, 'force'],
      ['confirm=yes', { confirm: 'yes' }, 'yes'],
      ['confirm with different case', { confirm: 'DELETE-REPEATS' }, 'DELETE-REPEATS'],
      ['empty confirm', { confirm: '' }, 'confirm'],
      ['confirm given twice', { confirm: ['delete-repeats', 'delete-repeats'] }, 'confirm'],
      ['confirm bracketed as an array', { confirm: ['delete-repeats'] }, 'confirm'],
      ['confirm bracketed as an object', { confirm: { a: 'delete-repeats' } }, 'confirm'],
      ['dryRun=0', { dryRun: '0' }, 'dryRun'],
      ['dryRun empty', { dryRun: '' }, 'dryRun'],
      ['dryRun given twice', { dryRun: ['1', '1'] }, 'dryRun'],
    ];
    for (const [label, query, named] of rejected) {
      it(`answers 400 naming the offender and deletes nothing for ${label}`, async () => {
        seedRepeat();
        const reply = await call(query);
        expect(reply.status).toBe(400);
        expect(reply.body.error).toContain(named);
        expect(remainingIds()).toEqual([1, 2, 3]);
        expect(broadcasts).toEqual([]);
      });
    }

    for (const value of ['1', 'true', 'TRUE']) {
      it(`treats dryRun=${value} as an explicit dry run, even beside a valid confirm`, async () => {
        seedRepeat();
        const reply = await call({ dryRun: value, confirm: 'delete-repeats' });
        expect(reply.status).toBe(200);
        expect(reply.body).toMatchObject({ dryRun: true, candidates: 1, deleted: 0 });
        expect(remainingIds()).toEqual([1, 2, 3]);
      });
    }

    it('does not set the running flag for a rejected query', async () => {
      seedRepeat();
      expect((await call({ dryrun: '1' })).status).toBe(400);
      expect((await call()).status).toBe(200);
    });

    it('rejects a bad query before any snapshot or database work', async () => {
      seedRepeat();
      expect((await call({ dryrun: '1' })).status).toBe(400);
      expect(snapshotJobCalls).toHaveLength(0);
    });
  });

  describe('a batch that rolls back', () => {
    it('counts its rows once, as failed, and never also as skipped', async () => {
      addSession(1);
      addPrompt(1, 1, 'one'); addPrompt(1, 2, 'one');
      const k2 = addPrompt(1, 3, 'two'); addPrompt(1, 4, 'two');
      addPrompt(1, 5, 'three'); const d3 = addPrompt(1, 6, 'three');
      addPrompt(1, 7, 'tail');
      // Deleting row 2 edits keeper k2, so row 4 fails its recheck; deleting d3 then throws.
      db.run(`CREATE TRIGGER tamper BEFORE DELETE ON user_prompts WHEN old.id = 2
        BEGIN UPDATE user_prompts SET prompt_text = 'edited' WHERE id = ${k2}; END`);
      db.run(`CREATE TRIGGER boom BEFORE DELETE ON user_prompts WHEN old.id = ${d3}
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      const warn = mock(() => {});
      const original = logger.warn;
      logger.warn = warn as unknown as typeof logger.warn;
      let reply: Reply;
      try {
        reply = await call();
      } finally {
        logger.warn = original;
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect((warn.mock.calls[0] as unknown[])[2]).toMatchObject({ discardedSkips: 1 });
      expect(reply.body).toMatchObject({ candidates: 3, deleted: 0, skippedRecheck: 0, failed: 3 });
      const { deleted, skippedRecheck, failed, candidates } = reply.body;
      expect(deleted + skippedRecheck + failed).toBeLessThanOrEqual(candidates);
      expect(remainingIds()).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect((db.prepare('SELECT prompt_text FROM user_prompts WHERE id = ?').get(k2) as { prompt_text: string }).prompt_text).toBe('two');
    });

    it('keeps skips from a batch that committed', async () => {
      batchSize = 1;
      build();
      addSession(1);
      addPrompt(1, 1, 'dup'); addPrompt(1, 2, 'dup'); addPrompt(1, 3, 'dup'); addPrompt(1, 4, 'tail');
      onBroadcast = () => { db.run("UPDATE user_prompts SET prompt_text = 'edited' WHERE id = 1"); };
      const reply = await call();
      expect(reply.body).toMatchObject({ candidates: 2, deleted: 1, skippedRecheck: 1, failed: 0 });
    });
  });
});
