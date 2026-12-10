// searchUserPrompts answers queries of three or more characters from the trigram index once it
// is complete. The index only narrows candidates: results must equal the LIKE scan's exactly,
// including for characters where trigram folding and LIKE folding differ.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { SessionSearch } from '../../src/services/sqlite/SessionSearch.js';
import { buildPromptTrigramIndexInBoundedSteps } from '../../src/services/infrastructure/PromptSearchIndex.js';

const PROMPTS = [
  'Fix the Strasse routing bug',
  'Stra\u00dfe with a sharp s',
  'Cours \u00c0 l\'\u00e9cole and ECOLE normale',
  'COURS \u00c9COLE capitals',
  'percent 100% done',
  'under_score and underXscore',
  'back\\slash path C:\\temp\\file',
  'she said "hello there" loudly',
  'emoji \ud83d\ude80 launch \ud83d\ude80 now',
  '  padded phrase  ',
  'ab',
  'MiXeD CaSe Needle',
  'another needle in the haystack',
];

const QUERIES = [
  'needle', 'NEEDLE', 'Strasse', 'strasse', '\u00dfe', 'Stra\u00dfe', 'ecole', 'ECOLE', '\u00e9cole', '\u00c9COLE', '\u00c0 l',
  '100%', '%', '_score', 'under_', 'underXs', 'back\\slash', '\\temp\\', '"hello', 'hello there"', '"',
  '\ud83d\ude80 launch', '\ud83d\ude80', ' padded', 'phrase  ', ' pa', 'abc', 'ab', 'a', 'xyz-not-present', 'the', ' ',
];

describe('searchUserPrompts with the trigram index', () => {
  let dir: string;
  let store: SessionStore;
  let search: SessionSearch;

  const seed = (): void => {
    const first = store.createSDKSession('content-a', 'project-a', 'x', undefined, 'claude');
    const second = store.createSDKSession('content-b', 'project-b', 'x', undefined, 'codex');
    PROMPTS.forEach((text, i) => {
      const sessionDbId = i % 2 === 0 ? first : second;
      const id = store.saveUserPrompt(i % 2 === 0 ? 'content-a' : 'content-b', i + 1, text, sessionDbId);
      store.db.run('UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?', [1_700_000_000_000 + (i % 4) * 1000, id]);
    });
  };

  const ids = (rows: Array<{ id: number }>): number[] => rows.map(row => row.id);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cmem-search-trigram-'));
    store = new SessionStore(join(dir, 'db.sqlite'), { syncOpsEnabled: false });
    seed();
    search = new SessionSearch(store.db);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns the same prompts through the index as through the LIKE scan, for every sample query and option set', async () => {
    const optionSets = [
      {},
      { orderBy: 'date_asc' as const },
      { limit: 2, offset: 1 },
      { project: 'project-a' },
      { platformSource: 'codex' },
      { dateRange: { start: 1_700_000_001_000, end: 1_700_000_002_000 } },
    ];
    const scanned = new Map<string, number[]>();
    for (const query of QUERIES) {
      for (const [index, options] of optionSets.entries()) {
        scanned.set(`${query}|${index}`, ids(search.searchUserPrompts(query, options)));
      }
    }

    await buildPromptTrigramIndexInBoundedSteps(store.db, { rowsPerStep: 3, pauseBetweenStepsMs: 0 });

    let nonEmpty = 0;
    for (const query of QUERIES) {
      for (const [index, options] of optionSets.entries()) {
        const viaIndex = ids(search.searchUserPrompts(query, options));
        expect(viaIndex).toEqual(scanned.get(`${query}|${index}`)!);
        if (viaIndex.length > 0) nonEmpty += 1;
      }
    }
    expect(nonEmpty).toBeGreaterThan(40);
  });

  it('uses the index for three or more characters and the scan for fewer', async () => {
    await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
    const planFor = (query: string): string => {
      const statements: string[] = [];
      const db = store.db;
      const originalPrepare = db.prepare.bind(db);
      (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
        statements.push(sql);
        return originalPrepare(sql);
      }) as typeof db.prepare;
      try {
        search.searchUserPrompts(query);
      } finally {
        (db as unknown as { prepare: typeof db.prepare }).prepare = originalPrepare;
      }
      return statements.join('\n');
    };
    expect(planFor('needle')).toContain('user_prompts_trigram');
    expect(planFor('\ud83d\ude80\ud83d\ude80\ud83d\ude80')).toContain('user_prompts_trigram');
    expect(planFor('ab')).not.toContain('user_prompts_trigram');
    expect(planFor('\ud83d\ude80\ud83d\ude80')).not.toContain('user_prompts_trigram');
  });

  it('starts from the index in the query plan', async () => {
    await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
    const plan = store.db.query(`EXPLAIN QUERY PLAN
      SELECT up.* FROM user_prompts_trigram CROSS JOIN user_prompts up ON up.id = user_prompts_trigram.rowid
      JOIN sdk_sessions s ON up.session_db_id = s.id
      WHERE up.prompt_text LIKE ? ESCAPE '\\' AND user_prompts_trigram MATCH ?
      ORDER BY up.created_at_epoch DESC, up.id DESC LIMIT 20 OFFSET 0`).all('%needle%', '"needle"') as Array<{ detail: string }>;
    expect(plan[0].detail).toContain('user_prompts_trigram');
  });

  it('falls back to the scan while the index is incomplete, and still finds rows written after the first build step', async () => {
    const before = ids(search.searchUserPrompts('needle'));
    expect(before.length).toBeGreaterThan(0);
    await buildPromptTrigramIndexInBoundedSteps(store.db, {
      rowsPerStep: 2,
      pauseBetweenStepsMs: 0,
      shouldStop: (() => { let calls = 0; return () => ++calls > 1; })(),
    });
    expect(ids(search.searchUserPrompts('needle'))).toEqual(before);
  });

  it('finds a prompt saved after the index completed', async () => {
    await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
    const sessionDbId = store.createSDKSession('content-c', 'project-c', 'x', undefined, 'claude');
    const id = store.saveUserPrompt('content-c', 1, 'brand new zebra prompt', sessionDbId);
    expect(ids(search.searchUserPrompts('zebra'))).toEqual([id]);
  });

  it('works on a read-only connection', async () => {
    await buildPromptTrigramIndexInBoundedSteps(store.db, { pauseBetweenStepsMs: 0 });
    const readOnly = new Database(join(dir, 'db.sqlite'), { readonly: true });
    try {
      const reader = new SessionSearch(readOnly, { readOnly: true });
      expect(ids(reader.searchUserPrompts('needle'))).toEqual(ids(search.searchUserPrompts('needle')));
      expect(ids(reader.searchUserPrompts('needle')).length).toBeGreaterThan(0);
    } finally {
      readOnly.close();
    }
  });
});
