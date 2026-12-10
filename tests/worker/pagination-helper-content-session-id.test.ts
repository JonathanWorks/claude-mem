import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { MAX_STORED_PROMPT_CHARS, promptIdentityHash } from '../../src/services/sqlite/prompt-storage.js';
import { USER_PROMPT_DEDUPE_WINDOW_MS } from '../../src/shared/user-prompts.js';
import { PaginationHelper } from '../../src/services/worker/PaginationHelper.js';

describe('PaginationHelper.getObservations content_session_id', () => {
  let store: SessionStore;
  let helper: PaginationHelper;

  beforeEach(() => {
    store = new SessionStore(':memory:');
    helper = new PaginationHelper({ getSessionStore: () => store } as any);
  });

  afterEach(() => {
    store.close();
  });

  it('includes the owning session\'s content_session_id on each observation', () => {
    const sessionDbId = store.createSDKSession('content-abc', 'proj', 'hello');
    store.ensureMemorySessionIdRegistered(sessionDbId, 'mem-abc');
    store.db.prepare(`
      INSERT INTO observations (memory_session_id, project, type, title, created_at, created_at_epoch)
      SELECT memory_session_id, 'proj', 'discovery', 'obs 1', '2026-07-20T00:00:00.000Z', 1752969600000
      FROM sdk_sessions WHERE id = ?
    `).run(sessionDbId);

    const result = helper.getObservations(0, 20);

    expect(result.items).toHaveLength(1);
    expect(result.items[0].content_session_id).toBe('content-abc');
  });

  it('filters observations by contentSessionId', () => {
    const sessionA = store.createSDKSession('content-a', 'proj', 'a');
    const sessionB = store.createSDKSession('content-b', 'proj', 'b');
    store.ensureMemorySessionIdRegistered(sessionA, 'mem-a');
    store.ensureMemorySessionIdRegistered(sessionB, 'mem-b');
    for (const [sessionDbId, title] of [[sessionA, 'obs-a'], [sessionB, 'obs-b']] as const) {
      store.db.prepare(`
        INSERT INTO observations (memory_session_id, project, type, title, created_at, created_at_epoch)
        SELECT memory_session_id, 'proj', 'discovery', ?, '2026-07-20T00:00:00.000Z', 1752969600000
        FROM sdk_sessions WHERE id = ?
      `).run(title, sessionDbId);
    }

    const result = helper.getObservations(0, 20, undefined, undefined, 'content-a');

    expect(result.items).toHaveLength(1);
    expect(result.items[0].title).toBe('obs-a');
  });

  it('filters summaries and prompts by contentSessionId', () => {
    const sessionA = store.createSDKSession('content-a', 'proj', 'a');
    const sessionB = store.createSDKSession('content-b', 'proj', 'b');
    store.ensureMemorySessionIdRegistered(sessionA, 'mem-a2');
    store.ensureMemorySessionIdRegistered(sessionB, 'mem-b2');
    store.db.prepare(`
      INSERT INTO session_summaries (memory_session_id, project, request, created_at, created_at_epoch)
      SELECT memory_session_id, 'proj', 'summary-a', '2026-07-20T00:00:00.000Z', 1752969600000
      FROM sdk_sessions WHERE id = ?
    `).run(sessionA);
    store.db.prepare(`
      INSERT INTO session_summaries (memory_session_id, project, request, created_at, created_at_epoch)
      SELECT memory_session_id, 'proj', 'summary-b', '2026-07-20T00:00:00.000Z', 1752969600000
      FROM sdk_sessions WHERE id = ?
    `).run(sessionB);
    store.db.prepare(`
      INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (?, 'content-a', 1, 'prompt-a', '2026-07-20T00:00:00.000Z', 1752969600000)
    `).run(sessionA);
    store.db.prepare(`
      INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (?, 'content-b', 1, 'prompt-b', '2026-07-20T00:00:00.000Z', 1752969600000)
    `).run(sessionB);

    const summaries = helper.getSummaries(0, 20, undefined, undefined, 'content-a');
    expect(summaries.items).toHaveLength(1);
    expect(summaries.items[0].request).toBe('summary-a');

    const prompts = helper.getPrompts(0, 20, undefined, undefined, 'content-a');
    expect(prompts.items).toHaveLength(1);
    expect(prompts.items[0].prompt_text).toBe('prompt-a');
  });

  it('pairs contentSessionId with platformSource: the same id under another platform is a different session', () => {
    const claudeSession = store.createSDKSession('shared-id', 'proj', 'a', undefined, 'claude');
    const codexSession = store.createSDKSession('shared-id', 'proj', 'b', undefined, 'codex');
    store.ensureMemorySessionIdRegistered(claudeSession, 'mem-claude');
    store.ensureMemorySessionIdRegistered(codexSession, 'mem-codex');
    for (const [sessionDbId, title] of [[claudeSession, 'from-claude'], [codexSession, 'from-codex']] as const) {
      store.db.prepare(`
        INSERT INTO observations (memory_session_id, project, type, title, created_at, created_at_epoch)
        SELECT memory_session_id, 'proj', 'discovery', ?, '2026-07-20T00:00:00.000Z', 1752969600000
        FROM sdk_sessions WHERE id = ?
      `).run(title, sessionDbId);
    }

    const codexOnly = helper.getObservations(0, 20, undefined, 'codex', 'shared-id');
    expect(codexOnly.items.map(item => item.title)).toEqual(['from-codex']);
    expect(codexOnly.items[0].platform_source).toBe('codex');
  });

  describe('getPrompts retry dedupe uses the shared prompt identity rule', () => {
    const insertPrompt = (sessionDbId: number, promptNumber: number, text: string, epoch: number, hash: string | null): number =>
      Number(store.db.prepare(`
        INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch, native_prompt_hash)
        VALUES (?, 'dedupe-content', ?, ?, '2026-07-20T00:00:00.000Z', ?, ?)
      `).run(sessionDbId, promptNumber, text, epoch, hash).lastInsertRowid);
    const viewerIds = (): number[] => helper.getPrompts(0, 20).items.map(item => item.id);
    const received = (tail: string): string => 'q'.repeat(300 * 1024) + tail;
    let sessionDbId: number;

    beforeEach(() => {
      sessionDbId = store.createSDKSession('dedupe-content', 'proj', 'x');
    });

    it('keeps two distinct prompts that share their clamped text within the window', () => {
      const one = store.saveUserPrompt('dedupe-content', 1, received('tail-1').slice(0, 256 * 1024), sessionDbId, undefined, promptIdentityHash(received('tail-1')));
      const two = store.saveUserPrompt('dedupe-content', 2, received('tail-2').slice(0, 256 * 1024), sessionDbId, undefined, promptIdentityHash(received('tail-2')));
      const stored = store.db.prepare('SELECT prompt_text FROM user_prompts WHERE id IN (?, ?)').all(one, two) as Array<{ prompt_text: string }>;
      expect(stored[0].prompt_text).toBe(stored[1].prompt_text);
      store.db.prepare('UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?').run(1000, one);
      store.db.prepare('UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?').run(2000, two);

      expect(viewerIds().sort()).toEqual([one, two].sort());
    });

    it('hides the older row of a true long retry within the window', () => {
      const first = store.saveUserPrompt('dedupe-content', 1, received('same'), sessionDbId, undefined, promptIdentityHash(received('same')));
      const retry = store.saveUserPrompt('dedupe-content', 2, received('same'), sessionDbId, undefined, promptIdentityHash(received('same')));
      store.db.prepare('UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?').run(1000, first);
      store.db.prepare('UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?').run(2000, retry);

      expect(viewerIds()).toEqual([retry]);
    });

    it('still collapses short legacy rows without hashes; a hash row never matches a legacy row', () => {
      insertPrompt(sessionDbId, 1, 'legacy retry', 1000, null);
      const legacyLatest = insertPrompt(sessionDbId, 2, 'legacy retry', 2000, null);
      const hashed = insertPrompt(sessionDbId, 3, 'legacy retry', 3000, promptIdentityHash('legacy retry'));

      expect(viewerIds()).toEqual([hashed, legacyLatest]);
    });

    it('keeps legacy rows without hashes whose text was clamped, since the hidden tails may differ', () => {
      const clamped = `${'q'.repeat(MAX_STORED_PROMPT_CHARS - 1)}…`;
      const a = insertPrompt(sessionDbId, 1, clamped, 1000, null);
      const b = insertPrompt(sessionDbId, 2, clamped, 2000, null);

      expect(viewerIds().sort()).toEqual([a, b].sort());
    });

    it('keeps clamped legacy rows made of astral characters, which SQLite counts as fewer characters', () => {
      const clamped = `${'😀'.repeat(1999)}a…`;
      expect(clamped.length).toBe(MAX_STORED_PROMPT_CHARS);
      const a = insertPrompt(sessionDbId, 1, clamped, 1000, null);
      const b = insertPrompt(sessionDbId, 2, clamped, 2000, null);

      expect(viewerIds().sort()).toEqual([a, b].sort());
    });

    it('keeps the same short text outside the window', () => {
      const a = insertPrompt(sessionDbId, 1, 'again', 1000, promptIdentityHash('again'));
      const b = insertPrompt(sessionDbId, 2, 'again', 1000 + USER_PROMPT_DEDUPE_WINDOW_MS + 1, promptIdentityHash('again'));

      expect(viewerIds().sort()).toEqual([a, b].sort());
    });
  });
});
