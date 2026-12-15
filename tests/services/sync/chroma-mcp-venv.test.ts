import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ChromaMcpVenvCancelledError,
  ChromaMcpVenvError,
  classifyChromaMcpPrewarmFailure,
  chromaMcpLockHash,
  chromaMcpVenvLayout,
  ensureChromaMcpVenv,
  gcChromaMcpVenvs,
  invalidateChromaMcpVenv,
  readValidChromaMcpVenv,
  type VenvCommandRunner,
} from '../../../src/services/sync/chroma-mcp-venv.js';

const LOCK = '# lock\nchroma-mcp==0.2.6 \\\n    --hash=sha256:aa\n';
const PY = '3.13';
const HASH = chromaMcpLockHash(LOCK, PY);
const ENV = { PATH: '/usr/bin' };

let baseDir = '';
let runnerCalls: Array<{ cmd: string; args: string[] }> = [];

beforeEach(() => {
  baseDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mem-venv-')), 'chroma-mcp');
  runnerCalls = [];
});

afterEach(() => {
  fs.rmSync(path.dirname(baseDir), { recursive: true, force: true });
});

/** Fake uv: `venv` and `pip sync` create the files the real tools would, `--help` just succeeds. */
function fakeRunner(opts: { failAt?: 'venv' | 'sync' | 'smoke'; hook?: (step: string) => void } = {}): VenvCommandRunner {
  return async (cmd, args, options) => {
    runnerCalls.push({ cmd, args });
    options.onSpawn({ pid: 1 } as never);
    if (args[0] === 'venv') {
      opts.hook?.('venv');
      if (opts.failAt === 'venv') throw new Error('uv venv boom');
      const target = args.at(-1)!;
      const layout = chromaMcpVenvLayout(path.dirname(target), path.basename(target));
      fs.mkdirSync(path.dirname(layout.python), { recursive: true });
      fs.writeFileSync(layout.python, '');
      return;
    }
    if (args[0] === 'pip') {
      opts.hook?.('sync');
      if (opts.failAt === 'sync') throw new Error('uv pip sync boom');
      const python = args[args.indexOf('--python') + 1]!;
      fs.writeFileSync(path.join(path.dirname(python), 'chroma-mcp'), '');
      return;
    }
    opts.hook?.('smoke');
    if (opts.failAt === 'smoke') throw new Error('chroma-mcp --help exited with code 1');
  };
}

function ensure(overrides: Partial<Parameters<typeof ensureChromaMcpVenv>[0]> = {}) {
  return ensureChromaMcpVenv({
    baseDir,
    pythonVersion: PY,
    env: ENV,
    resolveUv: () => '/opt/uv/uv',
    run: fakeRunner(),
    timeoutMs: 1000,
    isCancelled: () => false,
    lock: LOCK,
    platform: 'linux',
    ...overrides,
  });
}

/** Lay down a complete, marker-valid venv for `hash` exactly as a finished build would. */
function writeValidVenv(hash: string, pythonVersion = PY): void {
  const layout = chromaMcpVenvLayout(baseDir, hash, 'linux');
  fs.mkdirSync(path.dirname(layout.python), { recursive: true });
  fs.writeFileSync(layout.python, '');
  fs.writeFileSync(layout.entry, '');
  fs.writeFileSync(layout.marker, JSON.stringify({ schema: 1, lockHash: hash, pythonVersion, builtAt: 'now' }));
}

