import { afterAll, afterEach, describe, expect, it, mock, setSystemTime } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Golden test for "CLAUDE_MEM_OBSERVER_STATELESS off is byte-identical to the
// base code". It drives the real OpenAICompatProvider against a loopback
// Bun.serve and compares the RAW request bodies it sent, as strings, with the
// bodies in fixtures/observer-off-path-bodies.json.
//
// HOW THE FIXTURE WAS PRODUCED: this very file was run against the BASE
// sources, origin/pwm 59c263d1 (before CLAUDE_MEM_OBSERVER_STATELESS existed),
// extracted with `git archive 59c263d1` into a scratch directory (not a git
// worktree) with this repo's node_modules linked in:
//
//   cd <scratch>/golden-base && GOLDEN_RECORD=<path to the fixture> \
//     bun test tests/worker/observer-off-path-golden.test.ts
//
// In record mode the test writes what the base sent instead of comparing. It
// must never be run in record mode against these sources: that would make the
// fixture a copy of the code under test.

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'observer-off-path-bodies.json');
const RECORD_PATH = process.env.GOLDEN_RECORD;

// bun's mock.module is process-global and sticky; snapshot and restore it.
const actualContextGenerator = { ...(await import('../../src/services/context-generator.js')) };
mock.module('../../src/services/context-generator.js', () => ({
  ...actualContextGenerator,
  generateContext: async () => '',
}));
afterAll(() => {
  mock.module('../../src/services/context-generator.js', () => actualContextGenerator);
});

const { OpenAICompatProvider, resolveOpenAICompatConfig } = await import('../../src/services/worker/OpenAICompatProvider.js');
const { SessionManager } = await import('../../src/services/worker/SessionManager.js');
const { SessionStore } = await import('../../src/services/sqlite/SessionStore.js');
const { ModeManager } = await import('../../src/services/domain/ModeManager.js');
const { SettingsDefaultsManager } = await import('../../src/shared/SettingsDefaultsManager.js');

type SessionStoreInstance = InstanceType<typeof SessionStore>;

