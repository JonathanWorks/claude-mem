/**
 * DataRoutes Chroma cleanup back-pressure and the orphan-sweep route (BRW-5OT5TG).
 */
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { Request, Response } from 'express';
import { SessionStore } from '../../../../src/services/sqlite/SessionStore.js';
import { DataRoutes } from '../../../../src/services/worker/http/routes/DataRoutes.js';
import { logger } from '../../../../src/utils/logger.js';

type Handler = (req: Request, res: Response) => unknown;

describe('DataRoutes chroma cleanup queue and sweep route', () => {
  let db: Database;
  let chromaSync: any;
  let routes: DataRoutes;
  let posts: Map<string, Handler[]>;

  const respond = () => {
    const out = { status: 200, body: undefined as any };
    const res = {
      status(code: number) { out.status = code; return this; },
      json(value: unknown) { out.body = value; return this; },
    } as unknown as Response;
    return { out, res };
  };
  const sweep = async (query: Record<string, unknown>) => {
    const { out, res } = respond();
    const handlers = posts.get('/api/chroma/sweep-orphans')!;
    await handlers[handlers.length - 1]({ query } as unknown as Request, res);
    return out;
  };

  beforeEach(() => {
    db = new Database(':memory:');
    const store = new SessionStore(db);
    chromaSync = {};
    routes = new DataRoutes(
      {} as any,
      { getSessionStore: () => store, getCloudSync: () => null, getChromaSync: () => chromaSync } as any,
      { getSession: () => undefined } as any,
      { broadcast: () => {} } as any,
      {} as any,
      Date.now(),
    );
    posts = new Map();
    routes.setupRoutes({
      get: mock(() => {}),
      delete: mock(() => {}),
      post: mock((path: string, ...handlers: Handler[]) => { posts.set(path, handlers); }),
    } as any);
  });

  const schedule = (rows: Array<{ kind: string; id: string }>) =>
    (routes as any).scheduleChromaRowCleanup(rows);
  const idle = async () => {
    for (let i = 0; i < 400 && (routes as any).chromaCleanupDraining; i += 1) {
      await new Promise<void>(resolve => setTimeout(resolve, 1));
    }
  };

  it('runs 100 queued cleanups one at a time in FIFO order', async () => {
    let active = 0;
    let maxActive = 0;
    const order: number[] = [];
    chromaSync.deleteRowDocuments = async (_docType: string, id: number) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      order.push(id);
      active -= 1;
      return 1;
    };
    for (let i = 1; i <= 100; i += 1) schedule([{ kind: 'prompt', id: String(i) }]);
    await idle();
    expect(order).toEqual(Array.from({ length: 100 }, (_, k) => k + 1));
    expect(maxActive).toBe(1);
  });

  it('logs a failing cleanup and keeps draining, then restarts on a later enqueue', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    const seen: number[] = [];
    chromaSync.deleteRowDocuments = async (_docType: string, id: number) => {
      seen.push(id);
      if (id === 2) throw new Error('boom');
      return 1;
    };
    schedule([{ kind: 'prompt', id: '1' }, { kind: 'prompt', id: '2' }, { kind: 'prompt', id: '3' }]);
    await idle();
    expect(seen).toEqual([1, 2, 3]);
    expect(warn).toHaveBeenCalledTimes(1);
    schedule([{ kind: 'prompt', id: '4' }]);
    await idle();
    expect(seen).toEqual([1, 2, 3, 4]);
    warn.mockRestore();
  });

  it('rejects an unknown docType with 400', async () => {
    const out = await sweep({ docType: 'bogus' });
    expect(out.status).toBe(400);
  });

  it('returns 503 when Chroma is not configured', async () => {
    chromaSync = null;
    expect((await sweep({})).status).toBe(503);
  });

  it('sweeps against the matching SQLite table and returns counts', async () => {
    db.prepare(`INSERT INTO sdk_sessions (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
      VALUES ('c', 'm', 'p', '2026-07-20T00:00:00.000Z', 1752969600000, 'completed')`).run();
    db.prepare(`INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (1, 'c', 1, 'x', '2026-07-20T00:00:00.000Z', 1752969600000)`).run();
    let seenDocType = '';
    let existing = new Set<number>();
    chromaSync.sweepOrphans = async (docType: string, rowExists: (ids: number[]) => Set<number>) => {
      seenDocType = docType;
      existing = rowExists([1, 2]);
      return { docType, scanned: 2, orphaned: 1, deleted: 1, failed: 0 };
    };
    const out = await sweep({});
    expect(out.status).toBe(200);
    expect(seenDocType).toBe('user_prompt');
    expect([...existing]).toEqual([1]);
    expect(out.body).toMatchObject({ scanned: 2, deleted: 1 });
  });

  it('maps a running sweep to 409 and a Chroma failure to 500', async () => {
    chromaSync.sweepOrphans = async () => { throw new Error('Orphan sweep already running'); };
    expect((await sweep({})).status).toBe(409);
    chromaSync.sweepOrphans = async (docType: string) => ({ docType, scanned: 0, orphaned: 0, deleted: 0, failed: 0, error: 'x' });
    expect((await sweep({})).status).toBe(500);
  });

  it('guards the sweep route with requireLocalhost', () => {
    expect(posts.get('/api/chroma/sweep-orphans')!.length).toBe(2);
  });
});
