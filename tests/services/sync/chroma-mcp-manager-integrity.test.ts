import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Capture real exports before mock.module mutates the live namespace, then
// re-register the snapshots in afterAll so these mocks do not leak into later
// test files (bun's mock.module is process-global; mock.restore() does NOT undo it).
import * as realSettingsDefaultsManager from '../../../src/shared/SettingsDefaultsManager.js';
import * as realPaths from '../../../src/shared/paths.js';
import * as realLogger from '../../../src/utils/logger.js';
import * as realSupervisor from '../../../src/supervisor/index.ts';
import * as realEnvSanitizer from '../../../src/supervisor/env-sanitizer.js';
import * as realKillProcessTree from '../../../src/shared/kill-process-tree.js';
import * as realPortReclaim from '../../../src/shared/port-reclaim.js';
import * as realSdkClientStdio from '@modelcontextprotocol/sdk/client/stdio.js';
import * as realSdkClientIndex from '@modelcontextprotocol/sdk/client/index.js';
const realSettingsSnapshot = { ...realSettingsDefaultsManager };
const realPathsSnapshot = { ...realPaths };
const realLoggerSnapshot = { ...realLogger };
const realSupervisorSnapshot = { ...realSupervisor };
const realEnvSanitizerSnapshot = { ...realEnvSanitizer };
const realKillProcessTreeSnapshot = { ...realKillProcessTree };
const realPortReclaimSnapshot = { ...realPortReclaim };
const realSdkClientStdioSnapshot = { ...realSdkClientStdio };
const realSdkClientIndexSnapshot = { ...realSdkClientIndex };
const realChildProcess = require('node:child_process');
const realProcessPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const originalPrewarmTimeout = process.env.CLAUDE_MEM_CHROMA_PREWARM_TIMEOUT_MS;
const originalUvCacheDir = process.env.UV_CACHE_DIR;
const tempRoots: string[] = [];
let mockedChromaDir = '';
let mockedCombinedCertPath = '';
let mockedSettings: Record<string, string> = {};

function resetMockedChromaPaths(): void {
  const root = mkdtempSync(path.join(os.tmpdir(), 'claude-mem-chroma-manager-'));
  tempRoots.push(root);
  mockedChromaDir = path.join(root, 'chroma');
  mockedCombinedCertPath = path.join(root, 'combined-certs.pem');
}

resetMockedChromaPaths();

// Singleton enforcement regression coverage for issue #2313.
//
// Hypothesis under test: prior to the fix, ChromaMcpManager could leak its
// chroma-mcp subprocess tree on every reconnect / transport error, accumulating
// 20+ instances per session on Linux because the MCP SDK's transport.close()
// only signals the direct child. The fix routes every "abandon current
// transport" path through disposeCurrentSubprocess(), which tree-kills via
// killProcessTree() before nulling the handles.

let transportCount = 0;
const transportInstances: Array<FakeTransport> = [];

let nextFakePid = 100_000;
let prewarmKillEmitsClose = true;
let transportCloseEmitsOnclose = false;
let transportKillEmitsOnclose = false;
let rejectPendingConnectOnTransportClose = false;
let pendingConnectReject: ((error: Error) => void) | null = null;

class FakeChildProcess extends EventEmitter {
  pid: number;
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    this.pid = nextFakePid++;
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    if (prewarmKillEmitsClose) {
      this.finish(null, typeof signal === 'string' ? signal : null);
    }
    return true;
  }
}

class FakeTransport {
  onclose: (() => void) | null = null;
  closed = false;
  // Mimic StdioClientTransport's internal `_process` field that the manager
  // pokes into via `(this.transport as unknown as { _process })._process`.
  _process: FakeChildProcess;

  constructor(readonly opts: { command: string; args: string[] }) {
    transportCount += 1;
    this._process = new FakeChildProcess();
    transportInstances.push(this);
  }

  get stderr(): PassThrough {
    return this._process.stderr;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (transportCloseEmitsOnclose) {
      this.onclose?.();
    }
    if (rejectPendingConnectOnTransportClose && pendingConnectReject) {
      const reject = pendingConnectReject;
      pendingConnectReject = null;
      queueMicrotask(() => reject(new Error('Connection closed')));
    }
  }
}

