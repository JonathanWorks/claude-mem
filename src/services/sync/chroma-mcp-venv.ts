/**
 * claude-mem's own chroma-mcp virtualenv, kept outside the uv cache.
 *
 * chroma-mcp used to run through `uvx`, which keeps its environments under
 * `~/.cache/uv/environments-v2`. uv mints a new environment key for an unchanged spec, so the cache
 * collected dozens of identical ~400 MB copies, and a chroma-mcp running from there pinned the
 * cache against every prune. This module builds one venv from the committed lock
 * (`chroma-mcp/requirements.lock`) under `<dataDir>/chroma-mcp/<hash16>/` and the manager launches
 * `<venv>/bin/chroma-mcp` directly. uv is needed only to BUILD the venv, never to run it.
 *
 * Layout: the directory name is the hash of the lock plus the Python version, so a new lock lands
 * in a new directory. A worker recycle can leave the previous worker's chroma-mcp running from the
 * old directory while the new worker provisions; swapping one fixed directory in place would pull
 * the environment out from under it (and on Windows the rename fails while an exe is open). A new
 * name needs no swap. Directories of other hashes are removed by `gcChromaMcpVenvs` once the new
 * sidecar is connected, which keeps steady state at one venv.
 *
 * Commit protocol: build in `<hash16>.tmp-<pid>-<rand>`, smoke-test the entry point, write the
 * marker LAST, then rename onto `<hash16>`. A directory without a valid marker is never launched,
 * so a crash or kill at any step leaves nothing live.
 */

import { spawn, type ChildProcess } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { killProcessTree } from '../../shared/kill-process-tree.js';
import { logger } from '../../utils/logger.js';
import { CHROMA_MCP_REQUIREMENTS_LOCK } from './chroma-mcp-lock.js';

const MARKER_FILENAME = '.claude-mem-venv.json';
const LOCK_COPY_FILENAME = 'requirements.lock';
const MARKER_SCHEMA = 1;
const HASH_LENGTH = 16;
const HASH_DIR_PATTERN = new RegExp(`^[0-9a-f]{${HASH_LENGTH}}$`);
const SCRATCH_DIR_PATTERN = new RegExp(`^[0-9a-f]{${HASH_LENGTH}}\\.(?:tmp|stale)-`);
/** No legitimate provisioning runs for a day, so a scratch dir older than this was abandoned. */
const SCRATCH_ABANDONED_MS = 24 * 60 * 60_000;
const OUTPUT_TAIL_MAX_CHARS = 2048;
const RENAME_TARGET_EXISTS_CODES = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES']);
/**
 * Codes a rename can return while the target is absent because an antivirus scanner or indexer
 * holds a handle on a file in the freshly built tree (Windows). The handle is released within
 * seconds, so the commit retries instead of discarding a ~400 MB build.
 */
const RENAME_TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** Pauses between rename attempts: five attempts over 2.5 s. */
const RENAME_RETRY_DELAYS_MS: readonly number[] = [300, 600, 800, 800];

export type ChromaMcpVenvStage = 'uv-missing' | 'venv' | 'sync' | 'smoke' | 'commit';

export class ChromaMcpVenvError extends Error {
  constructor(
    readonly stage: ChromaMcpVenvStage,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ChromaMcpVenvError';
  }
}

/** The caller's connection was cancelled (stop() or a newer generation) while provisioning. */
export class ChromaMcpVenvCancelledError extends Error {
  constructor() {
    super('chroma-mcp venv provisioning cancelled');
    this.name = 'ChromaMcpVenvCancelledError';
  }
}

export interface ChromaMcpVenv {
  root: string;
  python: string;
  entry: string;
  lockHash: string;
}

export interface ChromaMcpVenvLayout extends ChromaMcpVenv {
  marker: string;
}

export interface VenvCommandOptions {
  env: Record<string, string>;
  timeoutMs: number;
  /** Called once with the spawned child so the caller can tree-kill it on shutdown. */
  onSpawn: (child: ChildProcess) => void;
}

/** Runs one command to completion; rejects on spawn failure, timeout or a non-zero exit. */
export type VenvCommandRunner = (cmd: string, args: string[], options: VenvCommandOptions) => Promise<void>;