function entriesOf(dir: string): string[] {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

describe('chromaMcpLockHash', () => {
  it('is 16 hex chars and stable across LF and CRLF checkouts of the same lock', () => {
    expect(HASH).toMatch(/^[0-9a-f]{16}$/);
    expect(chromaMcpLockHash(LOCK.replace(/\n/g, '\r\n'), PY)).toBe(HASH);
  });

  it('changes with the Python version and with the lock text', () => {
    expect(chromaMcpLockHash(LOCK, '3.12')).not.toBe(HASH);
    expect(chromaMcpLockHash(`${LOCK}x==1\n`, PY)).not.toBe(HASH);
  });
});

describe('chromaMcpVenvLayout', () => {
  it('uses bin/ on posix and Scripts\\*.exe on win32', () => {
    const posix = chromaMcpVenvLayout('/d/chroma-mcp', HASH, 'linux');
    expect(posix.python).toBe(path.join('/d/chroma-mcp', HASH, 'bin', 'python'));
    expect(posix.entry).toBe(path.join('/d/chroma-mcp', HASH, 'bin', 'chroma-mcp'));
    const win = chromaMcpVenvLayout('/d/chroma-mcp', HASH, 'win32');
    expect(win.python).toBe(path.join('/d/chroma-mcp', HASH, 'Scripts', 'python.exe'));
    expect(win.entry).toBe(path.join('/d/chroma-mcp', HASH, 'Scripts', 'chroma-mcp.exe'));
  });
});

describe('readValidChromaMcpVenv', () => {
  const read = () => readValidChromaMcpVenv(baseDir, PY, 'linux', LOCK);

  it('returns the venv when marker, entry and interpreter agree', () => {
    writeValidVenv(HASH);
    expect(read()).toMatchObject({ lockHash: HASH, entry: path.join(baseDir, HASH, 'bin', 'chroma-mcp') });
  });

  it('is null without a venv, or with a garbled, mismatching or old-schema marker', () => {
    expect(read()).toBeNull();
    writeValidVenv(HASH);
    const marker = chromaMcpVenvLayout(baseDir, HASH, 'linux').marker;
    for (const body of ['not json', '{}', JSON.stringify({ schema: 2, lockHash: HASH, pythonVersion: PY }),
      JSON.stringify({ schema: 1, lockHash: 'ffffffffffffffff', pythonVersion: PY }),
      JSON.stringify({ schema: 1, lockHash: HASH, pythonVersion: '3.12' })]) {
      fs.writeFileSync(marker, body);
      expect(read()).toBeNull();
    }
  });

  it('is null when the entry point or the interpreter is missing', () => {
    writeValidVenv(HASH);
    const layout = chromaMcpVenvLayout(baseDir, HASH, 'linux');
    fs.renameSync(layout.entry, `${layout.entry}.gone`);
    expect(read()).toBeNull();
    fs.renameSync(`${layout.entry}.gone`, layout.entry);
    expect(read()).not.toBeNull();
    fs.rmSync(layout.python);
    expect(read()).toBeNull();
  });

  it('is null when the interpreter is a dangling symlink (uv removed its managed Python)', () => {
    writeValidVenv(HASH);
    const layout = chromaMcpVenvLayout(baseDir, HASH, 'linux');
    fs.rmSync(layout.python);
    fs.symlinkSync(path.join(baseDir, 'no-such-python'), layout.python);
    expect(read()).toBeNull();
  });
});

describe('ensureChromaMcpVenv', () => {
  it('builds in a tmp dir with the exact uv commands, then commits by rename with the marker last', async () => {
    const venv = await ensure();

    expect(venv.root).toBe(path.join(baseDir, HASH));
    expect(entriesOf(baseDir)).toEqual([HASH]);
    const tmpRoot = runnerCalls[0]!.args.at(-1)!;
    expect(path.basename(tmpRoot)).toMatch(new RegExp(`^${HASH}\\.tmp-${process.pid}-[0-9a-f]{8}$`));

    expect(runnerCalls[0]).toEqual({ cmd: '/opt/uv/uv', args: ['venv', '--relocatable', '--python', PY, tmpRoot] });
    const tmpLayout = chromaMcpVenvLayout(baseDir, path.basename(tmpRoot), 'linux');
    expect(runnerCalls[1]).toEqual({
      cmd: '/opt/uv/uv',
      args: ['pip', 'sync', '--python', tmpLayout.python, '--link-mode', 'copy', '--require-hashes',
        path.join(tmpRoot, 'requirements.lock')],
    });
    expect(runnerCalls[2]).toEqual({ cmd: tmpLayout.entry, args: ['--help'] });

    const marker = JSON.parse(fs.readFileSync(chromaMcpVenvLayout(baseDir, HASH, 'linux').marker, 'utf8'));
    expect(marker).toMatchObject({ schema: 1, lockHash: HASH, pythonVersion: PY });
    expect(fs.readFileSync(path.join(venv.root, 'requirements.lock'), 'utf8')).toBe(LOCK);
    expect(readValidChromaMcpVenv(baseDir, PY, 'linux', LOCK)).not.toBeNull();
  });

  it('reuses a valid venv without calling uv, and works with no uv on the host', async () => {
    writeValidVenv(HASH);
    let uvLookups = 0;
    const venv = await ensure({ resolveUv: () => { uvLookups += 1; return null; } });

    expect(venv.lockHash).toBe(HASH);
    expect(runnerCalls).toEqual([]);
    expect(uvLookups).toBe(0);
  });

  it('throws uv-missing, builds nothing and touches no disk when a build is needed and uv is absent', async () => {
    let lookups = 0;
    const error = await ensure({ resolveUv: () => { lookups += 1; return null; } }).catch(e => e);

    expect(lookups).toBe(1);
    expect(error).toBeInstanceOf(ChromaMcpVenvError);
    expect((error as ChromaMcpVenvError).stage).toBe('uv-missing');
    expect(runnerCalls).toEqual([]);
    expect(entriesOf(baseDir)).toEqual([]);
  });

  for (const stage of ['venv', 'sync', 'smoke'] as const) {
    it(`leaves no live venv, no marker and no tmp dir when the ${stage} step fails`, async () => {
      const error = await ensure({ run: fakeRunner({ failAt: stage }) }).catch(e => e);

      expect(error).toBeInstanceOf(ChromaMcpVenvError);
      expect((error as ChromaMcpVenvError).stage).toBe(stage);
      expect((error as Error).message).toContain(stage === 'smoke' ? 'exited with code 1' : 'boom');
      expect(entriesOf(baseDir)).toEqual([]);
      expect(readValidChromaMcpVenv(baseDir, PY, 'linux', LOCK)).toBeNull();
    });
  }

  it('never exposes a marker inside the final dir before the commit rename', async () => {
    let finalDirSeen = false;
    await ensure({
      run: fakeRunner({ hook: () => { finalDirSeen ||= fs.existsSync(path.join(baseDir, HASH)); } }),
    });
    expect(finalDirSeen).toBe(false);
  });

  it('uses the venv a peer committed while this build ran, and discards its own tmp dir', async () => {
    const venv = await ensure({
      run: fakeRunner({ hook: step => { if (step === 'smoke') writeValidVenv(HASH); } }),
    });

    expect(venv.root).toBe(path.join(baseDir, HASH));
    expect(entriesOf(baseDir)).toEqual([HASH]);
    // The peer's venv is the live one: it has no requirements.lock copy, ours would.
    expect(fs.existsSync(path.join(venv.root, 'requirements.lock'))).toBe(false);
  });

  it('moves a stale dir without a valid marker aside and commits its own build', async () => {
    const stale = path.join(baseDir, HASH);
    fs.mkdirSync(path.join(stale, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(stale, 'bin', 'leftover'), '');

    const venv = await ensure();

    expect(venv.root).toBe(stale);
    expect(readValidChromaMcpVenv(baseDir, PY, 'linux', LOCK)).not.toBeNull();
    const names = entriesOf(baseDir);
    expect(names.filter(name => name.startsWith(`${HASH}.stale-`)).length).toBe(1);
    expect(names).toContain(HASH);
  });

  describe('commit rename blocked by a transient handle (EPERM/EACCES/EBUSY, target absent)', () => {
    function blockedRename(failures: number, code: string) {
      const calls: Array<{ from: string; to: string }> = [];
      const rename = (from: string, to: string): void => {
        calls.push({ from, to });
        if (calls.length <= failures) {
          throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
        }
        fs.renameSync(from, to);
      };
      return { calls, rename };
    }

    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      it(`${code} twice then success commits the same build with no rebuild`, async () => {
        const { calls, rename } = blockedRename(2, code);
        const sleeps: number[] = [];

        const venv = await ensure({ rename, sleep: async ms => { sleeps.push(ms); } });

        // EXECUTION witnesses: the rename ran three times, we paused twice, uv ran once per step.
        expect(calls.length).toBe(3);
        expect(sleeps.length).toBe(2);
        expect(runnerCalls.length).toBe(3);
        expect(venv.root).toBe(path.join(baseDir, HASH));
        expect(readValidChromaMcpVenv(baseDir, PY, 'linux', LOCK)).not.toBeNull();
        expect(entriesOf(baseDir)).toEqual([HASH]);
      });
    }

    it('always failing is bounded, then throws a commit error and leaves no tmp dir', async () => {
      const { calls, rename } = blockedRename(Number.POSITIVE_INFINITY, 'EPERM');
      const sleeps: number[] = [];

      const error = await ensure({ rename, sleep: async ms => { sleeps.push(ms); } }).catch(e => e);

      expect(error).toBeInstanceOf(ChromaMcpVenvError);
      expect((error as ChromaMcpVenvError).stage).toBe('commit');
      expect(calls.length).toBe(5);
      expect(sleeps.length).toBe(4);
      expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3000);
      expect(entriesOf(baseDir)).toEqual([]);
    });

    it('does not retry a non-transient error', async () => {
      const { calls, rename } = blockedRename(Number.POSITIVE_INFINITY, 'ENOSPC');
      const sleeps: number[] = [];

      const error = await ensure({ rename, sleep: async ms => { sleeps.push(ms); } }).catch(e => e);

      expect((error as ChromaMcpVenvError).stage).toBe('commit');
      expect(calls.length).toBe(1);
      expect(sleeps.length).toBe(0);
    });

    it('uses the peer venv when one appears while the rename is being retried', async () => {
      let calls = 0;
      const rename = (): void => {
        calls += 1;
        if (calls === 2) writeValidVenv(HASH);
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      };

      const venv = await ensure({ rename, sleep: async () => {} });

      expect(calls).toBe(2);
      expect(venv.root).toBe(path.join(baseDir, HASH));
      expect(entriesOf(baseDir)).toEqual([HASH]);
    });

    it('stops retrying with a cancellation error when cancelled during the backoff', async () => {
      const { calls, rename } = blockedRename(Number.POSITIVE_INFINITY, 'EPERM');
      let cancelled = false;

      const error = await ensure({
        rename,
        sleep: async () => { cancelled = true; },
        isCancelled: () => cancelled,
      }).catch(e => e);

      expect(error).toBeInstanceOf(ChromaMcpVenvCancelledError);
      expect(calls.length).toBe(1);
      expect(entriesOf(baseDir)).toEqual([]);
    });
  });

  it('rebuilds after invalidateChromaMcpVenv renames the marker', async () => {
    const first = await ensure();
    invalidateChromaMcpVenv(first);
    expect(readValidChromaMcpVenv(baseDir, PY, 'linux', LOCK)).toBeNull();
    runnerCalls = [];

    const second = await ensure();

    expect(runnerCalls.length).toBe(3);
    expect(second.root).toBe(first.root);
    expect(readValidChromaMcpVenv(baseDir, PY, 'linux', LOCK)).not.toBeNull();
  });

  it('a changed Python version builds a new directory next to the old one', async () => {
    await ensure();
    const other = await ensure({ pythonVersion: '3.12' });

    expect(other.lockHash).toBe(chromaMcpLockHash(LOCK, '3.12'));
    expect(entriesOf(baseDir)).toEqual([HASH, other.lockHash].sort());
  });

  it('stops with a cancellation error, builds no venv and leaves no tmp dir when cancelled mid-build', async () => {
    let cancelled = false;
    const error = await ensure({
      isCancelled: () => cancelled,
      run: fakeRunner({ hook: step => { if (step === 'sync') cancelled = true; } }),
    }).catch(e => e);

    expect(error).toBeInstanceOf(ChromaMcpVenvCancelledError);
    expect(runnerCalls.map(call => call.args[0])).toEqual(['venv', 'pip']);
    expect(entriesOf(baseDir)).toEqual([]);
  });

  it('hands every spawned child to onChildSpawn', async () => {
    const spawned: unknown[] = [];
    await ensure({ onChildSpawn: child => spawned.push(child) });
    expect(spawned.length).toBe(3);
  });

  it('reports the failing stage and the tail the tool printed', async () => {
    const run: VenvCommandRunner = async cmd => {
      if (cmd === '/opt/uv/uv') throw new Error('uv venv failed: No interpreter found for Python 3.13');
    };
    const error = await ensure({ run }).catch(e => e);
    expect((error as Error).message).toContain('No interpreter found for Python 3.13');
  });
});