mock.module('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: FakeTransport,
}));

let connectImpl: (transport: FakeTransport) => Promise<void> = async () => {};
let callToolImpl: (
  request?: { name: string; arguments?: Record<string, unknown> },
  options?: { timeout?: number }
) => Promise<unknown> = async () => ({
  content: [{ type: 'text', text: '{}' }],
});

class FakeClient {
  closed = false;
  private pendingCallRejects = new Set<(error: Error) => void>();
  async connect(transport: FakeTransport): Promise<void> {
    // Like the SDK's Protocol.connect(): chain the existing close handler and
    // reject every in-flight request when the transport closes.
    const previousOnclose = transport.onclose;
    transport.onclose = () => {
      previousOnclose?.();
      const error = new McpError(ErrorCode.ConnectionClosed, 'Connection closed');
      for (const reject of this.pendingCallRejects) reject(error);
      this.pendingCallRejects.clear();
    };
    await connectImpl(transport);
  }
  async callTool(
    request?: { name: string; arguments?: Record<string, unknown> },
    _resultSchema?: unknown,
    options?: { timeout?: number }
  ): Promise<unknown> {
    return await new Promise((resolve, reject) => {
      this.pendingCallRejects.add(reject);
      callToolImpl(request, options)
        .then(resolve, reject)
        .finally(() => this.pendingCallRejects.delete(reject));
    });
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

mock.module('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: FakeClient,
}));

mock.module('../../../src/shared/SettingsDefaultsManager.js', () => ({
  SettingsDefaultsManager: {
    get: () => '',
    getInt: () => 0,
    loadFromFile: () => ({
      CLAUDE_MEM_CHROMA_MAX_PENDING_MUTATIONS: '5000',
      CLAUDE_MEM_CHROMA_MUTATION_TIMEOUT_MS: '600000',
      ...mockedSettings,
    }),
  },
}));

mock.module('../../../src/shared/paths.js', () => ({
  USER_SETTINGS_PATH: '/tmp/fake-settings.json',
  paths: {
    chroma: () => mockedChromaDir,
    chromaMcpVenvs: () => path.join(path.dirname(mockedChromaDir), 'chroma-mcp'),
    combinedCerts: () => mockedCombinedCertPath,
  },
}));

const logEntries: Array<{
  level: 'info' | 'debug' | 'warn' | 'error' | 'failure';
  area: string;
  message: string;
  meta?: Record<string, unknown>;
  error?: unknown;
}> = [];

mock.module('../../../src/utils/logger.js', () => ({
  logger: {
    info: (area: string, message: string, meta?: Record<string, unknown>, error?: unknown) => {
      logEntries.push({ level: 'info', area, message, meta, error });
    },
    debug: (area: string, message: string, meta?: Record<string, unknown>, error?: unknown) => {
      logEntries.push({ level: 'debug', area, message, meta, error });
    },
    warn: (area: string, message: string, meta?: Record<string, unknown>, error?: unknown) => {
      logEntries.push({ level: 'warn', area, message, meta, error });
    },
    error: (area: string, message: string, meta?: Record<string, unknown>, error?: unknown) => {
      logEntries.push({ level: 'error', area, message, meta, error });
    },
    failure: (area: string, message: string, meta?: Record<string, unknown>, error?: unknown) => {
      logEntries.push({ level: 'failure', area, message, meta, error });
    },
  },
}));

// Track tree-kill invocations and the transport whose subprocess was killed.
const killTreeCalls: number[] = [];
const supervisorUnregistered: Array<number | undefined> = [];
const deadPids = new Set<number>();
let execSyncCalls = 0;
const prewarmSpawnCalls: Array<{
  command: string;
  args: string[];
  child: FakeChildProcess;
  env?: Record<string, string>;
}> = [];
let prewarmSpawnBehavior: 'success' | 'timeout' | 'failure' | 'pending' = 'success';
let prewarmStdout = '';
let prewarmStderr = '';
let releasePendingPrewarm: (() => void) | null = null;