interface VenvMarker {
  schema: number;
  lockHash: string;
  pythonVersion: string;
  builtAt: string;
}

function normalizeLock(lock: string): string {
  return lock.replace(/\r\n/g, '\n');
}

/** Hash of the lock text (LF-normalized, so git autocrlf cannot change it) and the Python version. */
export function chromaMcpLockHash(lock: string, pythonVersion: string): string {
  return createHash('sha256')
    .update(`${normalizeLock(lock)}\n${pythonVersion}`)
    .digest('hex')
    .slice(0, HASH_LENGTH);
}

export function chromaMcpVenvLayout(
  baseDir: string,
  hash: string,
  platform: NodeJS.Platform = process.platform,
): ChromaMcpVenvLayout {
  const root = path.join(baseDir, hash);
  const binDir = platform === 'win32' ? 'Scripts' : 'bin';
  return {
    root,
    python: path.join(root, binDir, platform === 'win32' ? 'python.exe' : 'python'),
    entry: path.join(root, binDir, platform === 'win32' ? 'chroma-mcp.exe' : 'chroma-mcp'),
    lockHash: hash,
    marker: path.join(root, MARKER_FILENAME),
  };
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readMarker(markerPath: string): VenvMarker | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Partial<VenvMarker> | null;
    if (
      parsed &&
      parsed.schema === MARKER_SCHEMA &&
      typeof parsed.lockHash === 'string' &&
      typeof parsed.pythonVersion === 'string'
    ) {
      return parsed as VenvMarker;
    }
  } catch {
    // Missing or garbled marker: the venv is not valid.
  }
  return null;
}

/**
 * The venv for this lock and Python version when it is complete and launchable, else null. Complete
 * means a marker that names this exact lock hash and Python version, plus the entry point and the
 * interpreter (a symlink into uv's managed Pythons, which dangles once that interpreter is removed).
 */
export function readValidChromaMcpVenv(
  baseDir: string,
  pythonVersion: string,
  platform: NodeJS.Platform = process.platform,
  lock: string = CHROMA_MCP_REQUIREMENTS_LOCK,
): ChromaMcpVenv | null {
  const hash = chromaMcpLockHash(lock, pythonVersion);
  const layout = chromaMcpVenvLayout(baseDir, hash, platform);
  const marker = readMarker(layout.marker);
  if (!marker || marker.lockHash !== hash || marker.pythonVersion !== pythonVersion) {
    return null;
  }
  if (!isFile(layout.entry) || !isFile(layout.python)) {
    return null;
  }
  return { root: layout.root, python: layout.python, entry: layout.entry, lockHash: hash };
}

/**
 * Take a venv out of service by renaming its marker, so the next provision rebuilds it. Used when
 * the entry point fails its prewarm although the marker was valid (a removed interpreter that still
 * resolves, a corrupted site-packages). Best-effort: a failure leaves the venv as it was.
 */
