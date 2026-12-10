// BRW-SODBY9: the viewer's list, the capture guards and the one-time repeat cleanup call two rows
// "the same prompt" by ONE rule: equal promptKeySql keys. There is no second copy of the rule to
// agree with (the cleanup reads the key from SQL), so this pins what the rule means.
import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  MAX_STORED_PROMPT_CHARS,
  promptKeySql,
  samePromptSql,
} from '../../src/services/sqlite/prompt-storage.js';

interface Row {
  id: number;
  prompt_text: string;
  native_prompt_hash: string | null;
}

const sha = (char: string): string => char.repeat(64);
const clampedText = (tail = ''): string => 'q'.repeat(MAX_STORED_PROMPT_CHARS - 1 - tail.length) + tail + '…';
// 2,500 astral code points = 5,000 UTF-16 units: clamped by SQLite's count only via the ellipsis half-cap
const astralClamped = (tag: string): string => '😀'.repeat(2499) + tag + '…';
// SQLite length()/substr() stop at the NUL, so this reads as 2,001 characters ending in the ellipsis
const nulClamped = 'a'.repeat(2000) + '…' + '\0' + 'x';

const row = (id: number, prompt_text: string, native_prompt_hash: string | null): Row => ({ id, prompt_text, native_prompt_hash });

function sqlSame(db: Database, a: Row, b: Row): boolean {
  const result = db.query(`
    SELECT ${samePromptSql('a', 'b')} AS same
    FROM (SELECT ? AS id, ? AS native_prompt_hash, ? AS prompt_text) a,
         (SELECT ? AS id, ? AS native_prompt_hash, ? AS prompt_text) b
  `).get(a.id, a.native_prompt_hash, a.prompt_text, b.id, b.native_prompt_hash, b.prompt_text) as { same: number };
  return result.same === 1;
}

function sqlKey(db: Database, a: Row): string {
  const result = db.query(`
    SELECT ${promptKeySql('a')} AS key FROM (SELECT ? AS id, ? AS native_prompt_hash, ? AS prompt_text) a
  `).get(a.id, a.native_prompt_hash, a.prompt_text) as { key: string };
  return result.key;
}

describe('one identity rule for prompt rows', () => {
  const db = new Database(':memory:');

  it('hashed rows are the same prompt exactly when the hashes are equal, whatever the stored text', () => {
    expect(sqlSame(db, row(1, 'x', sha('a')), row(2, 'y', sha('a')))).toBe(true);
    expect(sqlSame(db, row(1, clampedText('1'), sha('a')), row(2, clampedText('2'), sha('a')))).toBe(true);
    expect(sqlSame(db, row(1, 'x', sha('a')), row(2, 'x', sha('b')))).toBe(false);
  });

  it('unclamped no-hash rows are the same prompt exactly when the stored text is equal', () => {
    expect(sqlSame(db, row(1, 'same ask', null), row(2, 'same ask', null))).toBe(true);
    expect(sqlSame(db, row(1, 'one', null), row(2, 'two', null))).toBe(false);
    expect(sqlSame(db, row(1, 'wait…', null), row(2, 'wait…', null))).toBe(true);
  });

  it('a clamped no-hash row is never the same as another row, nor keyed alike under another id', () => {
    for (const text of [clampedText(), 'q'.repeat(MAX_STORED_PROMPT_CHARS), astralClamped(''), nulClamped]) {
      expect(sqlSame(db, row(1, text, null), row(2, text, null))).toBe(false);
      expect(sqlKey(db, row(1, text, null))).toBe('r:1');
    }
  });

  it('a hashed row never matches a no-hash row, even with equal text', () => {
    expect(sqlSame(db, row(1, 'same ask', sha('a')), row(2, 'same ask', null))).toBe(false);
    expect(sqlSame(db, row(1, clampedText(), sha('a')), row(2, clampedText(), null))).toBe(false);
  });
});
