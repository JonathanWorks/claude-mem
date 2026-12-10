// The legacy retry guard of /api/sessions/init decides on the identity of the WHOLE prompt as
// received, not on the clamped stored text: two different long prompts that store alike must both
// be kept, while a true retry of one is still skipped.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { SessionRoutes } from '../../src/services/worker/http/routes/SessionRoutes.js';

describe('session-init legacy retry guard', () => {
  let store: SessionStore;
  let routes: SessionRoutes;
  let guardCalls: number;

  beforeEach(() => {
    store = new SessionStore(':memory:', { syncOpsEnabled: false });
    guardCalls = 0;
    const originalFind = store.findRecentDuplicateUserPrompt.bind(store);
    store.findRecentDuplicateUserPrompt = (...args: Parameters<SessionStore['findRecentDuplicateUserPrompt']>) => {
      guardCalls += 1;
      return originalFind(...args);
    };
    routes = new SessionRoutes(
      { getSession: () => undefined, initializeSession: () => undefined } as any,
      { getSessionStore: () => store, getCloudSync: () => undefined } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
  });

  afterEach(() => store.close());

  const init = async (prompt: string): Promise<any> => {
    let body: any;
    const req = { body: { contentSessionId: 'content-1', project: 'project', prompt, platformSource: 'cursor' }, headers: {}, query: {} };
    const res = { json: (value: unknown) => { body = value; }, status: () => res };
    await (routes as any).handleSessionInitByClaudeId(req, res);
    return body;
  };
  const rowCount = (): number => (store.db.query('SELECT COUNT(*) AS n FROM user_prompts').get() as { n: number }).n;
  const received = (tail: string): string => 'q'.repeat(300 * 1024) + tail;

  it('stores two different prompts that share their first 4000 characters within the retry window', async () => {
    const first = await init(received('tail-1'));
    // A prompt in between, so the previous-prompt repeat rule cannot be what keeps the second one.
    await init('something else');
    const second = await init(received('tail-2'));

    expect(guardCalls).toBe(3);
    expect(first.skipped).toBe(false);
    expect(second.skipped).toBe(false);
    expect(rowCount()).toBe(3);
  });

  it('stores two different long prompts that arrive back to back', async () => {
    await init(received('tail-1'));
    const second = await init(received('tail-2'));

    expect(guardCalls).toBe(2);
    expect(second.skipped).toBe(false);
    expect(rowCount()).toBe(2);
  });

  it('still skips a true retry of a long prompt as a duplicate', async () => {
    const first = await init(received('tail-1'));
    await init('something else');
    const retry = await init(received('tail-1'));

    expect(guardCalls).toBe(3);
    expect(retry).toMatchObject({ skipped: true, reason: 'duplicate', promptNumber: first.promptNumber });
    expect(rowCount()).toBe(2);
  });

  it('still skips a true retry of a short prompt as a duplicate', async () => {
    const first = await init('retry me');
    await init('something else');
    const retry = await init('retry me');

    expect(retry).toMatchObject({ skipped: true, reason: 'duplicate', promptNumber: first.promptNumber });
    expect(rowCount()).toBe(2);
  });
});
