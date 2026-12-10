// A pulled tombstone deletes the replica row; its Chroma documents must go too, after commit,
// because backfill only walks SQLite rows and would never reclaim them (BRW-SODBY9 part 2).
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SessionStore } from '../../../src/services/sqlite/SessionStore.js';
import { stableDocumentId } from '../../../src/services/sync/CanonicalContent.js';
import { SyncApply, type ChromaSyncLike, type SyncOp } from '../../../src/services/sync/SyncApply.js';

const REMOTE = 'device-a';
const EPOCH = 1751328000000;
const ISO = new Date(EPOCH).toISOString();
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };
const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

const BODIES: Record<'observation' | 'summary' | 'prompt', Record<string, unknown>> = {
  observation: {
    memory_session_id: 'mem-remote', project: 'proj', text: null, type: 'discovery', title: 'remote observation', subtitle: null,
    facts: '[]', narrative: 'body', concepts: '[]', files_read: '[]', files_modified: '[]', prompt_number: 1, discovery_tokens: 0,
    content_hash: 'hash-1', generated_by_model: null, agent_type: null, agent_id: null, metadata: null, merged_into_project: null,
    created_at: ISO, created_at_epoch: EPOCH,
  },
  summary: {
    memory_session_id: 'mem-remote', project: 'proj', request: 'request', investigated: null, learned: null, completed: null,
    next_steps: null, files_read: null, files_edited: null, notes: null, prompt_number: 1, discovery_tokens: 0, merged_into_project: null,
    created_at: ISO, created_at_epoch: EPOCH + 1,
  },
  prompt: {
    content_session_id: 'sess-remote', prompt_number: 1, prompt_text: 'remote prompt', created_at: ISO, created_at_epoch: EPOCH + 2,
    memory_session_id: 'mem-remote', project: 'proj', platform_source: 'claude',
  },
};

const TABLES = { observation: 'observations', summary: 'session_summaries', prompt: 'user_prompts' } as const;

let nextSeq = 1;

function liveOp(kind: keyof typeof BODIES, originId: string): SyncOp {
  return { seq: String(nextSeq++), kind, origin_device: REMOTE, origin_id: originId, rev: '1', body: JSON.stringify(BODIES[kind]), server_ts: EPOCH };
}

function tombstone(kind: keyof typeof BODIES, originId: string): SyncOp {
  return {
    seq: String(nextSeq++), kind, origin_device: REMOTE, origin_id: originId, rev: '2', body: '{}', server_ts: EPOCH + 5,
    entity_id: stableDocumentId(kind, REMOTE, originId), entity_rev: '2', operation_sha256: `sha-${kind}-${originId}`,
    deleted: true, deleted_at: ISO,
  };
}