describe('gcChromaMcpVenvs', () => {
  const DAY = 24 * 60 * 60_000;
  const OTHER = 'bbbbbbbbbbbbbbbb';

  function age(dir: string, ms: number): void {
    const when = new Date(Date.now() - ms);
    fs.utimesSync(dir, when, when);
  }

  it('removes other hash dirs and old scratch, keeps the current hash, fresh scratch and unknown names', async () => {
    writeValidVenv(HASH);
    writeValidVenv(OTHER);
    const oldTmp = path.join(baseDir, `${OTHER}.tmp-1-ab`);
    const oldStale = path.join(baseDir, `${OTHER}.stale-1-ab`);
    const freshTmp = path.join(baseDir, `${OTHER}.tmp-2-cd`);
    const unknown = path.join(baseDir, 'notes');
    for (const dir of [oldTmp, oldStale, freshTmp, unknown]) fs.mkdirSync(dir);
    age(oldTmp, 2 * DAY);
    age(oldStale, 2 * DAY);

    const removed = await gcChromaMcpVenvs(baseDir, HASH);

    expect(removed).toBe(3);
    expect(entriesOf(baseDir)).toEqual([HASH, `${OTHER}.tmp-2-cd`, 'notes'].sort());
    expect(readValidChromaMcpVenv(baseDir, PY, 'linux', LOCK)).not.toBeNull();
  });

  it('returns 0 for a missing base dir', async () => {
    expect(await gcChromaMcpVenvs(path.join(baseDir, 'nope'), HASH)).toBe(0);
  });
});

