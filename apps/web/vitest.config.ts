import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, 'src') },
  },
  test: {
    // Node only: these cover the pure integrity vocabulary and aggregation,
    // which is where this logic can actually be wrong. Rendering is checked
    // against the running app.
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
