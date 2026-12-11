// Stands in for src/services/vector/LocalEmbedder in the embedding child: the
// real class, with a transformers.js import that always fails, so the child
// sees a broken dependency (a missing package, an onnxruntime addon that will
// not load) without touching the real library.
import {
  LocalEmbedder as RealLocalEmbedder,
  type TransformersModule,
} from '../../../../src/services/vector/LocalEmbedder.js';
import type { EmbeddingModel } from '../../../../src/services/vector/models.js';

async function failToImport(): Promise<TransformersModule> {
  console.error('import-fails-embedder: library import attempted');
  throw new Error('simulated onnxruntime addon load failure');
}

export class LocalEmbedder extends RealLocalEmbedder {
  constructor(model: EmbeddingModel) {
    super(model, undefined, failToImport);
  }
}
