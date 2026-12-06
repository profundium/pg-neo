import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/pool.ts',
    'src/cursor.ts',
    'src/stream.ts',
    'src/errors.ts',
    'src/protocol.ts',
    'src/types.ts',
    'src/connection-string.ts',
  ],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node20',
  fixedExtension: true,
})
