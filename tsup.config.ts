import { defineConfig } from 'tsup';

/** One ESM build: the library (browser and Node) and the CLI. */
export default defineConfig({
  entry: { index: 'src/index.ts', 'cli/main': 'src/cli/main.ts' },
  format: ['esm'],
  dts: { entry: { index: 'src/index.ts' } },
  splitting: true,
  treeshake: true,
  clean: false,
  target: 'es2022',
  platform: 'neutral',
  external: [/^node:/],
});
