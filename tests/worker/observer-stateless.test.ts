import { afterAll, afterEach, describe, expect, it, mock, spyOn } from 'bun:test';

// CLAUDE_MEM_OBSERVER_STATELESS: each HTTP-provider observer batch is one
// independent request. These drive the real OpenAICompatProvider against a
// loopback Bun.serve on port 0 and read the request bodies it received.

// bun's mock.module is process-global and sticky; snapshot and restore it.
const actualContextGenerator = { ...(await import('../../src/services/context-generator.js')) };
let contextCalls = 0;
mock.module('../../src/services/context-generator.js', () => ({
  ...actualContextGenerator,
  generateContext: async () => {
    contextCalls++;
    return '';
  },
}));
afterAll(() => {
  mock.module('../../src/services/context-generator.js', () => actualContextGenerator);
});

const { OpenAICompatProvider, resolveOpenAICompatConfig } = await import('../../src/services/worker/OpenAICompatProvider.js');
const { GeminiProvider } = await import('../../src/services/worker/GeminiProvider.js');
const { SessionManager } = await import('../../src/services/worker/SessionManager.js');
const { SessionStore } = await import('../../src/services/sqlite/SessionStore.js');
const { ModeManager } = await import('../../src/services/domain/ModeManager.js');
const { SettingsDefaultsManager } = await import('../../src/shared/SettingsDefaultsManager.js');
const { logger } = await import('../../src/utils/logger.js');
const { buildStatelessSystemPrompt, STATELESS_RECENT_NOTE_TITLES, STATELESS_LAST_ASSISTANT_MAX_CHARS } =
  await import('../../src/sdk/prompts.js');

type Message = { role: string; content: string };
type SessionStoreInstance = InstanceType<typeof SessionStore>;

const stores: SessionStoreInstance[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
const originalLoad = SettingsDefaultsManager.loadFromFile;
afterEach(() => {
  SettingsDefaultsManager.loadFromFile = originalLoad;
  mock.restore();
  for (const server of servers.splice(0)) server.stop(true);
  for (const store of stores.splice(0)) store.close();
});

const SUMMARY_XML = `<summary><request>r</request><investigated>i</investigated><learned>l</learned>
  <completed>c</completed><next_steps>n</next_steps><notes>x</notes></summary>`;

function observationXml(title: string): string {
  return `<observation><type>discovery</type><title>${title}</title><subtitle>sub ${title}</subtitle>
    <narrative>Finding ${title}</narrative><facts><fact>Fact ${title}</fact></facts>
    <concepts><concept>how-it-works</concept></concepts></observation>`;
}

/** Answers every request with one observation titled after its batch event, or a summary. */
function serve(bodies: Array<{ messages: Message[] }>) {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    const body = await request.json() as { messages: Message[] };
    bodies.push(body);
    const last = body.messages.at(-1)!.content;
    const event = last.match(/batch-event-(\d+)/)?.[1];
    const content = last.includes('MODE SWITCH: PROGRESS SUMMARY') ? SUMMARY_XML : observationXml(`zq-title-${event ?? 'x'}`);
    return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
  } });
  servers.push(server);
  return server;
}

