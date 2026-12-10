import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { Request, Response } from 'express';
import { SessionRoutes } from '../../../../src/services/worker/http/routes/SessionRoutes.js';
import { SessionStore } from '../../../../src/services/sqlite/SessionStore.js';
import { promptIdentityHash } from '../../../../src/services/sqlite/prompt-storage.js';

/**
 * BRW-SODBY9 part 2: a prompt's identity (its hash, and the repeat rule that reads it) is taken
 * from the prompt as received, not from the text cut at the HTTP size cap, and from the same
 * input on the native and the non-native path. Drives the real session-init handler on the
 * cursor platform, which stops right after the prompt is saved.
 */
const HTTP_CAP_BYTES = 256 * 1024;
const OVER_THE_CAP = 'q'.repeat(300 * 1024);

function fakeReq(body: Record<string, unknown>): Request {
  return { body, query: {}, path: '/session-init', get: () => undefined } as unknown as Request;
}

function fakeRes(): { res: Response; done: Promise<Record<string, unknown>> } {
  let resolve!: (value: Record<string, unknown>) => void;
  const done = new Promise<Record<string, unknown>>((r) => { resolve = r; });
  const res = {
    json: (payload: Record<string, unknown>) => { resolve(payload); return res; },
    status: () => res,
  } as unknown as Response;
  return { res, done };
}

describe('session-init prompt identity', () => {
  let store: SessionStore;
  let routes: SessionRoutes;

  beforeEach(() => {
    store = new SessionStore(':memory:', { syncOpsEnabled: false });
    const dbManager = { getSessionStore: () => store, getCloudSync: () => undefined, getChromaSync: () => undefined };
    routes = new SessionRoutes({ getSession: () => undefined } as any, dbManager as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  });
  afterEach(() => { store.close(); });

  const init = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const { res, done } = fakeRes();
    (routes as any).handleSessionInitByClaudeId(fakeReq({ project: 'proj', platform_source: 'cursor', ...body }), res);
    return done;
  };
  const rows = (): Array<{ id: number; session_db_id: number; native_prompt_hash: string | null }> =>
    store.db.query('SELECT id, session_db_id, native_prompt_hash FROM user_prompts ORDER BY id').all() as any;
  // The route also guards against a retry of the same text within seconds; step past it.
  const ageRowsPastRetryWindow = (): void => {
    store.db.run('UPDATE user_prompts SET created_at_epoch = created_at_epoch - 3600000');
  };

  it('the fixture prompts really are cut at the cap and alike up to it', () => {
    const first = `${OVER_THE_CAP}tail-1`;
    const second = `${OVER_THE_CAP}tail-2`;
    expect(Buffer.byteLength(first)).toBeGreaterThan(HTTP_CAP_BYTES);
    expect(first.slice(0, HTTP_CAP_BYTES)).toBe(second.slice(0, HTTP_CAP_BYTES));
    expect(promptIdentityHash(first)).not.toBe(promptIdentityHash(second));
  });

  it('stores two different prompts that share their first 256 KB, and still reuses the row for a true repeat', async () => {
    const first = `${OVER_THE_CAP}tail-1`;
    const second = `${OVER_THE_CAP}tail-2`;
    const findRepeat = spyOn(store, 'findRepeatOfPreviousUserPrompt');

    await init({ contentSessionId: 's1', prompt: first });
    ageRowsPastRetryWindow();
    const secondResult = await init({ contentSessionId: 's1', prompt: second });

    expect(findRepeat).toHaveBeenCalledTimes(2); // the repeat rule was ENTERED on both turns
    expect(findRepeat.mock.calls[1][3]).toBe(promptIdentityHash(second)); // with the hash of the full text
    expect(secondResult.skipped).toBeFalsy();
    expect(rows().map(row => row.native_prompt_hash)).toEqual([promptIdentityHash(first), promptIdentityHash(second)]);

    ageRowsPastRetryWindow();
    const repeat = await init({ contentSessionId: 's1', prompt: second });
    expect(rows()).toHaveLength(2);
    expect(repeat.promptNumber).toBe(2);
  });

  it('keeps a short prompt repeat working as before', async () => {
    await init({ contentSessionId: 's1', prompt: 'AGENT WATCH tick' });
    ageRowsPastRetryWindow();
    const repeat = await init({ contentSessionId: 's1', prompt: 'AGENT WATCH tick' });
    expect(rows()).toHaveLength(1);
    expect(repeat.promptNumber).toBe(1);
  });

  it('gives the native and the non-native path the same identity hash for the same input', async () => {
    const prompt = `${OVER_THE_CAP}tail-1`;
    await init({ contentSessionId: 'plain', prompt });
    await init({ contentSessionId: 'native', prompt, nativePromptId: 'n-1' });

    const [plain, native] = rows();
    expect(plain.session_db_id).not.toBe(native.session_db_id);
    expect(plain.native_prompt_hash).toBe(promptIdentityHash(prompt));
    expect(native.native_prompt_hash).toBe(plain.native_prompt_hash);
  });
});