mock.module('../../../src/supervisor/index.ts', () => ({
  getSupervisor: () => ({
    assertCanSpawn: () => {},
    registerProcess: () => {},
    unregisterProcess: (_id: string, pid?: number) => { supervisorUnregistered.push(pid); },
  }),
}));

mock.module('../../../src/supervisor/env-sanitizer.js', () => ({
  sanitizeEnv: (env: NodeJS.ProcessEnv) => env,
}));

// killProcessTree now lives in a shared module so every teardown path uses one
// implementation. Route it through a swappable override: by default the real
// implementation runs (observed through the child_process mock below), and an
// individual test can substitute a stub it can hold open.
let killProcessTreeOverride: ((pid: number) => Promise<void>) | null = null;
/** Every killProcessTree call, so wiring of the identity token is assertable. */
const killProcessTreeCalls: Array<{ pid: number; options?: { expectedStartToken?: string | null } }> = [];

// #4608: the orphan sweep shells out to the real process table (ps / /proc /
// CIM). Stub it exactly like kill-process-tree above — record the resolved
// data dir so the wiring test can assert the sweep ran under the writer lock.
const orphanSweepCalls: Array<{ dataDir: string | null }> = [];
type OrphanSweepTestDeps = { dataDir?: () => string | null; stillOwnsStore?: () => boolean };
/** A test can act as the reclaimed orphan (e.g. finish its half-written file). */
let orphanSweepOverride: ((deps: OrphanSweepTestDeps) => Promise<{ killedPids: number[] }>) | null = null;
mock.module('../../../src/shared/port-reclaim.js', () => ({
  ...realPortReclaimSnapshot,
  reclaimOrphanChromaDataDirWriters: async (deps?: OrphanSweepTestDeps) => {
    orphanSweepCalls.push({ dataDir: deps?.dataDir?.() ?? null });
    if (orphanSweepOverride) return orphanSweepOverride(deps ?? {});
    return { killedPids: [] };
  },
}));
mock.module('../../../src/shared/kill-process-tree.js', () => ({
  ...realKillProcessTreeSnapshot,
  killProcessTree: (pid: number, options?: { expectedStartToken?: string | null }) =>
    ((): Promise<void> => {
      killProcessTreeCalls.push({ pid, options });
      return (killProcessTreeOverride ?? killProcessTreeUnderChildProcessMock.killProcessTree)(pid, options);
    })(),
  collectDescendantIdentities: (rootPid: number) =>
    killProcessTreeUnderChildProcessMock.collectDescendantIdentities(rootPid),
  collectDescendantPids: (rootPid: number) =>
    killProcessTreeUnderChildProcessMock.collectDescendantPids(rootPid),
}));

// Replace child_process.execFile so the static killProcessTree implementation
// can be observed without actually shelling out. We feed pgrep an empty stdout
// (no descendants) so the only signal target is the root pid.
mock.module('child_process', () => {
  const original = require('node:child_process');
  return {
    ...original,
    spawn: (command: string, args: string[], opts?: { env?: Record<string, string> }) => {
      const child = new FakeChildProcess();
      prewarmSpawnCalls.push({ command, args, child, env: opts?.env });
      queueMicrotask(() => {
        if (prewarmStdout) child.stdout.write(prewarmStdout);
        if (prewarmStderr) child.stderr.write(prewarmStderr);
        if (prewarmSpawnBehavior === 'success') {
          child.finish(0);
        } else if (prewarmSpawnBehavior === 'failure') {
          child.finish(1);
        } else if (prewarmSpawnBehavior === 'pending') {
          releasePendingPrewarm = () => child.finish(0);
        }
      });
      return child;
    },
    execFile: (
      cmd: string,
      args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: { stdout: string; stderr: string }) => void
    ) => {
      // Bun's promisify path will call this as if it were a Node-style callback.
      if (cmd === 'pgrep') {
        cb(null, { stdout: '', stderr: '' } as any);
      } else {
        cb(null, { stdout: '', stderr: '' } as any);
      }
    },
    execSync: () => {
      execSyncCalls += 1;
      return '';
    },
  };
});

