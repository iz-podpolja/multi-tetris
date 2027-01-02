import { resolve } from 'node:path';
import dts from 'vite-plugin-dts';
import { defineConfig } from 'vitest/config';

const entries = {
  client: resolve(import.meta.dirname, 'src/client.ts'),
  server: resolve(import.meta.dirname, 'src/server.ts'),
} as const;

type BuildTarget = keyof typeof entries;

function isBuildTarget(mode: string): mode is BuildTarget {
  return mode === 'client' || mode === 'server';
}

export default defineConfig(({ mode }) => {
  const target: BuildTarget = isBuildTarget(mode) ? mode : 'client';
  const isServer = target === 'server';

  return {
    plugins: [
      dts({
        tsconfigPath: './tsconfig.json',
        entryRoot: 'src',
        include: [`src/${target}.ts`],
        exclude: ['src/**/*.test.ts'],
        outDir: 'dist',
      }),
    ],
    build: {
      emptyOutDir: false,
      sourcemap: true,
      ssr: isServer,
      target: isServer ? 'node26' : 'es2024',
      lib: {
        entry: entries[target],
        formats: ['es'],
        fileName: () => `${target}.js`,
      },
      rolldownOptions: {
        external: isServer ? ['effect', 'ws', /^node:/] : ['effect'],
      },
    },
    test: {
      include: ['src/**/*.test.ts'],
    },
  };
});
