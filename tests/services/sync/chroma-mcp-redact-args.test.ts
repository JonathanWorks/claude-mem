import { describe, expect, it } from 'bun:test';
import { ChromaMcpManager, redactChromaArgs, redactChromaSecrets, redactChromaSecretsFinal } from '../../../src/services/sync/ChromaMcpManager.js';
import { EventEmitter } from 'node:events';

describe('redactChromaArgs', () => {
  it('replaces the --api-key value and keeps every other argument', () => {
    const args = ['--client-type', 'http', '--host', 'chroma.example', '--port', '8000', '--ssl', 'true', '--api-key', 'sk-live-123'];
    const out = redactChromaArgs(args);
    expect(out).toEqual(['--client-type', 'http', '--host', 'chroma.example', '--port', '8000', '--ssl', 'true', '--api-key', '***']);
    expect(out.join(' ')).not.toContain('sk-live-123');
  });

  it('does not mutate the argv handed to the child process', () => {
    const args = ['--api-key', 'sk-live-123'];
    redactChromaArgs(args);
    expect(args).toEqual(['--api-key', 'sk-live-123']);
  });

  it('leaves local-mode args unchanged', () => {
    const args = ['--client-type', 'persistent', '--data-dir', '/data/chroma'];
    expect(redactChromaArgs(args)).toEqual(args);
  });

  it('redacts the --api-key=value form', () => {
    expect(redactChromaArgs(['--host', 'h', '--api-key=sk-live-123'])).toEqual(['--host', 'h', '--api-key=***']);
  });

  it('does not touch a flag that is last with no value', () => {
    expect(redactChromaArgs(['--host', 'h', '--api-key'])).toEqual(['--host', 'h', '--api-key']);
  });
});

describe('redactChromaSecrets', () => {
  it('replaces every echo of the key in child output, in both flag forms', () => {
    const stderr = 'usage: chroma-mcp ... error: unrecognized arguments: --api-key sk-live-123 (sk-live-123)';
    expect(redactChromaSecrets(stderr, ['--api-key', 'sk-live-123'])).not.toContain('sk-live-123');
    expect(redactChromaSecrets('bad sk-live-123', ['--api-key=sk-live-123'])).toBe('bad ***');
  });

  it('returns local-mode output unchanged', () => {
    expect(redactChromaSecrets('chroma-mcp exited 1', ['--client-type', 'persistent'])).toBe('chroma-mcp exited 1');
  });
});

describe('stderr tail redaction', () => {
  const key = 'ck-ABCDEFGH1234567890';
  const args = ['--api-key', key];
  // captureOutputTail is the private capture the connect path uses; reached here to drive real chunks.
  const capture = (ChromaMcpManager as unknown as {
    captureOutputTail(s: EventEmitter, r: (t: string) => string): () => string;
  }).captureOutputTail.bind(ChromaMcpManager);

  it('leaves no fragment of the key when the 2048-char cap lands inside it', () => {
    // The cap keeps the last 2048 chars. With `after` chars following the key, the cut lands
    // inside the key whenever after < 2048 < after + key.length; walk every such offset.
    for (let after = 2048 - key.length + 1; after <= 2047; after++) {
      const stream = new EventEmitter();
      const tail = capture(stream, t => redactChromaSecrets(t, args));
      stream.emit('data', 'x'.repeat(5000) + `bad ${key}` + 'z'.repeat(after));
      expect(tail()).not.toContain('7890');
    }
  });

  it('redacts a key split across two data chunks', () => {
    const stream = new EventEmitter();
    const tail = capture(stream, t => redactChromaSecrets(t, args));
    stream.emit('data', 'bad ck-ABCDE');
    stream.emit('data', 'FGH1234567890 end');
    expect(tail()).toBe('bad *** end');
  });

  it('redacts JSON-escaped and URL-encoded echoes of the key', () => {
    const odd = 'ab\\"c$1&d/+';
    const oddArgs = ['--api-key', odd];
    expect(redactChromaSecrets(`argv=${JSON.stringify(['--api-key', odd])}`, oddArgs)).not.toContain('ab\\\\');
    expect(redactChromaSecrets(`GET /?k=${encodeURIComponent(odd)}`, oddArgs)).toBe('GET /?k=***');
  });
});

describe('redactChromaSecretsFinal', () => {
  const key = 'ck-ABCDEFGH1234567890';
  const args = ['--api-key', key];

  it('masks a key prefix left unfinished at the end of the output', () => {
    expect(redactChromaSecretsFinal(`boom: ${key.slice(0, 12)}`, args)).toBe('boom: ***');
  });

  it('still redacts a complete key and keeps unrelated text', () => {
    expect(redactChromaSecretsFinal(`bad ${key} end`, args)).toBe('bad *** end');
    expect(redactChromaSecretsFinal('exited with code 1', args)).toBe('exited with code 1');
  });

  it('ignores a trailing match shorter than four characters', () => {
    expect(redactChromaSecretsFinal('version ck-', args)).toBe('version ck-');
  });
});

