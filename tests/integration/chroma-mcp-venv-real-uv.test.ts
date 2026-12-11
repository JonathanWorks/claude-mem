/**
 * The real chroma-mcp venv, built by the real uv from the committed lock (brw-9gqf2c).
 *
 * Skipped when uv is not installed. Builds in a throwaway data dir, never the real one. A cold uv
 * cache means ~400 MB of downloads, so the timeout is generous.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHROMA_MCP_REQUIREMENTS_LOCK } from '../../src/services/sync/chroma-mcp-lock.js';
import {
  chromaMcpLockHash,
  ensureChromaMcpVenv,
  readValidChromaMcpVenv,
  type ChromaMcpVenv,
} from '../../src/services/sync/chroma-mcp-venv.js';
import { resolveUvCommand } from '../../src/shared/uvx-bin-dirs.js';
import { stripForeignPythonEnv } from '../../src/shared/uvx-env.js';

const uv = resolveUvCommand();
const PYTHON_VERSION = '3.13';
const BUILD_TIMEOUT_MS = 900_000;

let dataDir = '';
let baseDir = '';
let venv: ChromaMcpVenv | null = null;

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  stripForeignPythonEnv(env);
  return env;
}

/** Every regular file under `dir` whose bytes mention `needle`. */
function filesMentioning(dir: string, needle: string, only: (file: string) => boolean): string[] {
  const hits: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && only(full) && fs.readFileSync(full, 'latin1').includes(needle)) hits.push(full);
    }
  };
  walk(dir);
  return hits;
}

describe.skipIf(!uv)('chroma-mcp venv built by real uv', () => {
  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mem-venv-real-'));
    baseDir = path.join(dataDir, 'chroma-mcp');
    venv = await ensureChromaMcpVenv({
      baseDir,
      pythonVersion: PYTHON_VERSION,
      env: childEnv(),
      resolveUv: () => uv,
      timeoutMs: BUILD_TIMEOUT_MS,
      isCancelled: () => false,
    });
  }, BUILD_TIMEOUT_MS);

  afterAll(() => {
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('builds a valid venv under the data dir, keyed by the lock hash', () => {
    expect(venv!.lockHash).toBe(chromaMcpLockHash(CHROMA_MCP_REQUIREMENTS_LOCK, PYTHON_VERSION));
    expect(venv!.root).toBe(path.join(baseDir, venv!.lockHash));
    expect(readValidChromaMcpVenv(baseDir, PYTHON_VERSION)).toMatchObject({ entry: venv!.entry });
    expect(fs.readdirSync(baseDir)).toEqual([venv!.lockHash]);
  });

  it('runs chroma-mcp from its new location (relocatable survived the rename)', () => {
    const result = spawnSync(venv!.entry, ['--help'], { env: childEnv(), encoding: 'utf8', timeout: 120_000 });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--client-type');
  }, 150_000);

  it('imports exactly the pinned chromadb', () => {
    const version = execFileSync(venv!.python, ['-c', 'import chromadb; print(chromadb.__version__)'], {
      env: childEnv(),
      encoding: 'utf8',
      timeout: 120_000,
    }).trim();
    expect(version).toBe('1.5.9');
  }, 150_000);

  it('references no uv cache path in pyvenv.cfg, bin/ or any RECORD', () => {
    const cacheDir = execFileSync(uv!, ['cache', 'dir'], { env: childEnv(), encoding: 'utf8' }).trim();
    expect(cacheDir.length).toBeGreaterThan(1);
    const isMetadata = (file: string): boolean =>
      file.endsWith('pyvenv.cfg') || file.includes(`${path.sep}bin${path.sep}`) || file.endsWith('RECORD');
    expect(filesMentioning(venv!.root, cacheDir, isMetadata)).toEqual([]);
  });

  it('is reused as is on the next call, with no uv on the host', async () => {
    const again = await ensureChromaMcpVenv({
      baseDir,
      pythonVersion: PYTHON_VERSION,
      env: childEnv(),
      resolveUv: () => null,
      timeoutMs: 1_000,
      isCancelled: () => false,
    });
    expect(again).toEqual(venv!);
  });
});
