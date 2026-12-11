import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { SessionSearch, canUseTrigramCandidates, toFtsPhrase } from '../../src/services/sqlite/SessionSearch.js';
import { buildPromptTrigramIndexInBoundedSteps } from '../../src/services/infrastructure/PromptSearchIndex.js';

const TEXTS = [
  'Fix the Auth bug in login',
  'AUTHENTICATION is flaky',
  '100% sure about snake_case names',
  'path C:\\temp\\file and a "quoted" word',
  '日本語のプロンプトを検索する',
  'emoji 🎉 party time 🎉',
  'Café déjà vu naïve',
  'ab',
  'MIXED cAsE Needle here',
  'nothing relevant',
];

const QUERIES = [
  'auth', 'AUTH', 'bug', '100%', 'e_c', '\\temp', '"quoted"', 'quoted"', '日本語', 'プロンプト', '🎉 party',
  'café', 'CAFÉ', 'needle', 'xyz-none', 'ab', 'a', '%', '_', 'relevant', 'ase N',
];

let store: SessionStore;
let db: Database;
let search: SessionSearch;

function ids(query: string, options = {}): number[] {
  return search.searchUserPrompts(query, { limit: 100, ...options }).map(row => row.id).sort((a, b) => a - b);
}

beforeEach(() => {
  store = new SessionStore(':memory:');
  db = store.db;
  search = new SessionSearch(db);
  db.prepare(`INSERT INTO sdk_sessions (id, content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
    VALUES (1, 'c1', 'm1', 'proj-a', 'x', 1000, 'active'), (2, 'c2', 'm2', 'proj-b', 'x', 1000, 'active')`).run();
  const insert = db.prepare(`INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
    VALUES (?, ?, ?, ?, 'x', ?)`);
  TEXTS.forEach((text, index) => {
    insert.run(index % 2 === 0 ? 1 : 2, index % 2 === 0 ? 'c1' : 'c2', index + 1, text, 1000 + index * 100);
  });
  // Reset to an unindexed state so the same data is searched before and after the build.
  db.run('UPDATE user_prompts_trigram_state SET indexed_through = 0, merged = 0');
  db.run("INSERT INTO user_prompts_trigram(user_prompts_trigram) VALUES('delete-all')");
});

afterEach(() => {
  store.close();
});

describe('searchUserPrompts with the trigram index', () => {
  it('returns the same ids as the LIKE scan for every query once the index is built', async () => {
    const likeResults = QUERIES.map(query => ids(query));
    await buildPromptTrigramIndexInBoundedSteps(db, { rowsPerStep: 3, pauseMs: 0 });
    const indexedResults = QUERIES.map(query => ids(query));
    expect(indexedResults).toEqual(likeResults);
    expect(likeResults.some(result => result.length > 0)).toBe(true);
  });

  it('uses MATCH for 3+ code points only, and LIKE alone while the index is incomplete', async () => {
    const statements: string[] = [];
    const original = db.prepare.bind(db);
    (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      statements.push(sql);
      return original(sql);
    };

    ids('auth');
    expect(statements.some(sql => sql.includes('MATCH'))).toBe(false);

    await buildPromptTrigramIndexInBoundedSteps(db, { pauseMs: 0 });
    statements.length = 0;
    ids('ab');
    ids('🎉');
    expect(statements.some(sql => sql.includes('MATCH'))).toBe(false);
    ids('abc');
    expect(statements.some(sql => sql.includes('MATCH'))).toBe(true);
  });

  it('still applies project and date filters on the indexed path', async () => {
    await buildPromptTrigramIndexInBoundedSteps(db, { pauseMs: 0 });
    const all = ids('auth');
    expect(all).toHaveLength(2);
    expect(ids('auth', { project: 'proj-a' })).toEqual([1]);
    expect(ids('auth', { dateRange: { start: 1050, end: 5000 } })).toEqual([2]);
  });

  it('quotes embedded double quotes in the phrase', () => {
    expect(toFtsPhrase('say "hi"')).toBe('"say ""hi"""');
  });

  describe('queries the index cannot serve', () => {
    function addPrompt(text: string): void {
      db.prepare(`INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
        VALUES (1, 'c1', 99, ?, 'x', 9000)`).run(text);
    }

    function matchStatements(run: () => void): number {
      const statements: string[] = [];
      const original = db.prepare.bind(db);
      (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
        statements.push(sql);
        return original(sql);
      };
      try {
        run();
      } finally {
        (db as unknown as { prepare: unknown }).prepare = original;
      }
      return statements.filter(sql => sql.includes('MATCH')).length;
    }

    it('answers a NUL query with the LIKE rows instead of an FTS5 error', async () => {
      addPrompt('before a\u0000bc after');
      const likeResult = ids('a\u0000bc');
      expect(likeResult.length).toBe(1);
      await buildPromptTrigramIndexInBoundedSteps(db, { pauseMs: 0 });
      let indexed: number[] = [];
      const matches = matchStatements(() => { indexed = ids('a\u0000bc'); });
      expect(matches).toBe(0);
      expect(indexed).toEqual(likeResult);
    });

    it('answers a lone-surrogate query with the LIKE rows and never reaches MATCH', async () => {
      for (const query of ['c\uD800d', '\uDC00ab', 'ab\uD83D', 'x\uD800\uD800y']) {
        addPrompt(`pre ${query} post`);
      }
      const queries = ['c\uD800d', '\uDC00ab', 'ab\uD83D', 'x\uD800\uD800y'];
      const likeResults = queries.map(query => ids(query));
      await buildPromptTrigramIndexInBoundedSteps(db, { pauseMs: 0 });
      let indexed: number[][] = [];
      const matches = matchStatements(() => { indexed = queries.map(query => ids(query)); });
      expect(matches).toBe(0);
      expect(indexed).toEqual(likeResults);
    });

    it('classifies which queries may use MATCH', () => {
      expect(canUseTrigramCandidates('abc')).toBe(true);
      expect(canUseTrigramCandidates('🎉🎉🎉')).toBe(true);
      expect(canUseTrigramCandidates('ab')).toBe(false);
      expect(canUseTrigramCandidates('a\u0000bc')).toBe(false);
      expect(canUseTrigramCandidates('c\uD800d')).toBe(false);
      expect(canUseTrigramCandidates('\uDC00abc')).toBe(false);
    });

    it('returns the LIKE rows for random strings with surrogates and NUL, and takes the MATCH path for safe ones', async () => {
      const alphabet = ['a', 'b', 'c', 'A', '%', '_', '"', '\u0000', '\uD800', '\uDC00', '🎉', 'é', '日', ' '];
      let seed = 12345;
      const next = (): number => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed;
      };
      const randomString = (max: number): string =>
        Array.from({ length: 1 + (next() % max) }, () => alphabet[next() % alphabet.length]).join('');
      const texts = Array.from({ length: 60 }, () => randomString(12));
      texts.forEach(addPrompt);
      const queries = [...texts.map(text => text.slice(next() % 3, 3 + (next() % 4))), ...Array.from({ length: 40 }, () => randomString(5))];
      const likeResults = queries.map(query => ids(query));
      await buildPromptTrigramIndexInBoundedSteps(db, { pauseMs: 0 });
      let indexed: number[][] = [];
      const matches = matchStatements(() => { indexed = queries.map(query => ids(query)); });
      expect(indexed).toEqual(likeResults);
      expect(matches).toBe(queries.filter(canUseTrigramCandidates).length);
      expect(matches).toBeGreaterThan(0);
      expect(likeResults.some(result => result.length > 0)).toBe(true);
    });
  });
});
