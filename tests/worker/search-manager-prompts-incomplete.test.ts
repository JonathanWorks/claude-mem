import { describe, it, expect, mock } from 'bun:test';
import { SearchManager } from '../../src/services/worker/SearchManager.js';
import type { BoundedPromptSearch, BoundedPromptResult } from '../../src/services/worker/search/BoundedPromptSearch.js';

const NOTE = 'Prompt search incomplete';

function fakeGate(result: BoundedPromptResult) {
  const search = mock(async () => result);
  return { gate: { search, close: async () => undefined } as unknown as BoundedPromptSearch, search };
}

function sqlite() {
  return {
    searchObservations: mock(() => []),
    searchSessions: mock(() => []),
    searchUserPrompts: mock(() => []),
  };
}

function build(opts: { gate: BoundedPromptSearch; chroma?: 'empty' | 'fail' | null; sqlite?: ReturnType<typeof sqlite> }) {
  const db = opts.sqlite ?? sqlite();
  const chromaSync = opts.chroma == null ? null : {
    queryChroma: opts.chroma === 'fail'
      ? mock(() => Promise.reject(new Error('chroma down')))
      : mock(() => Promise.resolve({ ids: [], distances: [], metadatas: [] })),
  };
  const manager = new SearchManager(
    db as any,
    { getProjectReadKeys: (p: string[]) => p } as any,
    chromaSync as any,
    {} as any,
    {} as any,
    undefined,
    null,
    opts.gate
  );
  return { manager, db };
}

const INCOMPLETE: BoundedPromptResult = { prompts: [], incomplete: true, reason: 'deadline' };
const COMPLETE: BoundedPromptResult = { prompts: [], incomplete: false };

const paths = [
  { name: 'FTS path (no Chroma)', chroma: null },
  { name: 'Chroma empty -> hybrid/sqlite supplement', chroma: 'empty' as const },
  { name: 'Chroma failure -> keyword fallback', chroma: 'fail' as const },
];

describe('SearchManager promptsIncomplete', () => {
  for (const p of paths) {
    describe(p.name, () => {
      it('json: flags promptsIncomplete:true when the gate is incomplete', async () => {
        const { gate, search } = fakeGate(INCOMPLETE);
        const { manager, db } = build({ gate, chroma: p.chroma });
        const out = await manager.search({ query: 'rareterm', format: 'json' });
        expect(search).toHaveBeenCalled(); // execution witness: gate entered
        expect(db.searchUserPrompts).not.toHaveBeenCalled(); // main-thread scan never used
        expect(out.promptsIncomplete).toBe(true);
        expect(out.totalResults).toBe(0);
      });

      it('json: key is absent when the gate is complete', async () => {
        const { gate, search } = fakeGate(COMPLETE);
        const { manager } = build({ gate, chroma: p.chroma });
        const out = await manager.search({ query: 'rareterm', format: 'json' });
        expect(search).toHaveBeenCalled();
        expect('promptsIncomplete' in out).toBe(false);
      });

      it('text: shows the incomplete note, never a bare "No results found"', async () => {
        const { gate, search } = fakeGate(INCOMPLETE);
        const { manager } = build({ gate, chroma: p.chroma });
        const out = await manager.search({ query: 'rareterm' });
        expect(search).toHaveBeenCalled();
        const text = out.content[0].text as string;
        expect(text).toContain(NOTE);
        if (p.chroma !== 'fail') {
          expect(text).toContain('No results found');
        }
      });

      it('text: complete gate with 0 results has no note', async () => {
        const { gate } = fakeGate(COMPLETE);
        const { manager } = build({ gate, chroma: p.chroma });
        const out = await manager.search({ query: 'rareterm' });
        expect(out.content[0].text).not.toContain(NOTE);
      });
    });
  }

  it('text: chroma failure with 0 results keeps the failure message AND the incomplete note', async () => {
    const { gate, search } = fakeGate(INCOMPLETE);
    const { manager } = build({ gate, chroma: 'fail' });
    const out = await manager.search({ query: 'rareterm' });
    expect(search).toHaveBeenCalled();
    const text = out.content[0].text as string;
    expect(text).toContain(NOTE);
    expect(text).not.toContain('No results found');
  });

  it('text: note is appended to a non-empty result set', async () => {
    const prompt = {
      id: 1, content_session_id: 's', prompt_number: 1, prompt_text: 'hello rareterm',
      project: 'p', created_at: new Date().toISOString(), created_at_epoch: Date.now(),
    };
    const { gate } = fakeGate({ prompts: [prompt] as any, incomplete: true, reason: 'busy' });
    const { manager } = build({ gate, chroma: null });
    (manager as any).formatter = {
      formatSearchTableHeader: () => '|h|',
      formatUserPromptSearchRow: () => ({ row: '|row|', time: 't' }),
    };
    const out = await manager.search({ query: 'rareterm' });
    expect(out.content[0].text).toContain('|row|');
    expect(out.content[0].text).toContain(NOTE);
  });

  it('date-ordered Chroma merge path propagates the flag on its own', async () => {
    // First gate call (supplement) is complete; only the merge's keyword call is incomplete.
    const search = mock(async () => INCOMPLETE);
    search.mockImplementationOnce(async () => COMPLETE);
    const gate = { search, close: async () => undefined } as unknown as BoundedPromptSearch;
    const { manager } = build({ gate, chroma: 'empty' });
    const out = await manager.search({ query: 'rareterm', format: 'json', orderBy: 'date_desc' });
    expect(search.mock.calls.length).toBeGreaterThanOrEqual(2); // merge call entered
    expect(out.promptsIncomplete).toBe(true);
  });
});