describe('classifyChromaMcpPrewarmFailure', () => {
  it.each([
    ['EACCES', 'broken'], ['ENOEXEC', 'broken'], ['ENOENT', 'broken'],
    ['EAGAIN', 'host-transient'], ['EMFILE', 'host-transient'],
    ['ENFILE', 'host-transient'], ['ENOMEM', 'host-transient'],
    ['EPERM', 'suspect'], ['EIO', 'suspect'],
  ] as const)('spawn errno %s is %s', (spawnErrorCode, kind) => {
    expect(classifyChromaMcpPrewarmFailure({ spawnErrorCode })).toBe(kind);
  });

  it.each([
    ['SIGSEGV', 'broken'], ['SIGBUS', 'broken'], ['SIGILL', 'broken'], ['SIGABRT', 'broken'],
    ['SIGKILL', 'suspect'], ['SIGTERM', 'suspect'], ['SIGXCPU', 'suspect'], ['SIGUSR1', 'suspect'],
  ] as const)('signal %s is %s', (signal, kind) => {
    expect(classifyChromaMcpPrewarmFailure({ exitCode: null, signal })).toBe(kind);
  });

  it('treats a non-zero numeric exit code as broken', () => {
    expect(classifyChromaMcpPrewarmFailure({ exitCode: 1, signal: null })).toBe('broken');
  });

  it('treats no exit code and no signal as suspect', () => {
    expect(classifyChromaMcpPrewarmFailure({ exitCode: null, signal: null })).toBe('suspect');
    expect(classifyChromaMcpPrewarmFailure({})).toBe('suspect');
  });

  it('treats a timeout as suspect', () => {
    expect(classifyChromaMcpPrewarmFailure({ timedOut: true })).toBe('suspect');
  });

  it('lets the spawn errno win over the negative close code that follows it', () => {
    expect(classifyChromaMcpPrewarmFailure({ spawnErrorCode: 'EAGAIN', exitCode: -13 })).toBe('host-transient');
    expect(classifyChromaMcpPrewarmFailure({ spawnErrorCode: 'EACCES', exitCode: -13 })).toBe('broken');
  });
});