const stores: SessionStoreInstance[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
const originalLoad = SettingsDefaultsManager.loadFromFile;
afterEach(() => {
  setSystemTime();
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

/** Fixed events: one init turn (when bare prompts are on), three observation batches, one summary. */
const EVENTS = [1, 2, 3].map(n => ({
  type: 'observation', tool_name: 'Read', tool_input: { file_path: `src/file-${n}.ts` },
  tool_response: `batch-event-${n}`, prompt_number: 1, cwd: '/project', _originalTimestamp: 1_700_000_000_000 + n,
}));
const SUMMARY_EVENT = { type: 'summarize', last_assistant_message: 'The files were read and explained.', prompt_number: 1 };

/** Sends the fixed conversation and returns every raw request body the provider produced. */
async function captureBodies(settingOverrides: Record<string, string>, unsetStateless: boolean): Promise<string[]> {
  // The prompts carry the current date and each tool use's timestamp.
  setSystemTime(new Date('2026-01-15T12:00:00.000Z'));
  ModeManager.getInstance().loadMode('code');
  const settings: Record<string, string> = { ...SettingsDefaultsManager.getAllDefaults(),
    CLAUDE_MEM_PROVIDER: 'openai-compatible', CLAUDE_MEM_OPENAI_COMPAT_MODEL: 'golden-fixture',
    CLAUDE_MEM_OPENAI_COMPAT_PRESET: 'custom', CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: 'http://127.0.0.1:1/v1',
    CLAUDE_MEM_OPENAI_COMPAT_API_KEY: '', CLAUDE_MEM_TIER_ROUTING_ENABLED: 'false',
    CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: 'false', CLAUDE_MEM_OPENAI_COMPAT_OBSERVATION_BATCH_SIZE: '1', ...settingOverrides };
  // The base has no such key: "unset" means the key is absent, not 'false'.
  if (unsetStateless) delete settings.CLAUDE_MEM_OBSERVER_STATELESS;
  SettingsDefaultsManager.loadFromFile = (() => settings) as typeof originalLoad;

  const bodies: string[] = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    const raw = await request.text();
    bodies.push(raw);
    const last = (JSON.parse(raw) as { messages: Array<{ content: string }> }).messages.at(-1)!.content;
    const event = last.match(/batch-event-(\d+)/)?.[1];
    const content = last.includes('MODE SWITCH: PROGRESS SUMMARY') ? SUMMARY_XML : observationXml(`golden-title-${event ?? 'init'}`);
    return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
  } });
  servers.push(server);
  settings.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL = `http://127.0.0.1:${server.port}/v1`;

  const store = new SessionStore(':memory:');
  stores.push(store);
  const manager = new SessionManager(null as any);
  const db = { getSessionStore: () => store, getChromaSync: () => null, getCloudSync: () => null };
  const provider: any = new OpenAICompatProvider(db as any, manager);
  provider.conversationMaxChars = () => 1_000_000;
  provider.resolveContextWindow = async () => 131_072;

  const sessionDbId = store.createSDKSession('content-golden', 'golden-project', 'inspect the files');
  store.ensureMemorySessionIdRegistered(sessionDbId, 'memory-golden');
  const session: any = { sessionDbId, contentSessionId: 'content-golden', memorySessionId: 'memory-golden',
    project: 'golden-project', platformSource: 'claude', userPrompt: 'inspect the files', abortController: new AbortController(),
    claimedMessageIds: [], earliestPendingTimestamp: null, conversationHistory: [], lastPromptNumber: 1,
    cumulativeInputTokens: 0, cumulativeOutputTokens: 0, observerContextWindowTokens: 131_072 };
  (manager as any).sessions.set(sessionDbId, session);
  resolveOpenAICompatConfig('unused');

  (manager as any).getMessageIterator = async function* () {
    for (const message of [...EVENTS, SUMMARY_EVENT]) yield message;
  };
  await provider.startSession(session);
  return bodies;
}

const SCENARIOS: Array<{ name: string; settings: Record<string, string>; requests: number }> = [
  // The init prompt is its own request, then three batches and a summary.
  { name: 'bare-prompts', settings: { CLAUDE_MEM_OBSERVE_BARE_PROMPTS: 'true' }, requests: 5 },
  // The init prompt rides on the first batch.
  { name: 'default', settings: {}, requests: 4 },
];

describe('observer requests with CLAUDE_MEM_OBSERVER_STATELESS off', () => {
  if (RECORD_PATH) {
    it('RECORD MODE: writes the bodies this source tree sends', async () => {
      const recorded: Record<string, string[]> = {};
      for (const scenario of SCENARIOS) recorded[scenario.name] = await captureBodies(scenario.settings, true);
      writeFileSync(RECORD_PATH, `${JSON.stringify({
        producedBy: 'this test file, run in record mode against origin/pwm 59c263d1 (git archive, scratch copy)',
        scenarios: recorded,
      }, null, 2)}\n`);
    });
    return;
  }

  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as { scenarios: Record<string, string[]> };
  for (const scenario of SCENARIOS) {
    for (const [label, unset] of [['unset', true], ['false', false]] as const) {
      it(`${scenario.name}, setting ${label}: every request body equals the base body byte for byte`, async () => {
        expect(existsSync(FIXTURE_PATH)).toBe(true);
        const settings = unset ? scenario.settings : { ...scenario.settings, CLAUDE_MEM_OBSERVER_STATELESS: 'false' };
        const bodies = await captureBodies(settings, unset);
        const expected = fixture.scenarios[scenario.name];
        expect(expected).toHaveLength(scenario.requests);
        expect(bodies).toHaveLength(scenario.requests);
        for (let i = 0; i < expected.length; i++) expect(bodies[i]).toBe(expected[i]);
      });
    }
  }
});
