// POST /api/sessions/init: a prompt identical to the session's previous prompt reuses that
// row (BRW-SODBY9). The turn still initializes the session under the old prompt number, but
// nothing new is stored, broadcast or sent to Chroma. Native-id clients keep distinct turns.
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { Server } from 'node:http';
import express from 'express';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { SessionRoutes } from '../../src/services/worker/http/routes/SessionRoutes.js';
import { logger } from '../../src/utils/logger.js';

describe('POST /api/sessions/init: repeated prompts', () => {
  let server: Server | undefined;
  let store: SessionStore;
  let port = 0;
  let loggerSpies: Array<ReturnType<typeof spyOn>> = [];
  let initialized: Array<{ sessionDbId: number; promptNumber: number }>;
  let broadcasts: number;
  let chromaSyncs: number;

  beforeEach(async () => {
    loggerSpies = (['info', 'debug', 'warn', 'error'] as const).map(level => spyOn(logger, level).mockImplementation(() => {}));
    store = new SessionStore(new Database(':memory:'));
    initialized = [];
    broadcasts = 0;
    chromaSyncs = 0;
    const routes = new SessionRoutes(
      {
        getSession: () => undefined,
        initializeSession: (sessionDbId: number, _prompt: string, promptNumber: number, project: string) => {
          initialized.push({ sessionDbId, promptNumber });
          return { project };
        },
      } as any,
      {
        getSessionStore: () => store,
        getCloudSync: () => null,
        getChromaSync: () => ({ syncUserPrompt: async () => { chromaSyncs += 1; } }),
      } as any,
      {} as any, {} as any, {} as any,
      { broadcastNewPrompt: () => { broadcasts += 1; }, broadcastSessionStarted: () => {} } as any,
      {} as any, {} as any,
    );
    routes.ensureGeneratorRunning = (async () => {}) as typeof routes.ensureGeneratorRunning;
    const app = express();
    app.use(express.json());
    routes.setupRoutes(app);
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', () => {
        const address = server!.address();
        port = address && typeof address !== 'string' ? address.port : 0;
        resolve();
      });
    });
  });

  afterEach(async () => {
    loggerSpies.forEach(spy => spy.mockRestore());
    await new Promise<void>(resolve => server?.close(() => resolve()) ?? resolve());
    store.close();
  });

  async function init(prompt: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentSessionId: 'session-1', project: 'demo', prompt, platformSource: 'claude', ...extra }),
    });
    return await response.json() as Record<string, unknown>;
  }

  /** The 10-second retry guard runs first, so move earlier rows out of its window. */
  const ageStoredPrompts = (): void => {
    store.db.run('UPDATE user_prompts SET created_at_epoch = created_at_epoch - 3600000');
  };
  const rows = (): Array<{ prompt_number: number; prompt_text: string }> =>
    store.db.query('SELECT prompt_number, prompt_text FROM user_prompts ORDER BY id').all() as Array<{ prompt_number: number; prompt_text: string }>;

  it('stores a prompt that repeats the previous one only once, and reuses its number for the new turn', async () => {
    const first = await init('AGENT WATCH tick');
    expect(first).toMatchObject({ promptNumber: 1, skipped: false });
    expect(first.repeated).toBeUndefined();
    ageStoredPrompts();

    const second = await init('AGENT WATCH tick');

    expect(second).toMatchObject({ promptNumber: 1, skipped: false, status: 'initialized', repeated: true });
    expect(rows()).toEqual([{ prompt_number: 1, prompt_text: 'AGENT WATCH tick' }]);
    expect(initialized.map(call => call.promptNumber)).toEqual([1, 1]);
    expect(broadcasts).toBe(1);
    expect(chromaSyncs).toBe(1);
  });

  it('reopens a completed session for a repeated prompt', async () => {
    const first = await init('AGENT WATCH tick');
    store.db.run("UPDATE sdk_sessions SET status = 'completed' WHERE id = ?", [first.sessionDbId as number]);
    ageStoredPrompts();
    await init('AGENT WATCH tick');
    expect(store.getSessionById(first.sessionDbId as number)?.status).toBe('active');
  });

  it('keeps a genuine re-send: A, B, A is three prompts', async () => {
    await init('A'); ageStoredPrompts();
    await init('B'); ageStoredPrompts();
    const third = await init('A');
    expect(third.repeated).toBeUndefined();
    expect(third.promptNumber).toBe(3);
    expect(rows().map(row => row.prompt_text)).toEqual(['A', 'B', 'A']);
    expect(broadcasts).toBe(3);
  });

  it('stores two image-only prompts (no text) as two prompts: the placeholder is never a repeat', async () => {
    const first = await init('');
    ageStoredPrompts();
    const second = await init('');
    expect(first.repeated).toBeUndefined();
    expect(second.repeated).toBeUndefined();
    expect(second.promptNumber).toBe(2);
    expect(rows().map(row => row.prompt_text)).toEqual(['[media prompt]', '[media prompt]']);
    expect(broadcasts).toBe(2);
  });

  it('stores different long prompts that share the clamped text, and reuses the row of a true long repeat', async () => {
    const long = (tail: string): string => 'L'.repeat(5000) + tail;
    await init(long('-one')); ageStoredPrompts();
    const different = await init(long('-two'));
    expect(different.repeated).toBeUndefined();
    expect(different.promptNumber).toBe(2);
    ageStoredPrompts();
    const same = await init(long('-two'));
    expect(same).toMatchObject({ promptNumber: 2, repeated: true });
    expect(rows()).toHaveLength(2);
  });

  it('leaves the 10-second retry guard as it was, ahead of the repeat rule', async () => {
    await init('retried prompt');
    const retry = await init('retried prompt');
    expect(retry).toMatchObject({ skipped: true, reason: 'duplicate', promptNumber: 1 });
    expect(retry.repeated).toBeUndefined();
    expect(rows()).toHaveLength(1);
  });

  it('treats distinct native prompt ids as distinct turns even for equal text', async () => {
    const first = await init('again', { nativePromptId: 'turn-1' });
    const second = await init('again', { nativePromptId: 'turn-2' });
    expect(first.promptNumber).toBe(1);
    expect(second.promptNumber).toBe(2);
    expect(second.repeated).toBeUndefined();
    expect(rows()).toHaveLength(2);
  });
});
