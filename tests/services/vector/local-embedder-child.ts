// Child process for local-embedder-encode.test.ts: embeds on request over
// stdin/stdout (one JSON object per line) so the onnxruntime session lives
// outside `bun test`, whose teardown panics (Bun 1.3.10) once a session has
// existed in the test process, even after dispose().
//
// A reply is `{ id, vectors }` or `{ id, error }`. The child never classifies
// a failure: whether the suite may skip is decided by the parent from the model
// cache before this process is spawned.
import path from 'node:path';
import { DEFAULT_EMBEDDING_MODEL } from '../../../src/services/vector/models.js';

// CLAUDE_MEM_TEST_EMBEDDER_MODULE (an absolute path) lets the harness tests
// substitute the module, to exercise an import failure, an API-shape change or
// a failed model load.
const embedderModule = process.env.CLAUDE_MEM_TEST_EMBEDDER_MODULE
  ?? path.join(import.meta.dir, '../../../src/services/vector/LocalEmbedder.js');
const { LocalEmbedder } = await import(embedderModule) as typeof import('../../../src/services/vector/LocalEmbedder.js');

const embedder = new LocalEmbedder(DEFAULT_EMBEDDING_MODEL);
const decoder = new TextDecoder();
let buffered = '';

async function handle(line: string): Promise<void> {
  const { id, texts, role } = JSON.parse(line) as { id: number; texts: string[]; role?: 'query' | 'passage' };
  try {
    const vectors = await embedder.embed(texts, role);
    console.log(JSON.stringify({ id, vectors: vectors.map(v => Array.from(v)) }));
  } catch (error) {
    console.log(JSON.stringify({ id, error: error instanceof Error ? error.message : String(error) }));
  }
}

for await (const chunk of Bun.stdin.stream()) {
  buffered += decoder.decode(chunk, { stream: true });
  let newline: number;
  while ((newline = buffered.indexOf('\n')) >= 0) {
    const line = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    if (line) await handle(line);
  }
}
await embedder.dispose();
