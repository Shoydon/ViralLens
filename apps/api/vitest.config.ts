import path from 'node:path';
import { defineConfig } from 'vitest/config';

const tmp = path.resolve(import.meta.dirname, '.test-tmp');

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Tests get their own database and storage root, never the dev one.
    env: {
      DATABASE_PATH: path.join(tmp, 'test.db'),
      STORAGE_DIR: path.join(tmp, 'storage'),
      SESSION_SECRET: 'test-secret-value-for-signing-sessions',
      EMBEDDING_PROVIDER: 'local',
      // No language model during tests: overview generation must never reach
      // the network, and must not require a local Ollama to be running.
      LLM_PROVIDER: 'none',
      NODE_ENV: 'test',
      AUDIT_KEY_DIR: path.join(tmp, 'keys'),
    },
    fileParallelism: false,
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