function harness(overrides: Record<string, string> = {}) {
  ModeManager.getInstance().loadMode('code');
  const mode = ModeManager.getInstance().getActiveMode();
  const settings: Record<string, string> = { ...SettingsDefaultsManager.getAllDefaults(),
    CLAUDE_MEM_PROVIDER: 'openai-compatible', CLAUDE_MEM_OPENAI_COMPAT_MODEL: 'stateless-fixture',
    CLAUDE_MEM_OPENAI_COMPAT_PRESET: 'custom', CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: 'http://127.0.0.1:1/v1',
    CLAUDE_MEM_OPENAI_COMPAT_API_KEY: '', CLAUDE_MEM_TIER_ROUTING_ENABLED: 'false',
    CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: 'false', CLAUDE_MEM_OPENAI_COMPAT_OBSERVATION_BATCH_SIZE: '1', ...overrides };
  SettingsDefaultsManager.loadFromFile = (() => settings) as typeof originalLoad;
  const bodies: Array<{ messages: Message[] }> = [];
  settings.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL = `http://127.0.0.1:${serve(bodies).port}/v1`;
  const store = new SessionStore(':memory:');
  stores.push(store);
  const manager = new SessionManager(null as any);
  const db = { getSessionStore: () => store, getChromaSync: () => null, getCloudSync: () => null };
  const provider: any = new OpenAICompatProvider(db as any, manager);
  provider.conversationMaxChars = () => 1_000_000;
  provider.resolveContextWindow = async () => 131_072;

  const addSession = (name: string, userPrompt: string) => {
    const sessionDbId = store.createSDKSession(`content-${name}`, 'shared-project', userPrompt);
    store.ensureMemorySessionIdRegistered(sessionDbId, `memory-${name}`);
    const session: any = { sessionDbId, contentSessionId: `content-${name}`, memorySessionId: `memory-${name}`,
      project: 'shared-project', platformSource: 'claude', userPrompt, abortController: new AbortController(),
      claimedMessageIds: [], earliestPendingTimestamp: null, conversationHistory: [], lastPromptNumber: 1,
      cumulativeInputTokens: 0, cumulativeOutputTokens: 0, observerContextWindowTokens: 131_072 };
    (manager as any).sessions.set(sessionDbId, session);
    return session;
  };
  const session = addSession('a', 'inspect the files');
  const config = () => resolveOpenAICompatConfig('unused');
  const event = (n: number, extra: Record<string, unknown> = {}) => ({ type: 'observation', tool_name: 'Read',
    tool_input: { file_path: `src/file-${n}.ts` }, tool_response: `batch-event-${n}`, prompt_number: 1, cwd: '/p', ...extra });
  /** Drives startSession over a fixed list of messages; `between` runs before each one. */
  const run = (target: any, messages: unknown[], between: (index: number) => void = () => {}) => {
    (manager as any).getMessageIterator = async function* () {
      for (let i = 0; i < messages.length; i++) {
        between(i);
        yield messages[i];
      }
    };
    return provider.startSession(target);
  };
  const addNote = (memoryId: string, title: string) => store.db.prepare(`
    INSERT INTO observations (memory_session_id, project, text, type, title, created_at, created_at_epoch)
    VALUES (?, 'shared-project', '', 'discovery', ?, '2026-01-01T00:00:00Z', 1)`).run(memoryId, title);
  return { settings, mode, bodies, store, manager, provider, session, addSession, config, event, run, addNote };
}

const system = (body: { messages: Message[] }) => body.messages[0];
const STATELESS_SYSTEM = () => buildStatelessSystemPrompt(ModeManager.getInstance().getActiveMode());

