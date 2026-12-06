import { defineConfig } from 'tsdown'

const CJS_DEFAULT_REEXPORT_CHUNKS = new Set(['pool.cjs', 'cursor.cjs', 'stream.cjs', 'types.cjs'])

export default defineConfig({
  entry: ['src/index.ts', 'src/pool.ts', 'src/cursor.ts', 'src/stream.ts', 'src/types.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node20',
  fixedExtension: true,
  cjsDefault: true,
  plugins: [
    {
      name: 'compat-cjs-default-assign',
      generateBundle(_options, bundle) {
        for (const [fileName, chunk] of Object.entries(bundle)) {
          if (
            chunk.type === 'chunk' &&
            CJS_DEFAULT_REEXPORT_CHUNKS.has(fileName) &&
            !chunk.code.includes('module.exports = Object.assign')
          ) {
            chunk.code +=
              '\nif (exports.default !== undefined) { module.exports = Object.assign(exports.default, exports); }\n'
          }
        }
      },
    },
  ],
})
