import 'dotenv/config';
import path from 'node:path';
import crypto from 'node:crypto';

const repoRoot = path.resolve(import.meta.dirname, '../../..');

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) {
    throw new Error(
      `Missing ${name}. Copy .env.example to .env and fill it in before starting the API.`,
    );
  }
  return value;
}

export const config = {
  port: Number(process.env.PORT ?? 4000),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  isProduction: process.env.NODE_ENV === 'production',
  webOrigin: process.env.WEB_ORIGIN ?? 'http://localhost:3000',

  /** Everything the app persists lives under these two local paths. */
  databasePath: process.env.DATABASE_PATH ?? path.join(repoRoot, 'data', 'app.db'),
  storageDir: process.env.STORAGE_DIR ?? path.join(repoRoot, 'storage'),
  modelCacheDir: process.env.MODEL_CACHE_DIR ?? path.join(repoRoot, '.cache', 'models'),

  /**
   * Where Ed25519 audit signing keys live. Outside SQLite by design: a key
   * stored in the database it protects secures nothing.
   */
  auditKeyDir: process.env.AUDIT_KEY_DIR ?? path.join(repoRoot, 'keys', 'audit'),
  /** PKCS#8 PEM injected directly, for deployments that mount secrets as env. */
  auditPrivateKeyPem: process.env.AUDIT_PRIVATE_KEY ?? '',

  sessionSecret:
    process.env.SESSION_SECRET ??
    (process.env.NODE_ENV === 'production'
      ? required('SESSION_SECRET')
      : crypto.randomBytes(32).toString('hex')),
  sessionTtlMs: 1000 * 60 * 60 * 24 * 14,

  /**
   * Which model writes the answers. Defaults to Ollama, which keeps retrieved
   * excerpts on this machine. There is no fallback between providers: a
   * misconfigured provider fails loudly rather than quietly sending documents
   * somewhere the operator did not choose.
   */
  llmProvider: (process.env.LLM_PROVIDER ?? 'ollama') as 'ollama' | 'gemini' | 'none',
  ollamaBaseUrl: process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434',
  ollamaModel: process.env.OLLAMA_MODEL ?? 'llama3.1:8b',

  /** Only read when LLM_PROVIDER=gemini. Never sent to the browser. */
  geminiApiKey: process.env.GEMINI_API_KEY ?? '',
  geminiModel: process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',

  embeddingProvider: (process.env.EMBEDDING_PROVIDER ?? 'local') as 'local' | 'voyage',
  localEmbeddingModel: process.env.LOCAL_EMBEDDING_MODEL ?? 'Xenova/bge-small-en-v1.5',
  voyageApiKey: process.env.VOYAGE_API_KEY ?? '',
  voyageModel: process.env.VOYAGE_MODEL ?? 'voyage-3.5-lite',
};

export type Config = typeof config;
