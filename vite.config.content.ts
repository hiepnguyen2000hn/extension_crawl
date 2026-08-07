import { defineConfig } from 'vite'
import { resolve } from 'path'

// Chrome content scripts are always executed as classic scripts — they cannot
// use "type": "module" the way the background service worker can. If content.ts
// shares an import with another entry (popup/background), Vite/Rollup extracts
// it into a separate chunk and emits a top-level `import` statement in
// content.js, which throws a SyntaxError in the classic-script context and
// silently kills the whole file (no listener ever registers). Building it here
// as a standalone IIFE forces Rollup to inline everything, so content.js never
// contains an import/export statement.
export default defineConfig({
  base: '',
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    rollupOptions: {
      input: resolve(__dirname, 'src/content/content.ts'),
      output: {
        format: 'iife',
        entryFileNames: 'content/content.js',
      },
    },
  },
})
