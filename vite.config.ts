import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  optimizeDeps: { exclude: ['manifold-3d'] },
  build: { target: 'es2022' },
  test: { environment: 'node', testTimeout: 120000, include: ['tests/**/*.test.ts'] },
} as any);
