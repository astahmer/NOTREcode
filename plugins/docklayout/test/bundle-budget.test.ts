import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { eagerGzip, layoutBudgets, measureLayout } from './bundle-size.ts'

describe('layout bundle', () => {
  // A real Vite build of the package takes a few seconds on a loaded machine.
  it.effect(
    'keeps what a shell imports at boot under budget, the key map, DOM reads and preset calls lazy',
    () =>
      Effect.gen(function* () {
        const chunks = yield* measureLayout({ entry: `${import.meta.dirname}/bundle-entry.ts` })
        const eager = chunks.filter(chunk => chunk.eager)
        const bytes = yield* eagerGzip(chunks)
        expect(bytes, `${bytes} B gz: ${JSON.stringify(eager.map(chunk => chunk.modules))}`).toBeLessThan(layoutBudgets.eagerGzipBytes)
        const eagerModules = eager.flatMap(chunk => chunk.modules)
        for (const lazyOnly of [
          'src/keys.ts',
          'src/dom.ts',
          'src/preset-calls.ts',
          'src/ui/tab-looks.ts',
          'src/ui/tab-fit.ts',
          'web-plugin/src/project-mark.ts',
          'runtime-contracts/src/layout-operations.ts',
        ])
          expect(
            eagerModules.filter(module => module === lazyOnly || module.endsWith(`/${lazyOnly}`)),
            lazyOnly,
          ).toEqual([])
      }),
    30_000,
  )
})
