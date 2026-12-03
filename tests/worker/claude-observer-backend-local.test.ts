import { describe, it, expect, beforeEach, afterEach, afterAll, mock, spyOn } from 'bun:test';
import codeMode from '../../plugin/modes/code.json';
import type { ActiveSession } from '../../src/services/worker-types.js';
import { SettingsDefaultsManager } from '../../src/shared/SettingsDefaultsManager.js';

/**
 * startSession decides once per generation whether the observer runs on local
 * hardware (session.observerBackendLocal), from the resolved model id and the
 * ANTHROPIC_BASE_URL of the isolated env. The batch tests set the flag by hand;
 * these drive startSession itself, so removing the assignment fails them.
 *
 * bun's mock.module is process-global and sticky: snapshot each real module
 * and restore it in afterAll so these stubs never leak into later suites.
 */
const actualAgentSdk = { ...(await import('@anthropic-ai/claude-agent-sdk')) };
const actualFindClaude = { ...(await import('../../src/shared/find-claude-executable.js')) };
const actualEnvManager = { ...(await import('../../src/shared/EnvManager.js')) };
const actualProcessRegistry = { ...(await import('../../src/supervisor/process-registry.js')) };
const actualModeManager = { ...(await import('../../src/services/domain/ModeManager.js')) };

let isolatedEnv: Record<string, string> = {};
let queryEntered = 0;

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...actualAgentSdk,
  query: () => (async function* () {
    queryEntered++;
    throw new Error('stop after the backend was classified');
  })(),
}));
mock.module('../../src/shared/find-claude-executable.js', () => ({
  ...actualFindClaude,
  findClaudeExecutable: () => '/mock/claude',
}));
mock.module('../../src/shared/EnvManager.js', () => ({
  ...actualEnvManager,
  buildIsolatedEnvWithFreshOAuth: async () => ({ PATH: process.env.PATH ?? '', ...isolatedEnv }),
  getAuthMethodDescription: () => 'test-auth',
}));
mock.module('../../src/supervisor/process-registry.js', () => ({
  ...actualProcessRegistry,
  waitForSlot: async () => ({ release: () => {} }),
  createSdkSpawnFactory: () => () => {
    throw new Error('spawn factory must not run in this test');
  },
  getSdkProcessForSession: () => undefined,
  ensureSdkProcessExit: async () => {},
}));
mock.module('../../src/services/domain/ModeManager.js', () => ({
  ...actualModeManager,
  ModeManager: {
    getInstance: () => ({
      getActiveMode: () => ({
        name: 'code',
        prompts: codeMode.prompts,
        observation_types: [{ id: 'discovery' }],
        observation_concepts: [],
      }),
    }),
  },
}));

afterAll(() => {
  mock.module('../../src/services/domain/ModeManager.js', () => actualModeManager);
  mock.module('@anthropic-ai/claude-agent-sdk', () => actualAgentSdk);
  mock.module('../../src/shared/find-claude-executable.js', () => actualFindClaude);
  mock.module('../../src/shared/EnvManager.js', () => actualEnvManager);
  mock.module('../../src/supervisor/process-registry.js', () => actualProcessRegistry);
});

const { ClaudeProvider } = await import('../../src/services/worker/ClaudeProvider.js');

function createSession(overrides: Partial<ActiveSession> = {}): ActiveSession {
  return {
    sessionDbId: 7789,
    contentSessionId: 'content-7789',
    memorySessionId: null,
    project: 'observer-project',
    platformSource: 'claude',
    userPrompt: 'run the project',
    abortController: new AbortController(),
    generatorPromise: null,
    lastPromptNumber: 1,
    startTime: Date.now(),
    cumulativeInputTokens: 0,
    cumulativeOutputTokens: 0,
    earliestPendingTimestamp: null,
    claimedMessageIds: [],
    conversationHistory: [],
    currentProvider: null,
    consecutiveRestarts: 0,
    consecutiveInvalidOutputs: 0,
    lastGeneratorActivity: Date.now(),
    ...overrides,
  } as ActiveSession;
}

function createProvider() {
  const sessionManager = {
    getMessageIterator: async function* () {},
    resetProcessingToPending: async () => 0,
    confirmClaimedMessages: async () => 0,
  };
  const dbManager = { getSessionStore: () => ({ ensureMemorySessionIdRegistered: () => {} }) };
  return new ClaudeProvider(dbManager as never, sessionManager as never);
}

async function classify(session: ActiveSession): Promise<boolean | undefined> {
  await createProvider().startSession(session).catch(() => undefined);
  return session.observerBackendLocal;
}

describe('startSession classifies the observer backend', () => {
  let settingsSpy: ReturnType<typeof spyOn>;
  const withSettings = (overrides: Record<string, string>) => {
    const settings = { ...SettingsDefaultsManager.getAllDefaults(), ...overrides };
    settingsSpy.mockImplementation((() => settings) as never);
  };

  beforeEach(() => {
    isolatedEnv = {};
    queryEntered = 0;
    settingsSpy = spyOn(SettingsDefaultsManager, 'loadFromFile');
    withSettings({});
  });
  afterEach(() => settingsSpy.mockRestore());

  it('is local for a local/ model, whatever the base URL', async () => {
    isolatedEnv = { ANTHROPIC_BASE_URL: 'https://router.example.com' };
    expect(await classify(createSession({ modelOverride: 'local/memory' }))).toBe(true);
    expect(queryEntered).toBe(1);
  });

  it('is local for a model on a local endpoint', async () => {
    isolatedEnv = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8002' };
    expect(await classify(createSession({ modelOverride: 'claude-sonnet-test' }))).toBe(true);
  });

  it('is local when a tier alias resolves to a local/ model', async () => {
    withSettings({ CLAUDE_MEM_MODEL: '$TIER:fast', CLAUDE_MEM_TIER_FAST_MODEL: 'local/memory' });
    expect(await classify(createSession())).toBe(true);
    expect(queryEntered).toBe(1);
  });

  it('is hosted for a hosted model and URL', async () => {
    isolatedEnv = { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' };
    expect(await classify(createSession({ modelOverride: 'claude-sonnet-test' }))).toBe(false);
  });

  it('is hosted when no base URL is set and the tier alias resolves to a hosted model', async () => {
    withSettings({ CLAUDE_MEM_MODEL: '$TIER:fast', CLAUDE_MEM_TIER_FAST_MODEL: 'haiku' });
    expect(await classify(createSession())).toBe(false);
  });
});
