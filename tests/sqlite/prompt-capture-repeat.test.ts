// Capture rule (BRW-SODBY9): a prompt identical to the previous prompt of its session is not
// stored again, however much time passed; anything different in between makes it a genuine
// re-send. The store answers the question; the init route and the transcript import apply it.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { MAX_STORED_PROMPT_CHARS, MEDIA_PROMPT_PLACEHOLDER, promptIdentityHash } from '../../src/services/sqlite/prompt-storage.js';

describe('previous-prompt repeat rule in the store', () => {
  let store: SessionStore;
  let sessionDbId: number;

  const count = (): number => (store.db.query('SELECT COUNT(*) AS n FROM user_prompts').get() as { n: number }).n;

  beforeEach(() => {
    store = new SessionStore(':memory:', { syncOpsEnabled: false });
    sessionDbId = store.createSDKSession('content-1', 'project', 'x', undefined, 'claude');
  });

  afterEach(() => store.close());

  it('reports the previous prompt when the text repeats it, and nothing when anything came in between', () => {
    const a = store.saveUserPrompt('content-1', 1, 'AGENT WATCH tick', sessionDbId);
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'AGENT WATCH tick')).toEqual({ id: a, prompt_number: 1 });
    store.saveUserPrompt('content-1', 2, 'something else', sessionDbId);
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'AGENT WATCH tick')).toBeUndefined();
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'something else')?.prompt_number).toBe(2);
  });

  it('compares the stored form: surrounding whitespace is ignored, other text is not', () => {
    store.saveUserPrompt('content-1', 1, 'same ask', sessionDbId);
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, '  same ask \n')).toBeDefined();
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'same ask!')).toBeUndefined();
  });

  it('has no previous prompt in an empty session or another session', () => {
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'anything')).toBeUndefined();
    const other = store.createSDKSession('content-2', 'project', 'x', undefined, 'claude');
    store.saveUserPrompt('content-2', 1, 'shared', other);
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'shared')).toBeUndefined();
  });

  it('looks at the latest prompt strictly before a moment when asked (transcript import)', () => {
    const early = store.saveUserPrompt('content-1', 1, 'A', sessionDbId, undefined, undefined, 1000);
    store.saveUserPrompt('content-1', 2, 'B', sessionDbId, undefined, undefined, 2000);
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'A', 1500)).toEqual({ id: early, prompt_number: 1 });
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'A', 2500)).toBeUndefined();
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'A', 1000)).toBeUndefined();
  });

  it('chooses the previous prompt by time, not by prompt number', () => {
    store.saveUserPrompt('content-1', 1, 'A', sessionDbId, undefined, undefined, 1000);
    const b = store.saveUserPrompt('content-1', 2, 'B', sessionDbId, undefined, undefined, 2000);
    // An imported old prompt takes the next number but keeps its old time.
    store.saveUserPrompt('content-1', 3, 'A', sessionDbId, undefined, undefined, 500);
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'A')).toBeUndefined();
    expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'B')).toEqual({ id: b, prompt_number: 2 });
  });

  describe('whole-text identity (never the clamped or placeholder form)', () => {
    const longPrompt = (tail: string): string => 'q'.repeat(MAX_STORED_PROMPT_CHARS + 500) + tail;

    it('never treats a media placeholder prompt as a repeat, so two image-only prompts both store', () => {
      store.saveUserPrompt('content-1', 1, MEDIA_PROMPT_PLACEHOLDER, sessionDbId);
      expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, MEDIA_PROMPT_PLACEHOLDER)).toBeUndefined();
      expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, '')).toBeUndefined();
      expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, '  ')).toBeUndefined();
    });

    it('tells apart two long prompts that share the clamped text, and still catches a true long repeat', () => {
      const first = store.saveUserPrompt('content-1', 1, longPrompt('-one'), sessionDbId);
      const stored = store.getUserPromptById(first)!.prompt_text;
      expect(stored).toHaveLength(MAX_STORED_PROMPT_CHARS);
      expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, longPrompt('-two'))).toBeUndefined();
      expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, longPrompt('-one'))).toEqual({ id: first, prompt_number: 1 });
    });

    it('compares an identity hash the caller took before clamping, not the text it passes', () => {
      const received = (tail: string): string => 'q'.repeat(300 * 1024) + tail;
      const first = store.saveUserPrompt('content-1', 1, received('-one').slice(0, 256 * 1024), sessionDbId, undefined, promptIdentityHash(received('-one')));
      const clamped = received('-two').slice(0, 256 * 1024); // what is left after the HTTP cut: alike for both prompts
      expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, clamped, undefined, promptIdentityHash(received('-two')))).toBeUndefined();
      expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, clamped, undefined, promptIdentityHash(received('-one'))))
        .toEqual({ id: first, prompt_number: 1 });
    });

    it('never matches a row saved before hashes were kept, clamped or not', () => {
      const insertLegacy = (promptNumber: number, text: string, epoch: number): number => Number(store.db.prepare(`
        INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
        VALUES (?, 'content-1', ?, ?, '2026-01-01T00:00:00.000Z', ?)
      `).run(sessionDbId, promptNumber, text, epoch).lastInsertRowid);

      // A new prompt always carries a hash and a hashed row never matches a row saved without one
      // (BRW-SODBY9 round 6): the write guard misses a retry of a pre-deploy legacy row.
      insertLegacy(1, 'cron tick', 100);
      expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, 'cron tick')).toBeUndefined();

      insertLegacy(2, longPrompt('-one').slice(0, MAX_STORED_PROMPT_CHARS - 1) + '…', 200);
      expect(store.findRepeatOfPreviousUserPrompt(sessionDbId, longPrompt('-one'))).toBeUndefined();
    });
  });

  describe('transcript import', () => {
    const importPrompt = (nativePromptId: string, promptText: string, createdAtEpoch: number) =>
      store.importTranscriptUserPrompt({
        platformSource: 'claude', contentSessionId: 'content-1', project: 'project', nativePromptId, promptText,
        createdAtEpoch, hookMatchWindowMs: 1000, claimedHookRowIds: new Set<number>(),
      });

    it('stores A, B, A as three prompts', () => {
      expect(importPrompt('m1', 'A', 1000).reason).toBe('new');
      expect(importPrompt('m2', 'B', 2000).reason).toBe('new');
      expect(importPrompt('m3', 'A', 3000).reason).toBe('new');
      expect(count()).toBe(3);
    });

    it('sees an intervening prompt that has a higher number but an older time (A@t1, B@t2, import A@t0, import A@t3)', () => {
      const t0 = 1000, t1 = 100_000, t2 = 200_000, t3 = 300_000;
      store.saveUserPrompt('content-1', 1, 'A', sessionDbId, undefined, undefined, t1);
      store.saveUserPrompt('content-1', 2, 'B', sessionDbId, undefined, undefined, t2);

      expect(importPrompt('m0', 'A', t0).reason).toBe('new'); // numbered 3, timed before everything
      expect(count()).toBe(3);
      expect(importPrompt('m3', 'A', t3).reason).toBe('new'); // B came between: a genuine re-send
      expect(count()).toBe(4);
    });

    it('stores two different long prompts that clamp alike', () => {
      const long = (tail: string): string => 'z'.repeat(MAX_STORED_PROMPT_CHARS + 100) + tail;
      expect(importPrompt('m1', long('-one'), 1000).reason).toBe('new');
      expect(importPrompt('m2', long('-two'), 2000).reason).toBe('new');
      expect(importPrompt('m3', long('-two'), 3000).reason).toBe('already-imported');
      expect(count()).toBe(2);
    });

    it('does not store a prompt that repeats the one before it, and a re-scan still finds everything imported', () => {
      expect(importPrompt('m1', 'cron tick', 1000).reason).toBe('new');
      expect(importPrompt('m2', 'cron tick', 5_000_000).reason).toBe('already-imported');
      expect(importPrompt('m3', 'cron tick', 9_000_000).reason).toBe('already-imported');
      expect(count()).toBe(1);
      expect(importPrompt('m1', 'cron tick', 1000).reason).toBe('already-imported');
      expect(count()).toBe(1);
    });
  });
});
