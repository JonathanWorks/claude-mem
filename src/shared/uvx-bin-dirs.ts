import fs from 'fs';
import os from 'os';
import path from 'path';

export interface UvxBinDirOptions {
  override?: string;
  homedir?: () => string;
  platform?: NodeJS.Platform;
  isFile?: (filePath: string) => boolean;
  env?: Record<string, string | undefined>;
}

function defaultIsFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Directories the astral uv installer can place `uv`/`uvx` in, honouring the
 * env vars the installer itself consults: the first of `UV_INSTALL_DIR`,
 * `XDG_BIN_HOME`, `XDG_DATA_HOME/../bin`, then `$HOME/.local/bin`. Hard-coding
 * only `~/.local/bin` and `~/.cargo/bin` missed every env-directed install.
 */
export function getUvxBinDirs(options: UvxBinDirOptions = {}): string[] {
  const env = options.env ?? process.env;
  const override = options.override ?? env.CLAUDE_MEM_CHROMA_UVX_PATH;
  const homedir = options.homedir ?? os.homedir;
  const platform = options.platform ?? process.platform;
  const isFile = options.isFile ?? defaultIsFile;
  const home = homedir();

  const xdgDataBin = env.XDG_DATA_HOME
    ? path.join(env.XDG_DATA_HOME, '..', 'bin')
    : undefined;

  const dirs = [
    override,
    env.UV_INSTALL_DIR,
    env.XDG_BIN_HOME,
    xdgDataBin,
    path.join(home, '.local', 'bin'),
    path.join(home, '.cargo', 'bin'),
    // Linux `/usr/local/bin` and `/usr/bin` are omitted on purpose — they are
    // already on PATH, so the caller's PATH lookup covers system-package uv.
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
  ].filter((dir): dir is string => Boolean(dir));

  const resolved = dirs.map(dir => isFile(dir) ? path.dirname(dir) : dir);
  return [...new Set(resolved)];
}

/**
 * Absolute path to `uv` (`uv.exe` on Windows): the first uv bin dir that holds it, then the entries
 * of PATH, else null. Node's shell-less spawn will not resolve a bare `uv` through PATHEXT on
 * Windows, so the path is resolved here rather than left to the spawn.
 */
export function resolveUvCommand(options: UvxBinDirOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isFile = options.isFile ?? defaultIsFile;
  const executable = platform === 'win32' ? 'uv.exe' : 'uv';

  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path');
  const pathDirs = (pathKey ? env[pathKey] ?? '' : '')
    .split(platform === 'win32' ? ';' : ':')
    .filter(Boolean);

  for (const dir of [...getUvxBinDirs(options), ...pathDirs]) {
    const candidate = path.join(dir, executable);
    if (isFile(candidate)) {
      return candidate;
    }
  }
  return null;
}
