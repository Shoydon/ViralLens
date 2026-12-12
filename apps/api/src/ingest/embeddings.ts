import { config } from '../config.js';
import { normalize } from '../lib/vectors.js';

export interface EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

/**
 * Runs the embedding model inside this process via ONNX. Nothing about the
 * document ever leaves the machine, which is the whole point: the only
 * network call the app makes is the answer generation, with the handful of
 * excerpts the user's question actually matched.
 */
class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly id = `local:${config.localEmbeddingModel}`;
  readonly dimensions = 384;

  // bge models are trained with an asymmetric query prefix.
  private static readonly QUERY_PREFIX =
    'Represent this sentence for searching relevant passages: ';

  private pipelinePromise: Promise<(input: string[], options: Record<string, unknown>) => Promise<{ tolist(): number[][] }>> | null =
    null;

  private async getPipeline() {
    if (!this.pipelinePromise) {
      this.pipelinePromise = (async () => {
        const { pipeline, env } = await import('@huggingface/transformers');
        env.cacheDir = config.modelCacheDir;
        env.allowLocalModels = true;
        const extractor = await pipeline('feature-extraction', config.localEmbeddingModel, {
          dtype: 'q8',
        });
        return (input: string[], options: Record<string, unknown>) =>
          extractor(input, options) as unknown as Promise<{ tolist(): number[][] }>;
      })();
    }
    return this.pipelinePromise;
  }

  private async embed(texts: string[]): Promise<number[][]> {
    const extractor = await this.getPipeline();
    const out: number[][] = [];
    const batchSize = 8;
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize).map((text) => text.slice(0, 8000));
      const result = await extractor(batch, { pooling: 'mean', normalize: true });
      out.push(...result.tolist());
    }
    return out;
  }

  embedDocuments(texts: string[]): Promise<number[][]> {
    return this.embed(texts);
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.embed([LocalEmbeddingProvider.QUERY_PREFIX + text]);
    if (!vector) throw new Error('Embedding model returned no vector');
    return vector;
  }
}

class VoyageEmbeddingProvider implements EmbeddingProvider {
  readonly id = `voyage:${config.voyageModel}`;
  readonly dimensions = 1024;

  private async call(texts: string[], inputType: 'document' | 'query'): Promise<number[][]> {
    const response = await fetch('https://api.voyageai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.voyageApiKey}`,
      },
      body: JSON.stringify({ input: texts, model: config.voyageModel, input_type: inputType }),
    });
    if (!response.ok) {
      throw new Error(`Voyage embeddings failed (${response.status}): ${await response.text()}`);
    }
    const payload = (await response.json()) as { data: { embedding: number[]; index: number }[] };
    return payload.data
      .sort((a, b) => a.index - b.index)
      .map((item) => normalize(item.embedding));
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 64) {
      out.push(...(await this.call(texts.slice(i, i + 64), 'document')));
    }
    return out;
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.call([text], 'query');
    if (!vector) throw new Error('Voyage returned no vector');
    return vector;
  }
}

let provider: EmbeddingProvider | null = null;

/** Seam for tests, so retrieval can be exercised without loading a model. */
export function setEmbeddingProvider(next: EmbeddingProvider | null): void {
  provider = next;
}

export function getEmbeddingProvider(): EmbeddingProvider {
  if (!provider) {
    provider =
      config.embeddingProvider === 'voyage' && config.voyageApiKey
        ? new VoyageEmbeddingProvider()
        : new LocalEmbeddingProvider();
  }
  return provider;
}
