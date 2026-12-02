/// <reference types="vitest" />
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: { outDir: 'dist/web', emptyOutDir: true },
  server: { host: '127.0.0.1', port: 5173 },
  // agent worktrees live under .claude/: their copies of the tests are not this checkout's
  test: { exclude: ['**/node_modules/**', '**/dist/**', '.claude/**'] },
});
