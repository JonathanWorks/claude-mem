import { afterAll, describe, expect, it } from 'bun:test';
import { DEFAULT_EMBEDDING_MODEL } from '../../../src/services/vector/models.js';
import {
  decideEncodeSuite,
  probeEmbedder,
  spawnEmbedderChild,
  transformersCacheDir,
  type EmbedderChild,
  type ProbeOutcome,
} from './local-embedder-harness.js';

// Runs the real tokenizer and model (all-MiniLM-L6-v2, about 90 MB, fetched
// on first use) inside local-embedder-child.ts, a separate process: once an
// onnxruntime session has existed in the `bun test` process, Bun 1.3.10 panics
// ("A C++ exception occurred", exit 133) at teardown, even after dispose().
// The suite skips only when the model's files are absent from the
// transformers.js cache, decided from the cache alone with no download, and
// never under CLAUDE_MEM_TEST_PGVECTOR=1 (the search CI job). With the model
// cached, any failure (import, API shape, onnxruntime, child exit, timeout,
// malformed reply) fails the suite with the child's stderr.
const requireModel = process.env.CLAUDE_MEM_TEST_PGVECTOR === '1';
const decision = decideEncodeSuite({
  cacheDir: transformersCacheDir(),
  model: DEFAULT_EMBEDDING_MODEL,
  requireModel,
});

let embedder: EmbedderChild | undefined;
let outcome: ProbeOutcome | undefined;
if (decision.run) {
  embedder = spawnEmbedderChild();
  outcome = await probeEmbedder(embedder);
} else {
  console.warn(`LocalEmbedder encode not tested: ${decision.reason}`);
}

afterAll(async () => {
  await embedder?.close();
});

const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);

describe.skipIf(!decision.run)('LocalEmbedder encode', () => {
  const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');

  it('loads the model', () => {
    if (outcome?.state === 'broken') throw outcome.error;
    expect(outcome?.state).toBe('ready');
  });

  it('returns unit-length 384-dimension vectors', async () => {
    for (const v of await embedder!.embed(['a', long])) {
      expect(v).toHaveLength(384);
      expect(Math.sqrt(dot(v, v))).toBeCloseTo(1, 5);
    }
  });

  it('places a paraphrase nearer than an unrelated text', async () => {
    const [query] = await embedder!.embed(['which machine builds the search index'], 'query');
    const [paraphrase, unrelated] = await embedder!.embed([
      'The code-search indexer runs nightly on the build host.',
      'Lunch is at noon on Fridays.',
    ]);
    expect(dot(query!, paraphrase!)).toBeGreaterThan(dot(query!, unrelated!));
  });

  it('truncates at the model\'s token limit', async () => {
    const [cut, longer] = await embedder!.embed([long, `${long} and a great deal more text after the limit`]);
    expect(dot(cut!, longer!)).toBeGreaterThan(0.999999);
  });

  it('gives the same vector alone and padded in a batch beside a longer text', async () => {
    const short = 'Postgres is dumped before every schema change.';
    const [alone] = await embedder!.embed([short]);
    const [padded, beside] = await embedder!.embed([short, long]);
    expect(dot(alone!, padded!)).toBeGreaterThan(0.999999);
    expect(dot(padded!, beside!)).toBeLessThan(0.9);
  });
});
