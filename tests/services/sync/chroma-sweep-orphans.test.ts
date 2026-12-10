/**
 * ChromaSync.sweepOrphans (BRW-5OT5TG): reclaims vectors whose SQLite row is
 * gone, against a mocked Chroma that honours where/limit/offset and removes
 * deleted documents, so offset handling is exercised for real.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import * as realChromaMcpManager from '../../../src/services/sync/ChromaMcpManager.js';

const realChromaMcpManagerSnapshot = { ...realChromaMcpManager };

type Doc = { id: string; doc_type: string; sqlite_id: unknown };
let corpus: Doc[] = [];
const calls: Array<{ tool: string; args: any }> = [];
let deleteGate: Promise<void> = Promise.resolve();
let getFailure: 'none' | 'null' | 'throw' | 'mismatch' = 'none';
let ignoreWhere = false;
let deleteFailure = false;

mock.module('../../../src/services/sync/ChromaMcpManager.js', () => ({
  ChromaMcpManager: {
    getInstance: () => ({
      callTool: async (tool: string, args: any) => {
        if (tool === 'chroma_delete_documents') await deleteGate;
        calls.push({ tool, args });
        if (tool === 'chroma_get_documents') {
          if (getFailure === 'null') return null;
          if (getFailure === 'throw') throw new Error('chroma timeout');
          const matching = ignoreWhere ? corpus : corpus.filter(d => d.doc_type === args.where.doc_type);
          const page = matching.slice(args.offset ?? 0, (args.offset ?? 0) + args.limit);
          // doc_type 'nometa' simulates Chroma returning a document with null metadata.
          const metadatas = page.map(d => (d.doc_type === 'nometa' ? null : { doc_type: d.doc_type, sqlite_id: d.sqlite_id }));
          return {
            ids: page.map(d => d.id),
            metadatas: getFailure === 'mismatch' ? metadatas.slice(1) : metadatas,
          };
        }
        if (tool === 'chroma_delete_documents') {
          if (deleteFailure) throw new Error('delete failed');
          const gone = new Set<string>(args.ids);
          corpus = corpus.filter(d => !gone.has(d.id));
        }
        return {};
      },
    }),
  },
}));

import { ChromaSync } from '../../../src/services/sync/ChromaSync.js';

afterAll(() => {
  mock.module('../../../src/services/sync/ChromaMcpManager.js', () => realChromaMcpManagerSnapshot);
});

const prompts = (ids: number[]): Doc[] => ids.map(n => ({ id: `prompt_${n}`, doc_type: 'user_prompt', sqlite_id: n }));
const existsIn = (alive: number[]) => (ids: number[]) => new Set(ids.filter(id => alive.includes(id)));
const deletedIds = () => calls.filter(c => c.tool === 'chroma_delete_documents').flatMap(c => c.args.ids as string[]);
const remaining = () => corpus.map(d => d.id).sort();

beforeEach(() => {
  corpus = [];
  calls.length = 0;
  deleteGate = Promise.resolve();
  getFailure = 'none';
  ignoreWhere = false;
  deleteFailure = false;
});

describe('ChromaSync.sweepOrphans', () => {
  it('deletes documents whose row is gone and keeps those whose row exists', async () => {
    corpus = prompts([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([2, 4, 6]));
    expect(result).toEqual({ docType: 'user_prompt', scanned: 10, skippedOtherType: 0, orphaned: 7, deleted: 7, failed: 0 });
    expect(remaining()).toEqual(['prompt_2', 'prompt_4', 'prompt_6']);
  });

  it('removes every orphan across pages despite deletions shifting offsets', async () => {
    corpus = prompts([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([2, 5, 11]), { pageSize: 3 });
    expect(result.deleted).toBe(8);
    expect(result.scanned).toBeGreaterThanOrEqual(11);
    expect(remaining()).toEqual(['prompt_11', 'prompt_2', 'prompt_5']);
  });

  it('returns zero counts for an empty collection', async () => {
    const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([]));
    expect(result).toEqual({ docType: 'user_prompt', scanned: 0, skippedOtherType: 0, orphaned: 0, deleted: 0, failed: 0 });
  });

  for (const mode of ['null', 'throw', 'mismatch'] as const) {
    it(`deletes nothing and reports an error when the lookup fails (${mode})`, async () => {
      corpus = prompts([1, 2, 3]);
      getFailure = mode;
      const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([]));
      expect(result.error).toBeTruthy();
      expect(deletedIds()).toEqual([]);
      expect(corpus).toHaveLength(3);
    });
  }

  it('never treats a document with a missing or non-numeric sqlite_id as an orphan', async () => {
    corpus = [
      { id: 'a', doc_type: 'user_prompt', sqlite_id: undefined },
      { id: 'b', doc_type: 'user_prompt', sqlite_id: 'x' },
      ...prompts([1]),
    ];
    const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([]));
    expect(result.scanned).toBe(3);
    expect(remaining()).toEqual(['a', 'b']);
  });

  it('only deletes the requested doc type when sqlite_id spaces overlap', async () => {
    corpus = [
      { id: 'obs_5_narrative', doc_type: 'observation', sqlite_id: 5 },
      { id: 'summary_5_request', doc_type: 'session_summary', sqlite_id: 5 },
    ];
    await new ChromaSync('claude-mem').sweepOrphans('observation', existsIn([]));
    expect(remaining()).toEqual(['summary_5_request']);
  });

  it('stops and counts a failure when a delete throws', async () => {
    corpus = prompts([1, 2, 3]);
    deleteFailure = true;
    const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([]));
    expect(result.failed).toBeGreaterThan(0);
    expect(result.deleted).toBe(0);
    expect(result.error).toBe('delete failed');
    expect(deletedIds()).toEqual(['prompt_1']);
  });

  it('rejects a concurrent sweep and releases the flag afterwards', async () => {
    corpus = prompts([1]);
    let release!: () => void;
    deleteGate = new Promise<void>(resolve => { release = resolve; });
    const first = new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([]));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(ChromaSync.isOrphanSweepRunning()).toBe(true);
    await expect(new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([]))).rejects.toThrow('already running');
    release();
    await first;
    expect(ChromaSync.isOrphanSweepRunning()).toBe(false);
    getFailure = 'throw';
    await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([]));
    expect(ChromaSync.isOrphanSweepRunning()).toBe(false);
  });

  it('waits for an in-flight write to the same row before deleting it', async () => {
    corpus = prompts([1]);
    const sync = new ChromaSync('claude-mem');
    const acquire = (sync as unknown as { acquireRowWriter: (k: string, id: number) => Promise<() => void> })
      .acquireRowWriter.bind(sync);
    const releaseWrite = await acquire('prompts', 1);
    const sweep = sync.sweepOrphans('user_prompt', existsIn([]));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(deletedIds()).toEqual([]);
    releaseWrite();
    const result = await sweep;
    expect(result.deleted).toBe(1);
  });

  const others = (ids: number[]): Doc[] => ids.map(n => ({ id: `obs_${n}`, doc_type: 'observation', sqlite_id: n }));
  const getCalls = () => calls.filter(c => c.tool === 'chroma_get_documents');

  it('steps past a page made entirely of other-doc_type documents and still deletes later orphans', async () => {
    ignoreWhere = true;
    corpus = [...others([1, 2, 3]), ...prompts([4, 5, 6])];
    const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([5]), { pageSize: 3 });
    expect(getCalls().length).toBeGreaterThanOrEqual(3);
    expect(result).toEqual({ docType: 'user_prompt', scanned: 3, skippedOtherType: 3, orphaned: 2, deleted: 2, failed: 0 });
    expect(remaining()).toEqual(['obs_1', 'obs_2', 'obs_3', 'prompt_5']);
  });

  it('advances a mixed page by its raw length so each document is scanned once', async () => {
    ignoreWhere = true;
    corpus = [prompts([1])[0], ...others([2]), prompts([3])[0], ...others([4]), ...prompts([5, 6])];
    const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([3]), { pageSize: 3 });
    expect(getCalls().map(c => c.args.offset)).toEqual([0, 2, 3]);
    expect(result).toEqual({ docType: 'user_prompt', scanned: 4, skippedOtherType: 2, orphaned: 3, deleted: 3, failed: 0 });
    expect(remaining()).toEqual(['obs_2', 'obs_4', 'prompt_3']);
  });

  it('counts a document with null metadata as other-type and never deletes it', async () => {
    ignoreWhere = true;
    corpus = [
      { id: 'x1', doc_type: 'nometa', sqlite_id: 1 },
      { id: 'x2', doc_type: 'nometa', sqlite_id: 2 },
      ...prompts([1]),
    ];
    const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', existsIn([]), { pageSize: 2 });
    expect(result.skippedOtherType).toBe(2);
    expect(result.deleted).toBe(1);
    expect(deletedIds()).toEqual(['prompt_1']);
    expect(remaining()).toEqual(['x1', 'x2']);
  });

  it('skips a row that was re-created after the page was read', async () => {
    corpus = prompts([1, 2]);
    let lookups = 0;
    // Row 1 looks gone on the page check, then reappears under the row lock.
    const rowExists = (ids: number[]) => {
      lookups += 1;
      return lookups === 1 ? new Set<number>() : new Set(ids.filter(id => id === 1));
    };
    const result = await new ChromaSync('claude-mem').sweepOrphans('user_prompt', rowExists);
    expect(remaining()).toEqual(['prompt_1']);
    expect(result.deleted).toBe(1);
    expect(result.orphaned).toBe(1);
  });
});
