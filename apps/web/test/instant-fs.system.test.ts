import { assert, describe, it } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { openSession, platform, seeAttached, type Viewport } from '@notrecode/web-testing'

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

describe('instant: the browser FileSystem layer', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a real folder handle is a FileSystem: write, read, list, stat, remove, and a path above the root is refused',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          // The probe runs in the page: it seeds a fresh OPFS folder (the same handle type the picker returns, no picker
          // UI in it) and drives the layer. `/@fs/` serves a file by absolute path from Vite.
          const probe = `/@fs${path.join(import.meta.dirname, 'fixtures', 'instant-fs-probe.ts')}`
          const { openAt } = yield* openSession('[]', { page: 'vite' })
          // The probe's own address is a page of the same origin: `/` would make Vite compile the whole app, which the probe
          // never uses and which took most of this test's minute on a loaded host.
          const page = yield* openAt(desktop, probe)
          yield* seeAttached(page, 'body')
          // An expression string, not a function: vitest's transform rewrites `import()` in the test's own module.
          const failures = yield* Effect.promise(() => page.evaluate<ReadonlyArray<string>>(`import(${JSON.stringify(probe)}).then((probe) => probe.run())`))
          assert.deepStrictEqual(failures, [])
        }).pipe(Effect.scoped),
      // Justified: Chromium boots and Vite serves the page before the probe runs.
      60_000,
    )
  })
})