// realKillProcessTreeSnapshot was imported before the child_process mock
// existed, and kill-process-tree promisifies execFile at module load, so that
// copy still shells out to the real ps for every descendant walk. Load a second
// instance now, bound to the mocked execFile above, as the real implementation
// the kill-process-tree mock delegates to.
const killProcessTreeUnderChildProcessMock: typeof realKillProcessTree = await import(
  // @ts-ignore -- the query string only forces a fresh module instance
  '../../../src/shared/kill-process-tree.ts?bound-to-child-process-mock'
);

// Stub process.kill so the tree-kill path can record targets without crashing
// the test runner if the synthetic PID happens to collide with a real one.
const realProcessKill = process.kill.bind(process);
const stubbedProcessKill = ((pid: number, signal?: string | number) => {
  if (signal === 0 && deadPids.has(pid)) {
    const error = new Error('ESRCH') as NodeJS.ErrnoException;
    error.code = 'ESRCH';
    throw error;
  }
  if (signal === 0) {
    return true;
  }
  killTreeCalls.push(pid);
  // A delivered SIGTERM/SIGKILL takes the fake out of the process table, so a
  // later liveness probe (signal 0) reports ESRCH like a real reaped child —
  // which lets killProcessTree's graceful settle end as soon as the tree is gone.
  deadPids.add(pid);
  if (transportKillEmitsOnclose) {
    const transport = transportInstances.find(instance => instance._process.pid === pid);
    if (transport && transport._process.exitCode === null && transport._process.signalCode === null) {
      transport._process.finish(null, typeof signal === 'string' ? signal : null);
      transport.onclose?.();
    }
  }
  return true;
}) as typeof process.kill;
process.kill = stubbedProcessKill;

import { ChromaMcpManager } from '../../../src/services/sync/ChromaMcpManager.js';
import { ChromaUnavailableError } from '../../../src/services/worker/search/errors.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  getDependencyStatus,
  resetDependencyStatusesForTesting,
} from '../../../src/shared/dependency-health.js';

