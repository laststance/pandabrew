import { defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: {
    semi: false,
    singleQuote: true,
    ignorePatterns: ['pnpm-lock.yaml', 'website/.source/**', 'website/.next/**'],
  },
  lint: {
    ignorePatterns: ['dist/**', 'website/**'],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  pack: {
    entry: ['src/bin.ts'],
    format: ['esm'],
    dts: false,
    // The published package has no runtime dependencies: everything is bundled into dist/.
    deps: { alwaysBundle: [/.*/] },
  },
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
})