describe('SyncApply tombstones and Chroma', () => {
  let db: Database;

  const replicaId = (kind: keyof typeof BODIES, originId: string): number =>
    (db.prepare(`SELECT id FROM ${TABLES[kind]} WHERE origin_device_id = ? AND origin_local_id = ?`).get(REMOTE, originId) as { id: number }).id;

  const pendingCount = (): number =>
    (db.prepare('SELECT COUNT(*) AS n FROM chroma_row_cleanup_pending').get() as { n: number }).n;

  /** The post-commit drain is asynchronous: wait for the queue to empty (or give up after 2 s). */
  const untilDrained = async (): Promise<void> => {
    for (let waited = 0; pendingCount() > 0 && waited < 2000; waited += 5) await pause(5);
    await settle();
  };

  const chromaStub = (deleteRowDocuments?: ChromaSyncLike['deleteRowDocuments']): ChromaSyncLike => ({
    syncObservation: async () => {},
    syncSummary: async () => {},
    syncUserPrompt: async () => {},
    ...(deleteRowDocuments ? { deleteRowDocuments } : {}),
  });

  beforeEach(() => {
    db = new Database(':memory:');
    new SessionStore(db);
  });

  afterEach(() => db.close());

  it('deletes the replica row\'s Chroma documents, scoped by doc type, after the tombstone commits', async () => {
    const seenRowGone: boolean[] = [];
    const deleteRowDocuments = mock(async (docType: string, sqliteId: number) => {
      const table = { observation: 'observations', session_summary: 'session_summaries', user_prompt: 'user_prompts' }[docType]!;
      seenRowGone.push(db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(sqliteId) === null);
      return 1;
    });
    const apply = new SyncApply(db, { deviceId: 'this-device', chromaSync: chromaStub(deleteRowDocuments) });
    apply.applyOps([liveOp('observation', '11'), liveOp('summary', '21'), liveOp('prompt', '31')]);
    await settle();
    const ids = { observation: replicaId('observation', '11'), summary: replicaId('summary', '21'), prompt: replicaId('prompt', '31') };

    apply.applyOps([tombstone('observation', '11'), tombstone('summary', '21'), tombstone('prompt', '31')]);
    await untilDrained();

    expect(deleteRowDocuments.mock.calls.sort()).toEqual([
      ['observation', ids.observation],
      ['session_summary', ids.summary],
      ['user_prompt', ids.prompt],
    ].sort());
    expect(seenRowGone).toEqual([true, true, true]);
    for (const table of Object.values(TABLES)) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
  });

  it('does nothing for a tombstone of a row this device never had', async () => {
    const deleteRowDocuments = mock(async () => 1);
    new SyncApply(db, { deviceId: 'this-device', chromaSync: chromaStub(deleteRowDocuments) })
      .applyOps([tombstone('prompt', '99')]);
    await settle();
    expect(deleteRowDocuments).not.toHaveBeenCalled();
  });

  it('applies the tombstone when the Chroma forwarder has no delete method, or no forwarder exists', async () => {
    for (const chromaSync of [chromaStub(), null]) {
      const apply = new SyncApply(db, { deviceId: 'this-device', chromaSync });
      apply.applyOps([liveOp('prompt', '31')]);
      await settle();
      apply.applyOps([tombstone('prompt', '31')]);
      await settle();
      expect(db.prepare('SELECT COUNT(*) AS n FROM user_prompts').get()).toEqual({ n: 0 });
      db.run('DELETE FROM sync_entity_heads');
    }
  });

  it('a failing Chroma delete never fails or unwinds the applied tombstone, and leaves the id queued', async () => {
    const attempts = mock(async () => { throw new Error('chroma down'); });
    const apply = new SyncApply(db, { deviceId: 'this-device', chromaSync: chromaStub(attempts) });
    apply.applyOps([liveOp('prompt', '31')]);
    await settle();
    const promptId = replicaId('prompt', '31');
    const result = apply.applyOps([tombstone('prompt', '31')]);
    await untilDrained();
    expect(result.applied).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_prompts').get()).toEqual({ n: 0 });
    expect(attempts).toHaveBeenCalled(); // the drain was ENTERED and the delete attempted
    expect(db.prepare('SELECT doc_type, sqlite_id FROM chroma_row_cleanup_pending').all())
      .toEqual([{ doc_type: 'user_prompt', sqlite_id: promptId }]);
  });

  it('a later pull retries the queued id and clears it once Chroma answers', async () => {
    let chromaUp = false;
    const deleteRowDocuments = mock(async () => {
      if (!chromaUp) throw new Error('chroma down');
      return 1;
    });
    const apply = new SyncApply(db, { deviceId: 'this-device', chromaSync: chromaStub(deleteRowDocuments) });
    apply.applyOps([liveOp('prompt', '31'), liveOp('prompt', '32')]);
    await settle();
    const firstId = replicaId('prompt', '31');
    apply.applyOps([tombstone('prompt', '31')]);
    await untilDrained();
    expect(pendingCount()).toBe(1);

    chromaUp = true;
    const callsBefore = deleteRowDocuments.mock.calls.length;
    apply.applyOps([tombstone('prompt', '32')]); // any later pull drains the queue again
    await untilDrained();
    expect(pendingCount()).toBe(0);
    const retried = deleteRowDocuments.mock.calls.slice(callsBefore).map(call => call as unknown[]);
    expect(retried.some(call => call[0] === 'user_prompt' && call[1] === firstId)).toBe(true);
  });

  it('queues the id in the tombstone\'s own transaction: an unapplicable tombstone queues nothing', async () => {
    const apply = new SyncApply(db, { deviceId: 'this-device', chromaSync: null });
    apply.applyOps([liveOp('prompt', '31')]);
    const promptId = replicaId('prompt', '31');
    apply.applyOps([tombstone('prompt', '31')]);
    // Without a Chroma forwarder the id is still durable, so a later start with Chroma cleans it.
    expect(db.prepare('SELECT doc_type, sqlite_id FROM chroma_row_cleanup_pending').all())
      .toEqual([{ doc_type: 'user_prompt', sqlite_id: promptId }]);
  });
});