afterAll(() => {
  ChromaMcpManager.setVenvProvisionerForTesting(null);
  ChromaMcpManager.setChildExitWaitTimeoutsForTesting(null);
  process.kill = realProcessKill;
  if (originalPrewarmTimeout === undefined) {
    delete process.env.CLAUDE_MEM_CHROMA_PREWARM_TIMEOUT_MS;
  } else {
    process.env.CLAUDE_MEM_CHROMA_PREWARM_TIMEOUT_MS = originalPrewarmTimeout;
  }
  if (originalUvCacheDir === undefined) {
    delete process.env.UV_CACHE_DIR;
  } else {
    process.env.UV_CACHE_DIR = originalUvCacheDir;
  }
  if (realProcessPlatform) {
    Object.defineProperty(process, 'platform', realProcessPlatform);
  }
  mock.module('../../../src/shared/SettingsDefaultsManager.js', () => realSettingsSnapshot);
  mock.module('../../../src/shared/paths.js', () => realPathsSnapshot);
  mock.module('../../../src/utils/logger.js', () => realLoggerSnapshot);
  mock.module('../../../src/supervisor/index.ts', () => realSupervisorSnapshot);
  mock.module('../../../src/supervisor/env-sanitizer.js', () => realEnvSanitizerSnapshot);
  mock.module('../../../src/shared/kill-process-tree.js', () => realKillProcessTreeSnapshot);
  mock.module('../../../src/shared/port-reclaim.js', () => realPortReclaimSnapshot);
  mock.module('child_process', () => realChildProcess);
  // The MCP SDK mocks must be re-registered too: leaking FakeClient (no
  // listTools, canned callTool) breaks tests/server/mcp/recall-mcp-server.test.ts
  // whenever the readdir-dependent file order runs it after this file.
  mock.module('@modelcontextprotocol/sdk/client/stdio.js', () => realSdkClientStdioSnapshot);
  mock.module('@modelcontextprotocol/sdk/client/index.js', () => realSdkClientIndexSnapshot);
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function resetState(): void {
  transportCount = 0;
  transportInstances.length = 0;
  prewarmSpawnCalls.length = 0;
  killProcessTreeCalls.length = 0;
  orphanSweepCalls.length = 0;
  orphanSweepOverride = null;
  killTreeCalls.length = 0;
  supervisorUnregistered.length = 0;
  deadPids.clear();
  logEntries.length = 0;
  execSyncCalls = 0;
  nextFakePid = 100_000;
  prewarmSpawnBehavior = 'success';
  prewarmStdout = '';
  prewarmStderr = '';
  releasePendingPrewarm = null;
  prewarmKillEmitsClose = true;
  transportCloseEmitsOnclose = false;
  transportKillEmitsOnclose = false;
  rejectPendingConnectOnTransportClose = false;
  pendingConnectReject = null;
  connectImpl = async () => {};
  callToolImpl = async () => ({ content: [{ type: 'text', text: '{}' }] });
  mockedSettings = {};
  resetMockedChromaPaths();
  // Point uv's build-scratch sweep at a private, empty cache dir so a failed
  // prewarm never sweeps the real machine's ~/.cache/uv during tests (#4108).
  process.env.UV_CACHE_DIR = path.join(path.dirname(mockedChromaDir), 'uv-cache');
  ChromaMcpManager.setVenvProvisionerForTesting(async () => {
    const root = path.join(path.dirname(mockedChromaDir), 'chroma-mcp', 'fakehash0123456a');
    return {
      root,
      python: path.join(root, 'bin', 'python'),
      entry: path.join(root, 'bin', 'chroma-mcp'),
      lockHash: 'fakehash0123456a',
    };
  });
  // The fake chroma-mcp children never exit on close() (nor a prewarm killed
  // with prewarmKillEmitsClose=false), so teardown always runs out the wait
  // and takes the escalation path; a short bound keeps that path without the 1s.
  ChromaMcpManager.setChildExitWaitTimeoutsForTesting(10);
  resetDependencyStatusesForTesting();
  if (originalPrewarmTimeout === undefined) {
    delete process.env.CLAUDE_MEM_CHROMA_PREWARM_TIMEOUT_MS;
  } else {
    process.env.CLAUDE_MEM_CHROMA_PREWARM_TIMEOUT_MS = originalPrewarmTimeout;
  }
  if (realProcessPlatform) {
    Object.defineProperty(process, 'platform', realProcessPlatform);
  }
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  // Connecting now awaits the segment integrity check (real async fs), which
  // takes macrotask turns, so yield to the event loop rather than microtasks.
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise<void>(resolve => setTimeout(resolve, 1));
  }
  throw new Error('Timed out waiting for test condition');
}

function chromaWriterLockPath(): string {
  return path.join(mockedChromaDir, '.claude-mem-chroma-writer.lock');
}

function writeChromaWriterLock(pid: number, ownerId: string): void {
  mkdirSync(mockedChromaDir, { recursive: true });
  writeFileSync(chromaWriterLockPath(), JSON.stringify({
    pid,
    ownerId,
    dataDir: mockedChromaDir,
    acquiredAt: new Date().toISOString(),
    startToken: null,
  }, null, 2));
}

function chromaStoreRecordPath(): string {
  return path.join(mockedChromaDir, '.claude-mem-chroma-store.json');
}

function writeChromaStoreRecord(partial: Record<string, unknown>): void {
  mkdirSync(mockedChromaDir, { recursive: true });
  writeFileSync(chromaStoreRecordPath(), JSON.stringify({
    writerEpoch: 1,
    chromaMcpVersion: '0.2.6',
    depOverrides: ['onnxruntime>=1.20', 'protobuf<7'],
    clientType: 'persistent',
    claudeMemVersion: '0.0.0-dev',
    updatedAt: new Date().toISOString(),
    ...partial,
  }, null, 2));
}

import {
  getChromaRunDisable,
  resetChromaRunGateForTesting,
} from '../../../src/services/sync/chroma-run-gate.js';
import { ChromaSync } from '../../../src/services/sync/ChromaSync.js';
import { SearchManager } from '../../../src/services/worker/SearchManager.js';
import { buildSegment } from './fixtures/hnsw-fixture.js';

const textResult = { content: [{ type: 'text', text: '{}' }] };

// The run gate is process-wide: leave it clear for the next test file in this process.
afterAll(() => {
  resetChromaRunGateForTesting();
});

describe('Chroma mutation halt and segment integrity at connect (BRW-Y7MZXM)', () => {
  beforeEach(async () => {
    await ChromaMcpManager.reset();
    resetState();
    resetChromaRunGateForTesting();
  });

  it('a mutation queued before a halt never reaches chroma-mcp once the halt is set', async () => {
    const mgr = ChromaMcpManager.getInstance();
    await mgr.callTool('chroma_list_collections', { limit: 1 });
    const reached: string[] = [];
    let releaseFirst: () => void = () => {};
    callToolImpl = async request => {
      if (request?.name === 'chroma_add_documents') {
        reached.push(String((request.arguments?.ids as string[])[0]));
        if (reached.length === 1) await new Promise<void>(resolve => { releaseFirst = resolve; });
      }
      return textResult;
    };
    const first = mgr.callTool('chroma_add_documents', { ids: ['first'] });
    await waitForCondition(() => reached.length === 1);
    const queued = ['q1', 'q2', 'q3'].map(id => mgr.callTool('chroma_add_documents', { ids: [id] }));
    const settled = Promise.allSettled(queued);

    mgr.haltMutations('growth alarm');
    releaseFirst();

    await expect(first).resolves.toEqual({});
    const outcomes = await settled;
    expect(outcomes.every(o => o.status === 'rejected' && o.reason instanceof ChromaUnavailableError)).toBe(true);
    // EXECUTION witness: the three queued writes were really waiting, and none got through.
    expect(reached).toEqual(['first']);
  });

  it('haltMutations rejects writes but still serves queries', async () => {
    const mgr = ChromaMcpManager.getInstance();
    mgr.haltMutations('test halt');
    await expect(mgr.callTool('chroma_add_documents', { ids: ['x'] })).rejects.toBeInstanceOf(ChromaUnavailableError);
    await expect(mgr.callTool('chroma_list_collections', { limit: 1 })).resolves.toEqual({});
    expect(mgr.getStorageStatus().mutationsHalted).toBe('test halt');
  });

  it('refuses to connect to a corrupt segment: no transport, lock released, then fails fast', async () => {
    const segment = buildSegment(mockedChromaDir, 'seg-1', { levels: [1, 1] });
    writeFileSync(path.join(segment, 'link_lists.bin'), Buffer.from([0xef, 0xbe, 0xad, 0xde, 0, 0, 0, 0]));
    const mgr = ChromaMcpManager.getInstance();

    await expect(mgr.callTool('chroma_list_collections', { limit: 1 })).rejects.toBeInstanceOf(ChromaUnavailableError);
    expect(transportCount).toBe(0);
    expect(existsSync(chromaWriterLockPath())).toBe(false);
    expect(getChromaRunDisable()).toMatchObject({ reason: 'segment_integrity' });
    expect((getChromaRunDisable() as { failure: { file: string } }).failure.file).toBe(path.join(segment, 'link_lists.bin'));
    expect(logEntries.some(e => e.level === 'error' && e.message.includes('link_lists.bin'))).toBe(true);
    expect(getDependencyStatus('chroma')?.kind).toBe('vector_search_unavailable');
    expect(mgr.getStorageStatus().integrity.state).toBe('failed');

    const spawnsBefore = prewarmSpawnCalls.length;
    await expect(mgr.callTool('chroma_list_collections', { limit: 1 })).rejects.toBeInstanceOf(ChromaUnavailableError);
    expect(prewarmSpawnCalls.length).toBe(spawnsBefore);
  });

  it('connects when every segment validates', async () => {
    buildSegment(mockedChromaDir, 'seg-1', { levels: [0, 1, 2] });
    const mgr = ChromaMcpManager.getInstance();
    await mgr.callTool('chroma_list_collections', { limit: 1 });
    expect(transportCount).toBe(1);
    expect(mgr.getStorageStatus().integrity.state).toBe('ok');
  });
});

/**
 * The regression that matters (BRW-Y7MZXM round 2): hnswlib's persistDirty is
 * not atomic, so a cut-off save (crash, OOM, power loss, a killed orphan) leaves
 * a link_lists.bin that chroma's loadLinkLists would trust. The store is judged
 * BEFORE chroma-mcp is spawned, after any orphan has been reclaimed.
 */
describe('a segment damaged like a cut-off persistDirty never reaches chroma-mcp (BRW-Y7MZXM)', () => {
  // M=16: size_links_per_element = 68, so every one-level entry is 4 + 68 = 72 bytes.
  const ENTRY_BYTES = 72;
  const levels = [1, 1, 1, 1, 1];

  const damages: Array<{
    name: string;
    damage: (linkLists: string) => void;
    reason: string;
    offset: number;
  }> = [
    {
      name: 'a later entry prefix overwritten mid-list with link data',
      damage: file => {
        const fd = fs.openSync(file, 'r+');
        fs.writeSync(fd, Buffer.alloc(4, 0x11), 0, 4, ENTRY_BYTES * 2);
        fs.closeSync(fd);
      },
      reason: 'link_prefix_not_multiple',
      offset: ENTRY_BYTES * 2,
    },
    {
      name: 'a later entry prefix overwritten with a size past the level cap',
      damage: file => {
        const fd = fs.openSync(file, 'r+');
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32LE(68 * 33, 0);
        fs.writeSync(fd, prefix, 0, 4, ENTRY_BYTES * 4);
        fs.closeSync(fd);
      },
      reason: 'link_prefix_over_level_cap',
      offset: ENTRY_BYTES * 4,
    },
    {
      name: 'a truncated tail',
      damage: file => { fs.truncateSync(file, ENTRY_BYTES * 3 + 10); },
      reason: 'link_lists_truncated',
      offset: ENTRY_BYTES * 3,
    },
  ];

  beforeEach(async () => {
    await ChromaMcpManager.reset();
    resetState();
    resetChromaRunGateForTesting();
  });

  function expectNeverSpawned(): void {
    expect(transportCount).toBe(0);
    // Prewarm only runs `--help`; nothing opened the store.
    expect(prewarmSpawnCalls.every(call => call.args.includes('--help'))).toBe(true);
    expect(killTreeCalls).toEqual([]);
    expect(existsSync(chromaWriterLockPath())).toBe(false);
  }

  for (const { name, damage, reason, offset } of damages) {
    it(`connect: ${name}: chroma-mcp is never spawned and the run is latched off at the file and offset`, async () => {
      const segment = buildSegment(mockedChromaDir, 'seg-1', { levels });
      const linkLists = path.join(segment, 'link_lists.bin');
      damage(linkLists);
      const mgr = ChromaMcpManager.getInstance();

      await expect(mgr.callTool('chroma_add_documents', { ids: ['x'] })).rejects.toBeInstanceOf(ChromaUnavailableError);

      expectNeverSpawned();
      // EXECUTION witness: connect really ran the reclaim under the lock, so the
      // validator that refused it is the one placed after that step.
      expect(orphanSweepCalls.length).toBe(1);
      const disable = getChromaRunDisable();
      expect(disable).toMatchObject({ reason: 'segment_integrity' });
      expect(disable?.failure).toMatchObject({ file: linkLists, offset, reason });
      const logged = logEntries.find(e => e.level === 'error' && e.message.includes(linkLists));
      expect(logged?.meta).toMatchObject({ file: linkLists, offset });
      // Nothing deleted or rewritten: the damaged file is still there, as damaged.
      expect(existsSync(linkLists)).toBe(true);
      expect(mgr.getStorageStatus().integrity).toMatchObject({ state: 'failed' });
    });

  }

  it('connect: the validator reads the files AFTER the orphan reclaim, and chroma-mcp spawns only if they pass', async () => {
    const segment = buildSegment(mockedChromaDir, 'seg-1', { levels });
    const linkLists = path.join(segment, 'link_lists.bin');
    const healthy = fs.readFileSync(linkLists);
    // A live orphan writer has the file half-written ...
    fs.truncateSync(linkLists, ENTRY_BYTES * 3 + 10);
    // ... and ending it (what the reclaim does) leaves the completed save behind.
    const order: string[] = [];
    orphanSweepOverride = async () => {
      order.push('reclaim');
      fs.writeFileSync(linkLists, healthy);
      return { killedPids: [4242] };
    };
    const mgr = ChromaMcpManager.getInstance();

    await mgr.callTool('chroma_list_collections', { limit: 1 });

    expect(order).toEqual(['reclaim']);
    expect(transportCount).toBe(1);
    expect(getChromaRunDisable()).toBeNull();
    expect(mgr.getStorageStatus().integrity.state).toBe('ok');
  });

  it('connect: reclaim runs under the writer lock, then a damaged segment still blocks the spawn', async () => {
    const segment = buildSegment(mockedChromaDir, 'seg-1', { levels });
    damageTruncate(path.join(segment, 'link_lists.bin'));
    let lockHeldDuringReclaim = false;
    orphanSweepOverride = async () => {
      lockHeldDuringReclaim = existsSync(chromaWriterLockPath());
      return { killedPids: [] };
    };
    const mgr = ChromaMcpManager.getInstance();

    await expect(mgr.callTool('chroma_list_collections', { limit: 1 })).rejects.toBeInstanceOf(ChromaUnavailableError);

    expect(orphanSweepCalls.length).toBe(1);
    expect(lockHeldDuringReclaim).toBe(true);
    expectNeverSpawned();
  });

  function damageTruncate(file: string): void {
    fs.truncateSync(file, ENTRY_BYTES * 3 + 10);
  }
});

/**
 * The boot-time check was dropped on the claim that a latched manager makes a
 * search throw instead of answering from SQLite. SearchManager.search() catches
 * the manager's ChromaUnavailableError and falls back to FTS5; this runs the
 * real ChromaSync and the real manager against a damaged segment to prove it.
 */
describe('a segment latched off at connect still answers search from SQLite FTS (BRW-Y7MZXM)', () => {
  beforeEach(async () => {
    await ChromaMcpManager.reset();
    resetState();
    resetChromaRunGateForTesting();
  });

  it('returns the FTS results instead of throwing', async () => {
    const segment = buildSegment(mockedChromaDir, 'seg-1', { levels: [1, 1, 1, 1, 1] });
    fs.truncateSync(path.join(segment, 'link_lists.bin'), 72 * 3 + 10);
    const observation = {
      id: 7,
      memory_session_id: 'mem-7',
      project: 'search-project',
      text: null,
      type: 'discovery',
      title: 'keyword hit',
      subtitle: null,
      facts: '[]',
      narrative: 'keyword hit narrative',
      concepts: '[]',
      files_read: '[]',
      files_modified: '[]',
      prompt_number: 1,
      discovery_tokens: 0,
      created_at: new Date().toISOString(),
      created_at_epoch: Date.now(),
    };
    const searchObservations = mock(() => [observation]);
    const manager = new SearchManager(
      {
        searchObservations,
        searchSessions: mock(() => []),
        searchUserPrompts: mock(() => []),
      } as any,
      {
        getObservationsByIds: mock(() => []),
        getSessionSummariesByIds: mock(() => []),
        getUserPromptsByIds: mock(() => []),
        getProjectReadKeys: (projects: string[]) => projects,
      } as any,
      new ChromaSync('search-project'),
      {} as any,
      {} as any,
    );

    const result = await manager.search({
      query: 'keyword',
      type: 'observations',
      project: 'search-project',
      format: 'json',
      limit: 10,
    });

    // EXECUTION witnesses: the connect path ran and latched, and the FTS leg was entered.
    expect(getChromaRunDisable()).toMatchObject({ reason: 'segment_integrity' });
    expect(orphanSweepCalls.length).toBeGreaterThanOrEqual(1);
    expect(transportCount).toBe(0);
    expect(searchObservations).toHaveBeenCalled();
    expect(logEntries.some(e => e.level === 'warn' && e.message.includes('falling back to FTS5 keyword search'))).toBe(true);
    expect(result.observations).toEqual([observation]);
  });
});
