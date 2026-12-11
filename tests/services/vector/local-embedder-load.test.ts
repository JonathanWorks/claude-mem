import { describe, expect, it, spyOn } from 'bun:test';
import { LocalEmbedder, LOAD_RETRY_MS } from '../../../src/services/vector/LocalEmbedder.js';

// The library is injected, not mocked: mock.module is process-global in bun and
// the real import loads native addons that have to be torn down at exit.
let loads = 0;
const failingLoad = async () => {
  loads += 1;
  throw new Error(`model download failed (${loads})`);
};
const failingTransformers = async () => ({
  AutoTokenizer: { from_pretrained: failingLoad },
  AutoModel: { from_pretrained: failingLoad },
});

describe('LocalEmbedder model load', () => {
  it('fails at once after a failed load, and retries once LOAD_RETRY_MS has passed', async () => {
    let now = 1_000_000;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const embedder = new LocalEmbedder(undefined, undefined, failingTransformers);
      await expect(embedder.embed(['a'])).rejects.toThrow('model download failed (1)');
      now += LOAD_RETRY_MS - 1;
      await expect(embedder.embed(['a'])).rejects.toThrow('model download failed (1)');
      expect(loads).toBe(1);
      now += 1;
      await expect(embedder.embed(['a'])).rejects.toThrow('model download failed (2)');
      expect(loads).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('dispose releases a loaded model and is a no-op on a never-loaded embedder', async () => {
    let disposed = 0;
    const model = Object.assign(async () => ({}), { dispose: async () => { disposed += 1; } });
    const embedder = new LocalEmbedder(undefined, undefined, async () => ({
      AutoTokenizer: { from_pretrained: async () => ({}) },
      AutoModel: { from_pretrained: async () => model },
    }));
    await new LocalEmbedder().dispose();
    expect(await embedder.warm()).toBe(true);
    expect(embedder.isReady()).toBe(true);
    await embedder.dispose();
    expect(disposed).toBe(1);
    expect(embedder.isReady()).toBe(false);
  });
});
