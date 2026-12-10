import { describe, it, expect, mock } from 'bun:test';
import { BoundedPromptSearch } from '../../../src/services/worker/search/BoundedPromptSearch.js';
import { SQLiteSearchStrategy } from '../../../src/services/worker/search/strategies/SQLiteSearchStrategy.js';
import { SearchOrchestrator } from '../../../src/services/worker/search/SearchOrchestrator.js';

const prompt = { id: 1, content_session_id: 's', prompt_number: 1, prompt_text: 'hit', created_at: '2025-01-01T00:00:00.000Z', created_at_epoch: 1 };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function gateOver(searchUserPrompts: (...a: any[]) => Promise<any[]>, deadlineMs = 50) {
  const close = mock(async () => {});
  return { gate: new BoundedPromptSearch({ searchUserPrompts, close } as any, deadlineMs), close };
}

describe('BoundedPromptSearch', () => {
  it('returns prompts from a fast reader without a flag', async () => {
    const { gate } = gateOver(async () => [prompt]);
    expect(await gate.search('q', {})).toEqual({ prompts: [prompt], incomplete: false });
    expect(gate.inFlight).toBe(false);
  });

  it('stops waiting at the deadline and flags it', async () => {
    const { gate } = gateOver(() => new Promise(() => {}));
    const start = Date.now();
    const result = await gate.search('q', {});
    expect(result).toEqual({ prompts: [], incomplete: true, reason: 'deadline' });
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('returns busy at once while a scan runs, without calling the reader again', async () => {
    let finish: (rows: any[]) => void = () => {};
    const reader = mock(() => new Promise<any[]>(resolve => { finish = resolve; }));
    const { gate } = gateOver(reader);
    await gate.search('q', {});
    const start = Date.now();
    expect(await gate.search('q2', {})).toEqual({ prompts: [], incomplete: true, reason: 'busy' });
    expect(Date.now() - start).toBeLessThan(30);
    expect(reader).toHaveBeenCalledTimes(1);
    finish([prompt]);
    await sleep(5);
  });

  it('allows the next scan once the late scan settles, dropping its result', async () => {
    let finish: (rows: any[]) => void = () => {};
    const reader = mock()
      .mockImplementationOnce(() => new Promise<any[]>(resolve => { finish = resolve; }))
      .mockImplementation(async () => [prompt]);
    const { gate } = gateOver(reader);
    await gate.search('q', {});
    expect(gate.inFlight).toBe(true);
    finish([prompt]);
    await sleep(5);
    expect(gate.inFlight).toBe(false);
    expect(await gate.search('q', {})).toEqual({ prompts: [prompt], incomplete: false });
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('reports a rejecting reader as incomplete without throwing', async () => {
    const { gate } = gateOver(async () => { throw new Error('queue full'); });
    expect(await gate.search('q', {})).toEqual({ prompts: [], incomplete: true, reason: 'error' });
    expect(gate.inFlight).toBe(false);
  });

  it('reports a synchronously throwing reader as incomplete and resets', async () => {
    const { gate } = gateOver((() => { throw new Error('closed'); }) as any);
    expect((await gate.search('q', {})).reason).toBe('error');
    expect(gate.inFlight).toBe(false);
  });

  it('close delegates to the reader', async () => {
    const { gate, close } = gateOver(async () => []);
    await gate.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('SQLiteSearchStrategy prompt scan off the main thread', () => {
  const busyLoop = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* block */ } };
  const sessionSearch = (prompts: () => any[]) => ({
    searchObservations: () => [{ id: 9 }],
    searchSessions: () => [{ id: 8 }],
    searchUserPrompts: prompts,
  }) as any;

  async function ticksDuring(run: () => Promise<any>) {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    const result = await run();
    clearInterval(timer);
    return { ticks, result };
  }

  it('control: the synchronous path starves the event loop', async () => {
    const strategy = new SQLiteSearchStrategy(sessionSearch(() => { busyLoop(300); return [prompt]; }));
    const { ticks } = await ticksDuring(() => strategy.search({ query: 'rare' } as any));
    expect(ticks).toBe(0);
  });

  it('gated path keeps the loop responsive and flags incomplete prompts', async () => {
    const { gate } = gateOver(() => sleep(300).then(() => [prompt]), 50);
    const strategy = new SQLiteSearchStrategy(sessionSearch(() => { throw new Error('main thread used'); }), gate);
    const { ticks, result } = await ticksDuring(() => strategy.search({ query: 'rare' } as any));
    expect(ticks).toBeGreaterThan(2);
    expect(result.promptsIncomplete).toBe(true);
    expect(result.results.prompts).toEqual([]);
    expect(result.results.observations).toHaveLength(1);
    expect(result.results.sessions).toHaveLength(1);
    await sleep(300);
  });

  it('keeps the filter-only path synchronous and unflagged', async () => {
    const reader = mock(async () => [prompt]);
    const gate = new BoundedPromptSearch({ searchUserPrompts: reader } as any, 50);
    const strategy = new SQLiteSearchStrategy(sessionSearch(() => [prompt]), gate);
    const result = await strategy.search({ project: 'p' } as any);
    expect(reader).not.toHaveBeenCalled();
    expect(result.promptsIncomplete).toBeUndefined();
    expect(result.results.prompts).toEqual([prompt]);
  });

  it('does not call the gate for observation-only searches', async () => {
    const reader = mock(async () => [prompt]);
    const gate = new BoundedPromptSearch({ searchUserPrompts: reader } as any, 50);
    const strategy = new SQLiteSearchStrategy(sessionSearch(() => []), gate);
    const result = await strategy.search({ query: 'q', searchType: 'observations' } as any);
    expect(reader).not.toHaveBeenCalled();
    expect(result.promptsIncomplete).toBeUndefined();
  });

  it('propagates the flag through the orchestrator no-Chroma path and the Chroma supplement', async () => {
    const { gate } = gateOver(() => new Promise(() => {}), 20);
    const orchestrator = new SearchOrchestrator(sessionSearch(() => []), {} as any, null, undefined, gate);
    expect((await orchestrator.search({ query: 'q' })).promptsIncomplete).toBe(true);

    const empty = { results: { observations: [], sessions: [], prompts: [] }, usedChroma: true, strategy: 'chroma' as const };
    const all = await orchestrator.supplementEmptyCategories({ query: 'q' } as any, empty as any);
    expect(all.promptsIncomplete).toBe(true);

    const partial = { ...empty, results: { observations: [{ id: 1, created_at_epoch: 1 }], sessions: [], prompts: [] } };
    const mixed = await orchestrator.supplementEmptyCategories({ query: 'q' } as any, partial as any);
    expect(mixed.strategy).toBe('hybrid');
    expect(mixed.promptsIncomplete).toBe(true);
  });
});
