// Stands in for src/services/vector/LocalEmbedder in the embedding child: the
// real class, with a library that imports fine but whose from_pretrained
// always fails, so the child sees a model-load failure (a download error, an
// onnxruntime InferenceSession error) without onnxruntime or a download.
import {
  LocalEmbedder as RealLocalEmbedder,
  type TransformersModule,
} from '../../../../src/services/vector/LocalEmbedder.js';
import type { EmbeddingModel } from '../../../../src/services/vector/models.js';

async function failToLoadModel(): Promise<never> {
  console.error('model-load-fails-embedder: model load attempted');
  throw new Error('simulated model download failure');
}

async function importTransformers(): Promise<TransformersModule> {
  return {
    AutoTokenizer: { from_pretrained: failToLoadModel },
    AutoModel: { from_pretrained: failToLoadModel },
  };
}

export class LocalEmbedder extends RealLocalEmbedder {
  constructor(model: EmbeddingModel) {
    super(model, undefined, importTransformers);
  }
}
