import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_EMBEDDING_MODEL } from '../../../src/services/vector/models.js';
import {
  decideEncodeSuite,
  EmbeddingChildError,
  modelCacheFiles,
  probeEmbedder,
  spawnEmbedderChild,
  transformersCacheDir,
  type EmbedderChild,
  type SpawnOptions,
} from './local-embedder-harness.js';

const model = DEFAULT_EMBEDDING_MODEL;

describe('encode suite skip decision', () => {
  const dirs: string[] = [];
  const makeCache = (files: string[]): string => {
    const cacheDir = mkdtempSync(path.join(tmpdir(), 'embedder-cache-'));
    dirs.push(cacheDir);
    for (const file of files) {
      const target = path.join(cacheDir, model.repo, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, 'stub');
    }
    return cacheDir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('skips, naming the cache path checked, when the cache lacks the model', () => {
    const cacheDir = makeCache([]);

    const decision = decideEncodeSuite({ cacheDir, model, requireModel: false });

    expect(decision.run).toBe(false);
    if (decision.run) return;
    expect(decision.reason).toContain(path.join(cacheDir, model.repo));
    expect(decision.reason).toContain('onnx/model.onnx');
  });

  it('skips on a partial cache, listing what is missing', () => {
    const [, ...rest] = modelCacheFiles(model);
    const decision = decideEncodeSuite({ cacheDir: makeCache(rest), model, requireModel: false });

    expect(decision.run).toBe(false);
    if (!decision.run) expect(decision.reason).toContain('missing: config.json');
  });

  it('runs when the cache lacks the model but the job requires it', () => {
    expect(decideEncodeSuite({ cacheDir: makeCache([]), model, requireModel: true }).run).toBe(true);
  });

  it('runs when the cache holds the model files', () => {
    const cacheDir = makeCache(modelCacheFiles(model));

    expect(decideEncodeSuite({ cacheDir, model, requireModel: false }).run).toBe(true);
  });

  it('runs when the cache location cannot be determined, so a missing library fails loudly', () => {
    expect(decideEncodeSuite({ cacheDir: null, model, requireModel: false }).run).toBe(true);
  });

  it('finds the cache directory transformers.js uses', () => {
    const cacheDir = transformersCacheDir();

    expect(cacheDir).not.toBeNull();
    expect(cacheDir).toEndWith(path.join('@huggingface', 'transformers', '.cache'));
  });

  it('fails, not skips, with the model cached and a library whose API shape changed', async () => {
    const cacheDir = makeCache(modelCacheFiles(model));
    const fixture = path.join(import.meta.dir, 'fixtures', 'broken-api-embedder.ts');
    const child = spawnEmbedderChild({ env: { CLAUDE_MEM_TEST_EMBEDDER_MODULE: fixture } });
    try {
      const decision = decideEncodeSuite({ cacheDir, model, requireModel: false });
      const outcome = await probeEmbedder(child);

      expect(decision.run).toBe(true);
      expect(outcome.state).toBe('broken');
      // Execution witness: the child really imported the broken library.
      expect(child.stderr()).toContain('library import resolved without AutoTokenizer');
    } finally {
      await child.close();
    }
  });
});

// Every way a child can fail is a failure of the suite: none of these is a
// reason to skip. The tests drive the harness against children that fail in
// each way; none of them loads onnxruntime.
describe('embedding child failures', () => {
  const children: EmbedderChild[] = [];
  const start = (options: SpawnOptions): EmbedderChild => {
    const child = spawnEmbedderChild(options);
    children.push(child);
    return child;
  };
  afterEach(async () => {
    for (const child of children.splice(0)) await child.close();
  });

  const stub = (script: string): string[] => [process.execPath, '-e', script];

  it('fails, not skips, when the child cannot import the embedder module', async () => {
    const missing = path.join(import.meta.dir, 'fixtures', 'no-such-embedder.ts');
    const child = start({ env: { CLAUDE_MEM_TEST_EMBEDDER_MODULE: missing } });

    const outcome = await probeEmbedder(child);

    expect(outcome.state).toBe('broken');
    if (outcome.state !== 'broken') return;
    expect(outcome.error).toBeInstanceOf(EmbeddingChildError);
    expect(outcome.error.message).toContain('no-such-embedder');
  });

  it('fails, not skips, when the child exits without replying', async () => {
    const outcome = await probeEmbedder(start({ command: stub('process.exit(3)') }));

    expect(outcome.state).toBe('broken');
    if (outcome.state === 'broken') expect(outcome.error.message).toContain('exited (code 3)');
  });

  it('fails, not skips, on a malformed reply, with the child stderr', async () => {
    const script = `console.error('child-stderr-marker'); console.log('{"id":0,"oops":true}'); setTimeout(() => {}, 5000);`;
    const outcome = await probeEmbedder(start({ command: stub(script) }));

    expect(outcome.state).toBe('broken');
    if (outcome.state !== 'broken') return;
    expect(outcome.error.message).toContain('unexpected reply');
    expect(outcome.error.message).toContain('child-stderr-marker');
  });

  it('fails, not skips, when the child never replies', async () => {
    const outcome = await probeEmbedder(start({ command: stub('setTimeout(() => {}, 5000);'), timeoutMs: 150 }));

    expect(outcome.state).toBe('broken');
    if (outcome.state === 'broken') expect(outcome.error.message).toContain('no reply within 150 ms');
  });

  it('fails, not skips, when the child reports an error that is not a model-load failure', async () => {
    const script = `for await (const chunk of Bun.stdin.stream()) {
      const { id } = JSON.parse(new TextDecoder().decode(chunk));
      console.log(JSON.stringify({ id, error: 'tokenizer exploded' }));
    }`;
    const outcome = await probeEmbedder(start({ command: stub(script) }));

    expect(outcome.state).toBe('broken');
  });

  it('fails, not skips, when the transformers library import fails', async () => {
    const fixture = path.join(import.meta.dir, 'fixtures', 'import-fails-embedder.ts');
    const child = start({ env: { CLAUDE_MEM_TEST_EMBEDDER_MODULE: fixture } });

    const outcome = await probeEmbedder(child);

    expect(outcome.state).toBe('broken');
    // Execution witness: the child really attempted the import before replying.
    expect(child.stderr()).toContain('library import attempted');
    if (outcome.state === 'broken') expect(outcome.error.message).toContain('simulated onnxruntime addon load failure');
  });

  it('fails, not skips, when the model load itself fails', async () => {
    const fixture = path.join(import.meta.dir, 'fixtures', 'model-load-fails-embedder.ts');
    const child = start({ env: { CLAUDE_MEM_TEST_EMBEDDER_MODULE: fixture } });

    const outcome = await probeEmbedder(child);

    expect(outcome.state).toBe('broken');
    // Execution witness: the child really attempted the load before replying.
    expect(child.stderr()).toContain('model load attempted');
    if (outcome.state === 'broken') expect(outcome.error.message).toContain('simulated model download failure');
  });
});
