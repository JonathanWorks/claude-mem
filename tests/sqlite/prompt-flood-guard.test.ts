import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import {
  PromptFloodGuard,
  FLOOD_WINDOW_MS,
  MAX_STORED_PROMPT_CHARS,
} from '../../src/services/sqlite/prompt-storage.js';

describe('import prompt cap', () => {
  let store: SessionStore;
  beforeEach(() => { store = new SessionStore(':memory:'); });
  afterEach(() => { store.close(); });

  function imported(text: string, n: number): string {
    store.importUserPrompt({
      content_session_id: 'imp', prompt_number: n, prompt_text: text,
      created_at: new Date(1000).toISOString(), created_at_epoch: 1000,
    });
    const row = store.db.prepare('SELECT prompt_text FROM user_prompts WHERE prompt_number = ?').get(n) as { prompt_text: string };
    return row.prompt_text;
  }

  it('caps a huge imported prompt with an ellipsis', () => {
    const stored = imported('x'.repeat(1_000_000), 1);
    expect(stored.length).toBe(MAX_STORED_PROMPT_CHARS);
    expect(stored.endsWith('…')).toBe(true);
  });

  it('leaves a short prompt unchanged', () => {
    expect(imported('hello world', 2)).toBe('hello world');
  });
});

describe('prompt flood detection', () => {
  let store: SessionStore;
  const base = 1_700_000_000_000;
  beforeEach(() => { store = new SessionStore(':memory:'); });
  afterEach(() => { store.close(); });

  function run(guard: PromptFloodGuard, sessions: string[], textFor: (i: number) => string, rows: number): Record<string, number> {
    const warns: Record<string, number> = {};
    for (const s of sessions) store.createSDKSession(s, 'p', 'init');
    for (let i = 0; i < rows; i++) {
      for (const s of sessions) {
        const now = base + i * 11_000;
        const text = textFor(i);
        store.saveUserPrompt(s, i + 1, text, undefined, undefined, undefined, now);
        const count = store.countRecentIdenticalPrompts(s, text, now - FLOOD_WINDOW_MS);
        if (guard.shouldWarn(s, text, count, now)) warns[s] = (warns[s] ?? 0) + 1;
      }
    }
    return warns;
  }

  it('warns exactly once at the 20th identical prompt', () => {
    expect(run(new PromptFloodGuard(), ['a'], () => 'same', 25)).toEqual({ a: 1 });
  });

  it('does not warn for distinct prompts', () => {
    expect(run(new PromptFloodGuard(), ['a'], (i) => `p${i}`, 25)).toEqual({});
  });

  it('keeps sessions independent', () => {
    expect(run(new PromptFloodGuard(), ['a', 'b'], () => 'same', 15)).toEqual({});
    expect(run(new PromptFloodGuard(), ['c', 'd'], () => 'same', 20)).toEqual({ c: 1, d: 1 });
  });

  it('ignores rows older than the window', () => {
    store.createSDKSession('old', 'p', 'init');
    for (let i = 0; i < 25; i++) store.saveUserPrompt('old', i + 1, 'same', undefined, undefined, undefined, base + i);
    expect(store.countRecentIdenticalPrompts('old', 'same', base + FLOOD_WINDOW_MS)).toBe(0);
  });

  it('re-arms after the window expires', () => {
    const g = new PromptFloodGuard();
    expect(g.shouldWarn('s', 't', 20, base)).toBe(true);
    expect(g.shouldWarn('s', 't', 21, base + 1000)).toBe(false);
    expect(g.shouldWarn('s', 't', 20, base + FLOOD_WINDOW_MS)).toBe(true);
  });
});