export function invalidateChromaMcpVenv(venv: ChromaMcpVenv): void {
  const marker = path.join(venv.root, MARKER_FILENAME);
  try {
    fs.renameSync(marker, `${marker}.invalid-${randomBytes(4).toString('hex')}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    logger.warn('CHROMA_MCP', 'Failed to invalidate chroma-mcp venv marker', {
      root: venv.root,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * What a failed prewarm says about the venv:
 * - `broken`: the venv itself is damaged; invalidate it now so the next attempt rebuilds.
 * - `host-transient`: the host ran out of a resource. A rebuild spawns uv and hits the same limit
 *   (and costs ~400 MB), so the venv is kept and the failure never counts against it.
 * - `suspect`: ambiguous (SIGKILL/SIGTERM from an OOM killer or macOS code signing, a timeout, any
 *   errno or signal not named below). One suspect failure keeps a healthy venv; the manager
 *   invalidates after several consecutive ones on the same venv.
 *
 * Both named sets are explicit. A code in neither set is `suspect`, never silently "fine".
 */
export type ChromaMcpPrewarmFailureKind = 'broken' | 'host-transient' | 'suspect';

/** Spawn errnos that mean the entry point cannot run: lost exec bit, bad interpreter, missing file. */
export const CHROMA_PREWARM_BROKEN_SPAWN_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'ENOEXEC',
  'ENOENT',
]);

/** Signals a crashing process raises itself, which point at a damaged native lib or interpreter. */
export const CHROMA_PREWARM_BROKEN_SIGNALS: ReadonlySet<string> = new Set([
  'SIGSEGV',
  'SIGBUS',
  'SIGILL',
  'SIGABRT',
]);

/** Spawn errnos for host resource exhaustion: they say nothing about the venv. */
export const CHROMA_PREWARM_HOST_TRANSIENT_SPAWN_CODES: ReadonlySet<string> = new Set([
  'EAGAIN',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
]);

export interface ChromaMcpPrewarmFailureObservation {
  /** `error.code` of the child's 'error' event. */
  spawnErrorCode?: string | null;
  /** Exit code from 'close'; Bun reports a negative errno here for a failed spawn. */
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
}

/**
 * Classify one failed prewarm. Precedence: timeout, spawn errno, non-zero numeric exit, signal.
 * The errno wins over the exit code because Bun and Node emit 'error' (EACCES) and then 'close'
 * with -13 for the same failure.
 */
export function classifyChromaMcpPrewarmFailure(
  observation: ChromaMcpPrewarmFailureObservation,
): ChromaMcpPrewarmFailureKind {
  const { spawnErrorCode, exitCode, signal, timedOut } = observation;
  if (timedOut) {
    return 'suspect';
  }
  if (spawnErrorCode) {
    if (CHROMA_PREWARM_BROKEN_SPAWN_CODES.has(spawnErrorCode)) return 'broken';
    if (CHROMA_PREWARM_HOST_TRANSIENT_SPAWN_CODES.has(spawnErrorCode)) return 'host-transient';
    return 'suspect';
  }
  if (typeof exitCode === 'number' && exitCode !== 0) {
    return 'broken';
  }
  if (signal && CHROMA_PREWARM_BROKEN_SIGNALS.has(signal)) {
    return 'broken';
  }
  return 'suspect';
}

/** Default runner: argv array with no shell, so paths with spaces or metacharacters pass literally. */
export const defaultVenvCommandRunner: VenvCommandRunner = (cmd, args, options) =>
  new Promise<void>((resolve, reject) => {
    const label = `${path.basename(cmd)} ${args.slice(0, 2).join(' ')}`.trim();
    const child = spawn(cmd, args, {
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: process.platform === 'win32',
    });
    options.onSpawn(child);

    let tail = '';
    const collect = (chunk: Buffer | string): void => {
      tail = (tail + chunk.toString()).slice(-OUTPUT_TAIL_MAX_CHARS);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        killProcessTree(child.pid).catch(() => {
          try { child.kill('SIGKILL'); } catch { /* already dead */ }
        });
      } else {
        try { child.kill('SIGKILL'); } catch { /* already dead */ }
      }
    }, options.timeoutMs);

    child.once('error', error => {
      clearTimeout(timer);
      reject(new Error(`${label} failed to start: ${error.message}`));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const reason = timedOut
        ? `timed out after ${options.timeoutMs}ms`
        : `exited with code ${code ?? 'null'}${signal ? ` signal ${signal}` : ''}`;
      reject(new Error(`${label} ${reason}${tail.trim() ? `: ${tail.trim()}` : ''}`));
    });
  });

export interface EnsureChromaMcpVenvOptions {
  baseDir: string;
  pythonVersion: string;
  /** Environment for the uv and smoke-test children (already stripped of foreign Python state). */
  env: Record<string, string>;
  /** Absolute path to uv, or null when it cannot be found. Called only when a build is needed. */
  resolveUv: () => string | null;
  run?: VenvCommandRunner;
  /** Budget for each child command. */
  timeoutMs: number;
  isCancelled: () => boolean;
  /** Receives every child the build spawns, so the caller can kill it on shutdown. */
  onChildSpawn?: (child: ChildProcess) => void;
  lock?: string;
  platform?: NodeJS.Platform;
  /** Seam for the commit rename; defaults to `fs.renameSync`. */
  rename?: (from: string, to: string) => void;
  /** Seam for the pause between commit-rename attempts; defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
}

interface CommitDeps {
  rename: (from: string, to: string) => void;
  sleep: (ms: number) => Promise<void>;
  isCancelled: () => boolean;
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function discard(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (error) {
    logger.debug('CHROMA_MCP', 'Failed to discard chroma-mcp venv scratch dir (best-effort)', {
      dir,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function pathExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Rename `from` onto `to`, which must not exist. Returns 'target-exists' when the rename failed
 * because `to` is taken (the caller decides who won). A transient code (EPERM, EACCES, EBUSY)
 * with `to` still absent is retried a bounded number of times: it is a scanner's handle on the
 * freshly smoked executable, and giving up would throw away the whole build.
 */
async function renameOntoAbsent(from: string, to: string, deps: CommitDeps): Promise<'renamed' | 'target-exists'> {
  const attempts = RENAME_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      deps.rename(from, to);
      return 'renamed';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code && RENAME_TARGET_EXISTS_CODES.has(code) && pathExists(to)) {
        return 'target-exists';
      }
      const transient = code !== undefined && RENAME_TRANSIENT_CODES.has(code);
      if (!transient || attempt >= attempts) {
        throw new ChromaMcpVenvError(
          'commit',
          `could not rename ${from} to ${to}${attempt > 1 ? ` after ${attempt} attempts` : ''}: ${(error as Error).message}`,
          { cause: error },
        );
      }
      logger.debug('CHROMA_MCP', 'chroma-mcp venv commit rename blocked, retrying', { code, attempt, to });
      await deps.sleep(RENAME_RETRY_DELAYS_MS[attempt - 1]!);
      if (deps.isCancelled()) {
        throw new ChromaMcpVenvCancelledError();
      }
    }
  }
}

/**
 * Rename the finished tmp dir onto its final name. The rename is the commit. When the name is
 * already taken the winner is either a peer worker that built the same venv (use theirs) or a stale
 * directory without a valid marker (move it aside, then commit once more).
 */
async function commitVenv(
  tmpRoot: string,
  layout: ChromaMcpVenvLayout,
  pythonVersion: string,
  platform: NodeJS.Platform,
  lock: string,
  deps: CommitDeps,
): Promise<{ venv: ChromaMcpVenv; committedOwnBuild: boolean }> {
  const own = { root: layout.root, python: layout.python, entry: layout.entry, lockHash: layout.lockHash };
  if ((await renameOntoAbsent(tmpRoot, layout.root, deps)) === 'renamed') {
    return { venv: own, committedOwnBuild: true };
  }

  const peer = readValidChromaMcpVenv(path.dirname(layout.root), pythonVersion, platform, lock);
  if (peer) {
    return { venv: peer, committedOwnBuild: false };
  }

  const stale = `${layout.root}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    deps.rename(layout.root, stale);
  } catch (error) {
    throw new ChromaMcpVenvError('commit', `could not replace stale venv ${layout.root}: ${(error as Error).message}`, { cause: error });
  }
  if ((await renameOntoAbsent(tmpRoot, layout.root, deps)) === 'target-exists') {
    throw new ChromaMcpVenvError('commit', `could not replace stale venv ${layout.root}: a peer committed first`);
  }
  return { venv: own, committedOwnBuild: true };
}

/**
 * Return the launchable venv for the current lock, building it first when absent. Needs uv only
 * for a build: a valid venv launches on a host with no uv on PATH.
 */
export async function ensureChromaMcpVenv(options: EnsureChromaMcpVenvOptions): Promise<ChromaMcpVenv> {
  const platform = options.platform ?? process.platform;
  const lock = options.lock ?? CHROMA_MCP_REQUIREMENTS_LOCK;
  const existing = readValidChromaMcpVenv(options.baseDir, options.pythonVersion, platform, lock);
  if (existing) {
    return existing;
  }

  const uv = options.resolveUv();
  if (!uv) {
    throw new ChromaMcpVenvError(
      'uv-missing',
      'uv executable not found; claude-mem needs uv once to build the chroma-mcp environment',
    );
  }

  const run = options.run ?? defaultVenvCommandRunner;
  const hash = chromaMcpLockHash(lock, options.pythonVersion);
  const finalLayout = chromaMcpVenvLayout(options.baseDir, hash, platform);
  const tmpRoot = path.join(options.baseDir, `${hash}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  const tmpLayout = chromaMcpVenvLayout(options.baseDir, path.basename(tmpRoot), platform);
  const commandOptions: VenvCommandOptions = {
    env: options.env,
    timeoutMs: options.timeoutMs,
    onSpawn: child => options.onChildSpawn?.(child),
  };
  const step = async (stage: ChromaMcpVenvStage, cmd: string, args: string[]): Promise<void> => {
    if (options.isCancelled()) {
      throw new ChromaMcpVenvCancelledError();
    }
    try {
      await run(cmd, args, commandOptions);
    } catch (error) {
      if (options.isCancelled()) {
        throw new ChromaMcpVenvCancelledError();
      }
      throw new ChromaMcpVenvError(stage, `chroma-mcp venv ${stage} step failed: ${(error as Error).message}`, { cause: error });
    }
  };

  let committed = false;
  try {
    fs.mkdirSync(options.baseDir, { recursive: true });
    logger.info('CHROMA_MCP', 'Building chroma-mcp venv', { root: finalLayout.root, lockHash: hash });

    // --relocatable: without it uv writes absolute shebangs, and after the rename bin/chroma-mcp
    // would point into the vanished tmp dir.
    await step('venv', uv, ['venv', '--relocatable', '--python', options.pythonVersion, tmpRoot]);

    const lockCopy = path.join(tmpRoot, LOCK_COPY_FILENAME);
    fs.writeFileSync(lockCopy, normalizeLock(lock));
    // --link-mode copy: the venv holds no hardlink or clone into the uv cache, so it never pins
    // the cache and hits no NTFS hardlink ceiling.
    await step('sync', uv, [
      'pip', 'sync', '--python', tmpLayout.python, '--link-mode', 'copy', '--require-hashes', lockCopy,
    ]);

    await step('smoke', tmpLayout.entry, ['--help']);
    if (options.isCancelled()) {
      throw new ChromaMcpVenvCancelledError();
    }

    const marker: VenvMarker = {
      schema: MARKER_SCHEMA,
      lockHash: hash,
      pythonVersion: options.pythonVersion,
      builtAt: new Date().toISOString(),
    };
    fs.writeFileSync(tmpLayout.marker, JSON.stringify(marker, null, 2));

    const result = await commitVenv(tmpRoot, finalLayout, options.pythonVersion, platform, lock, {
      rename: options.rename ?? fs.renameSync,
      sleep: options.sleep ?? defaultSleep,
      isCancelled: options.isCancelled,
    });
    committed = result.committedOwnBuild;
    logger.info('CHROMA_MCP', result.committedOwnBuild ? 'Built chroma-mcp venv' : 'Using chroma-mcp venv built by a peer', {
      root: result.venv.root,
    });
    return result.venv;
  } catch (error) {
    if (error instanceof ChromaMcpVenvError || error instanceof ChromaMcpVenvCancelledError) {
      throw error;
    }
    throw new ChromaMcpVenvError('commit', `chroma-mcp venv provisioning failed: ${(error as Error).message}`, { cause: error });
  } finally {
    if (!committed) {
      await discard(tmpRoot);
    }
  }
}

/**
 * Remove every venv directory except `keepHash`, plus scratch (`.tmp-*`, `.stale-*`) older than a
 * day. Call it only while holding the Chroma writer lock and after the kept venv's sidecar is
 * connected: the lock proves no live worker still runs a chroma-mcp from an older directory.
 * Tolerates a directory that will not go (EBUSY on Windows). Returns how many were removed.
 */
export async function gcChromaMcpVenvs(
  baseDir: string,
  keepHash: string,
  now: number = Date.now(),
): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(baseDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === keepHash) continue;
    const full = path.join(baseDir, entry.name);
    try {
      if (SCRATCH_DIR_PATTERN.test(entry.name)) {
        const { mtimeMs } = await fs.promises.stat(full);
        if (now - mtimeMs < SCRATCH_ABANDONED_MS) continue;
      } else if (!HASH_DIR_PATTERN.test(entry.name)) {
        continue;
      }
      await fs.promises.rm(full, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      logger.debug('CHROMA_MCP', 'Failed to remove old chroma-mcp venv dir (best-effort)', {
        dir: full,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (removed > 0) {
    logger.info('CHROMA_MCP', 'Removed old chroma-mcp venv dirs', { baseDir, removed });
  }
  return removed;
}