describe('CLAUDE_MEM_OBSERVER_STATELESS', () => {
  it('is off by default', () => {
    expect(SettingsDefaultsManager.getAllDefaults().CLAUDE_MEM_OBSERVER_STATELESS).toBe('false');
  });

  for (const explicit of [undefined, 'false']) {
    it(`off (${explicit ?? 'default'}): keeps the growing history, loads session context and never reads notes`, async () => {
      const h = harness(explicit === undefined ? {} : { CLAUDE_MEM_OBSERVER_STATELESS: explicit });
      const notes = spyOn(h.store, 'getRecentObservationNotes');
      contextCalls = 0;
      await h.run(h.session, [h.event(1), h.event(2)]);
      expect(contextCalls).toBe(1);
      expect(notes).not.toHaveBeenCalled();
      expect(h.session.observerStateless).toBe(false);
      expect(h.bodies).toHaveLength(2);
      expect(system(h.bodies[1]).role).toBe('system');
      expect(system(h.bodies[1]).content).not.toBe(STATELESS_SYSTEM());
      expect(h.bodies[1].messages.slice(1).map(m => m.role)).toEqual(['user', 'assistant', 'user']);
      expect(h.bodies[1].messages[1].content).toContain('batch-event-1');
      expect(h.bodies[1].messages[3].content).toContain('batch-event-2');
    });
  }

  it('on: every request is exactly [system block, one user message] with no earlier turn', async () => {
    const h = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true' });
    contextCalls = 0;
    await h.run(h.session, [h.event(1), h.event(2), h.event(3)]);
    expect(contextCalls).toBe(0);
    expect(h.session.observerStateless).toBe(true);
    expect(h.bodies).toHaveLength(3);
    for (const body of h.bodies) {
      expect(body.messages).toHaveLength(2);
      expect(body.messages[0]).toEqual({ role: 'system', content: STATELESS_SYSTEM() });
      expect(body.messages[1].role).toBe('user');
      expect(body.messages[1].content).toContain('<user_request>inspect the files</user_request>');
    }
    const [, second] = h.bodies;
    expect(second.messages[1].content).toContain('batch-event-2');
    expect(second.messages[1].content).not.toContain('batch-event-1');
    expect(second.messages[1].content).not.toContain('Finding zq-title-1');
    // What was stored for batch 1 is carried as a title only.
    expect(second.messages[1].content).toContain('- zq-title-1');
  });

  it('on: the system block is byte-identical across requests and across two sessions', async () => {
    const h = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true' });
    const other = h.addSession('b', 'a different request');
    await h.run(h.session, [h.event(1), h.event(2)]);
    await h.run(other, [h.event(3)]);
    expect(new Set(h.bodies.map(body => system(body).content)).size).toBe(1);
  });

  it('on: never recycles, however small the budget', async () => {
    const h = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true' });
    h.provider.conversationMaxChars = () => 1;
    const reset = spyOn(h.manager, 'resetProcessingToPending');
    await h.run(h.session, [h.event(1), h.event(2)]);
    expect(h.bodies).toHaveLength(2);
    expect(reset).not.toHaveBeenCalled();
    expect(h.session.consecutiveContextOverflows ?? 0).toBe(0);
    expect(h.session.abortReason ?? '').not.toContain('overflow');
  });

  it('on: carries the last titles of this session only', async () => {
    const h = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true' });
    const other = h.addSession('b', 'other request');
    for (let i = 0; i < STATELESS_RECENT_NOTE_TITLES + 2; i++) h.addNote('memory-a', `a-title-${i}`);
    h.addNote('memory-b', 'b-only-title');
    await h.run(h.session, [h.event(1)]);
    const sent = h.bodies[0].messages[1].content;
    const titles = [...sent.matchAll(/^- (a-title-\d+)$/gm)].map(match => match[1]);
    expect(titles).toEqual(Array.from({ length: STATELESS_RECENT_NOTE_TITLES }, (_, i) => `a-title-${i + 2}`));
    expect(sent).not.toContain('b-only-title');
    await h.run(other, [h.event(2)]);
    expect(h.bodies[1].messages[1].content).toContain('- b-only-title');
    expect(h.bodies[1].messages[1].content).not.toContain('a-title-');
  });

  it('on: sends the batch without titles when reading notes fails', async () => {
    const h = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true' });
    spyOn(h.store, 'getRecentObservationNotes').mockImplementation(() => { throw new Error('store closed'); });
    await h.run(h.session, [h.event(1)]);
    expect(h.bodies).toHaveLength(1);
    expect(h.bodies[0].messages[1].content).toContain('batch-event-1');
    expect(h.bodies[0].messages[1].content).not.toContain('<recorded_notes>');
  });

  it('on: a summary is built from stored notes and a clamped last message, not the conversation', async () => {
    const h = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true' });
    await h.run(h.session, [h.event(1), { type: 'summarize', last_assistant_message: 'm'.repeat(5_000), prompt_number: 1 }]);
    expect(h.bodies).toHaveLength(2);
    const summary = h.bodies[1].messages[1].content;
    expect(h.bodies[1].messages).toHaveLength(2);
    expect(summary).toContain('MODE SWITCH: PROGRESS SUMMARY');
    expect(summary).toContain('<session_notes>');
    expect(summary).toContain('- zq-title-1 - sub zq-title-1');
    expect(summary).toContain(`${'m'.repeat(STATELESS_LAST_ASSISTANT_MAX_CHARS)}\n[clamped: ${5_000 - STATELESS_LAST_ASSISTANT_MAX_CHARS} more chars]`);
    expect(summary).not.toContain('batch-event-1');
    const stored = h.store.db.prepare('SELECT COUNT(*) AS count FROM session_summaries').get() as { count: number };
    expect(stored.count).toBe(1);
  });

  it('on with CLAUDE_MEM_OBSERVE_BARE_PROMPTS=true: sends no init request at all', async () => {
    const stateless = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true', CLAUDE_MEM_OBSERVE_BARE_PROMPTS: 'true' });
    await stateless.run(stateless.session, []);
    expect(stateless.bodies).toHaveLength(0);
    // Control: the same setting still sends the init request when stateless is off.
    const stateful = harness({ CLAUDE_MEM_OBSERVE_BARE_PROMPTS: 'true' });
    await stateful.run(stateful.session, []);
    expect(stateful.bodies).toHaveLength(1);
  });

  it('is latched per generation: a mid-generation flip waits for the next startSession', async () => {
    const h = harness();
    await h.run(h.session, [h.event(1), h.event(2)], index => {
      if (index === 1) h.settings.CLAUDE_MEM_OBSERVER_STATELESS = 'true';
    });
    expect(h.bodies).toHaveLength(2);
    expect(h.bodies[1].messages.slice(1).map(m => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(h.session.observerStateless).toBe(false);
    await h.run(h.session, [h.event(3)]);
    expect(h.bodies[2].messages).toEqual([
      { role: 'system', content: STATELESS_SYSTEM() },
      { role: 'user', content: expect.stringContaining('batch-event-3') },
    ]);
  });

  it('keeps batch boundaries and per-item prompt numbers', async () => {
    const h = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true', CLAUDE_MEM_OPENAI_COMPAT_OBSERVATION_BATCH_SIZE: '4' });
    const buffer = h.manager.getMessageBuffer();
    for (const [n, prompt] of [[1, 1], [2, 1], [3, 2]] as const) {
      buffer.enqueue(h.session.sessionDbId, h.event(n, { prompt_number: prompt }), 1_700_000_000_000 + n);
    }
    const iterated: unknown[] = [];
    while (buffer.getPendingCount(h.session.sessionDbId) > 0) {
      const first = h.manager.claimNextObservation(h.session.sessionDbId, () => true)!;
      iterated.push(first);
      h.session.pendingAgentId = null;
      h.session.pendingAgentType = null;
      h.session.observerStateless = true;
      await h.provider.processObservationMessage(h.session, first, undefined, h.config(),
        first._originalTimestamp, first.cwd, h.mode);
    }
    expect(iterated).toHaveLength(2);
    const contents = h.bodies.map(body => body.messages[1].content);
    expect(contents[0]).toContain('batch-event-1');
    expect(contents[0]).toContain('batch-event-2');
    expect(contents[0]).not.toContain('batch-event-3');
    expect(contents[1]).toContain('batch-event-3');
    const rows = h.store.db.prepare('SELECT title, prompt_number FROM observations ORDER BY id').all() as Array<{ title: string; prompt_number: number }>;
    expect(rows.map(row => row.prompt_number)).toEqual([1, 2]);
  });
});

describe('stateless limitation warning when dedup is also on', () => {
  const LIMITATION = /omit notes that dedup merged into other sessions/;

  function limitationWarnings() {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    return () => warn.mock.calls.filter(call => LIMITATION.test(String(call[1]))).length;
  }

  it('both on: warns once per generation, not once per batch', async () => {
    const h = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true', CLAUDE_MEM_DEDUP_ENABLED: 'true' });
    const count = limitationWarnings();
    await h.run(h.session, [h.event(1), h.event(2), h.event(3)]);
    expect(h.bodies).toHaveLength(3);
    expect(count()).toBe(1);
    await h.run(h.session, [h.event(4)]);
    expect(count()).toBe(2);
  });

  for (const [label, overrides] of [
    ['stateless off, dedup on', { CLAUDE_MEM_OBSERVER_STATELESS: 'false', CLAUDE_MEM_DEDUP_ENABLED: 'true' }],
    ['stateless on, dedup off', { CLAUDE_MEM_OBSERVER_STATELESS: 'true', CLAUDE_MEM_DEDUP_ENABLED: 'false' }],
    ['both off', { CLAUDE_MEM_OBSERVER_STATELESS: 'false', CLAUDE_MEM_DEDUP_ENABLED: 'false' }],
  ] as const) {
    it(`${label}: does not warn, and the generation still runs`, async () => {
      const h = harness({ ...overrides });
      const count = limitationWarnings();
      await h.run(h.session, [h.event(1)]);
      expect(h.bodies).toHaveLength(1);
      expect(count()).toBe(0);
    });
  }

  it('dedup on: another session\'s notes are still never carried', async () => {
    const h = harness({ CLAUDE_MEM_OBSERVER_STATELESS: 'true', CLAUDE_MEM_DEDUP_ENABLED: 'true' });
    h.addNote('memory-a', 'a-unrelated-note');
    const b = h.addSession('b', 'second request');
    await h.run(b, [h.event(1)]);
    expect(h.bodies[0].messages[1].content).not.toContain('a-unrelated-note');
  });
});

describe('stateless request wiring on other HTTP providers', () => {
  it('Gemini anchors a stateless history as system block plus the one user turn', () => {
    const manager = new SessionManager(null as any);
    const provider = new GeminiProvider({} as any, manager) as any;
    const history = [
      { role: 'user', content: 'SYSTEM BLOCK <observed_from_primary_session><user_request>x</user_request></observed_from_primary_session>', framing: true, systemOnly: true },
      { role: 'user', content: 'the user turn' },
    ];
    expect(provider.anchorFraming(history)).toEqual({
      system: history[0].content,
      turns: [history[1]],
    });
  });
});
