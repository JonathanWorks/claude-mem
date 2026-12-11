import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CHROMA_MCP_REQUIREMENTS_LOCK,
  lockPinnedVersion,
} from '../../../src/services/sync/chroma-mcp-lock.js';

const LOCK_DIR = path.join(import.meta.dir, '..', '..', '..', 'src', 'services', 'sync', 'chroma-mcp');
const lockFile = readFileSync(path.join(LOCK_DIR, 'requirements.lock'), 'utf8').replace(/\r\n/g, '\n');
const requirementsIn = readFileSync(path.join(LOCK_DIR, 'requirements.in'), 'utf8').replace(/\r\n/g, '\n');

/** Every `name==version` requirement in a lock, with the text of its block (hashes and markers). */
function lockEntries(lock: string): Array<{ name: string; version: string; block: string }> {
  const entries: Array<{ name: string; version: string; block: string }> = [];
  let current: { name: string; version: string; block: string } | null = null;
  for (const line of lock.split('\n')) {
    const requirement = /^([A-Za-z0-9][A-Za-z0-9._-]*)==(\S+)/.exec(line);
    if (requirement) {
      current = { name: requirement[1]!, version: requirement[2]!, block: line };
      entries.push(current);
    } else if (current && /^\s+--hash=/.test(line)) {
      current.block += `\n${line}`;
    }
  }
  return entries;
}

describe('chroma-mcp lock', () => {
  it('embeds requirements.lock byte for byte', () => {
    expect(CHROMA_MCP_REQUIREMENTS_LOCK).toBe(lockFile);
  });

  it('pins every requirement exactly and with at least one sha256 hash', () => {
    const entries = lockEntries(lockFile);
    expect(entries.length).toBeGreaterThan(50);
    for (const entry of entries) {
      expect(entry.block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    }
    // No requirement line without an exact pin slipped through the parser above.
    const requirementLines = lockFile.split('\n').filter(line => /^[A-Za-z0-9]/.test(line));
    expect(requirementLines.length).toBe(entries.length);
  });

  it('pins the versions the overrides in requirements.in demand', () => {
    expect(lockPinnedVersion(lockFile, 'chroma-mcp')).toBe('0.2.6');
    expect(lockPinnedVersion(lockFile, 'chromadb')).toBe('1.5.9');
    expect(lockPinnedVersion(lockFile, 'mcp')).toBe('1.6.0');
    expect(lockPinnedVersion(lockFile, 'protobuf')).toMatch(/^6\./);
    expect(lockPinnedVersion(lockFile, 'pydantic')).toMatch(/^2\.13\./);
    const onnxruntime = lockPinnedVersion(lockFile, 'onnxruntime');
    expect(Number.parseFloat(onnxruntime!.split('.').slice(0, 2).join('.'))).toBeGreaterThanOrEqual(1.2);
  });

  it('is universal: platform-specific requirements carry environment markers', () => {
    expect(lockFile).toMatch(/^colorama==\S+ ; .*sys_platform == 'win32'/m);
    expect(lockFile).toMatch(/^uvloop==\S+ ; .*sys_platform != 'win32'/m);
  });

  it('lets the lock decide the chromadb version the store record reports', () => {
    expect(lockPinnedVersion(CHROMA_MCP_REQUIREMENTS_LOCK, 'chromadb')).toBe('1.5.9');
  });

  it('lockPinnedVersion matches whole names only and returns null for an unpinned package', () => {
    expect(lockPinnedVersion('chromadb-client==9.9.9 \\\n', 'chromadb')).toBeNull();
    expect(lockPinnedVersion('chromadb==1.5.9 \\\n    --hash=sha256:aa', 'chromadb')).toBe('1.5.9');
    expect(lockPinnedVersion(lockFile, 'not-in-the-lock')).toBeNull();
  });

  it('records the overrides requirements.in applies, in the order ChromaMcpManager reports them', () => {
    const overrides = requirementsIn
      .split('\n')
      .filter(line => /^[A-Za-z]/.test(line) && !line.startsWith('chroma-mcp'));
    expect(overrides).toEqual(['onnxruntime>=1.20', 'protobuf<7', 'chromadb==1.5.9', 'pydantic<2.14']);
  });
});
