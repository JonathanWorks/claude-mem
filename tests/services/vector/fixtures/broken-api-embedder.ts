// Stands in for src/services/vector/LocalEmbedder in the embedding child: the
// real class, with a transformers.js import that resolves but no longer has
// AutoTokenizer or AutoModel, as after an API-shape change in the library.
import {
  LocalEmbedder as RealLocalEmbedder,
  type TransformersModule,
} from '../../../../src/services/vector/LocalEmbedder.js';
import type { EmbeddingModel } from '../../../../src/services/vector/models.js';

async function importChangedApi(): Promise<TransformersModule> {
  console.error('broken-api-embedder: library import resolved without AutoTokenizer');
  return {} as TransformersModule;
}

export class LocalEmbedder extends RealLocalEmbedder {
  constructor(model: EmbeddingModel) {
    super(model, undefined, importChangedApi);
  }
}
