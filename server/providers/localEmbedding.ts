import crypto from 'node:crypto';
import { EMBEDDING_DIMENSIONS, normalizeEmbeddingTo768 } from '../skills/types';

export const LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID = 'deterministic-hash-768';
export const LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID = 'deterministic-hash-768';
export const LOCAL_DETERMINISTIC_EMBEDDING_DIMENSIONS = EMBEDDING_DIMENSIONS;

/**
 * Computes a deterministic 768-dimensional L2-normalized embedding vector locally
 * with zero external API keys, using signed SHA-256 feature-hashing over word unigrams,
 * word bigrams, and character 3-grams.
 *
 * Uses the same canonical feature space (`deterministic-hash-768`) as offline seed embeddings
 * so pgvector cosine similarity remains coherent across seeded and newly ingested slices.
 */
export function computeLocalDeterministicEmbedding768(text: string): number[] {
  const raw = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const cleaned = (text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return raw;
  }

  const words = cleaned.split(/[^a-z0-9#\u4e00-\u9fff]+/).filter(Boolean);
  const features: Array<{ token: string; weight: number }> = [];

  for (let i = 0; i < words.length; i++) {
    features.push({ token: `w:${words[i]}`, weight: 2.0 });
    if (i + 1 < words.length) {
      features.push({ token: `bg:${words[i]}_${words[i + 1]}`, weight: 1.5 });
    }
  }

  const compact = cleaned.slice(0, 240);
  for (let i = 0; i <= compact.length - 3; i++) {
    features.push({ token: `c3:${compact.slice(i, i + 3)}`, weight: 0.4 });
  }

  if (features.length === 0 && compact.length > 0) {
    features.push({ token: `raw:${compact}`, weight: 1.0 });
  }

  for (const feat of features) {
    const digest = crypto.createHash('sha256').update(feat.token).digest();
    const bucketA = digest.readUInt16BE(0) % EMBEDDING_DIMENSIONS;
    const signA = ((digest[2] ?? 0) & 1) === 0 ? 1 : -1;
    const bucketB = digest.readUInt16BE(4) % EMBEDDING_DIMENSIONS;
    const signB = ((digest[6] ?? 0) & 1) === 0 ? 1 : -1;
    raw[bucketA] = (raw[bucketA] ?? 0) + signA * feat.weight;
    raw[bucketB] = (raw[bucketB] ?? 0) + signB * (feat.weight * 0.5);
  }

  return normalizeEmbeddingTo768(raw);
}

/**
 * Batch-computes deterministic 768-d vectors locally for zero-API-key fallback
 * or explicit `local_deterministic` embedding slot bindings.
 */
export function embedTextsLocally(texts: string[]): {
  vectors: number[][];
  modelId: string;
  embeddingSpaceId: string;
} {
  return {
    vectors: texts.map((t) => computeLocalDeterministicEmbedding768(t)),
    modelId: LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID,
    embeddingSpaceId: LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID,
  };
}
