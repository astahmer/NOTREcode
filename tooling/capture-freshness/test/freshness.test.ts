import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { CaptureFreshness } from '../freshness.ts'

/**
 * The captures follow the code (r34): a view whose UI source changed since its pictures were taken is stale, and the
 * check names the command that retakes them. The stamp is a content hash of the plugin's UI files written by the capture
 * runners themselves, so a checkout, a rebase or a clock never makes a picture look fresh or stale.
 */

/** A scratch repository with one plugin view and its proofs:generate pair. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'capture-freshness-' })
  const write = (file: string, text: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), text)
    })
  yield* write('plugins/demo/src/ui/view.ts', 'export const view = 1\n')
  yield* write('verification/features/generated.json', JSON.stringify({ targets: [{ kind: 'panel', plugin: 'demo', id: 'demo.view' }], features: {} }))
  yield* write('apps/web/artifacts/generated/panel-demo-view-desktop.png', 'png')
  yield* write('apps/web/artifacts/generated/panel-demo-view-phone.webp', 'png')

  return { root, write }
})

describe('capture freshness', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('a view whose UI changed since its captures is stale, naming the command that retakes them', () =>
      Effect.gen(function* () {
        const { root, write } = yield* scratch
        const before = yield* CaptureFreshness.stale(root)
        assert.deepStrictEqual(
          before.map(group => group.key),
          ['panel:demo'],
          'a capture with no stamp is stale',
        )
        yield* CaptureFreshness.stamp({ root, kind: 'panel', plugins: ['demo'] })
        assert.deepStrictEqual(yield* CaptureFreshness.stale(root), [], 'stamped right after its captures: fresh')

        yield* write('plugins/demo/src/ui/view.ts', 'export const view = 2\n')
        const after = yield* CaptureFreshness.stale(root)
        assert.deepStrictEqual(
          after.map(group => group.key),
          ['panel:demo'],
        )
        assert.strictEqual(after[0]?.refresh, 'NOTRECODE_SCREENSHOTS=1 node --run proofs:generate -- --group panel:demo', 'retakes that group alone')
        assert.deepStrictEqual(after[0]?.captures, [
          'apps/web/artifacts/generated/panel-demo-view-desktop.png',
          'apps/web/artifacts/generated/panel-demo-view-phone.webp',
        ])
      }).pipe(Effect.scoped),
    )

    /**
     * proofs:generate takes the pictures, stamps, and only then writes the index naming the new targets: a stamp read
     * from the old index skipped every plugin the run covered for the first time, and the next check called its brand-new
     * pictures stale.
     */
    it.effect('stamps a group the runner covered for the first time, before the index names it', () =>
      Effect.gen(function* () {
        const { root, write } = yield* scratch
        yield* write('plugins/fresh/src/ui/view.ts', 'export const view = 1\n')
        yield* write('apps/web/artifacts/generated/panel-fresh-view-desktop.png', 'png')
        yield* write('apps/web/artifacts/generated/panel-fresh-view-phone.png', 'png')
        yield* CaptureFreshness.stamp({ root, kind: 'panel', plugins: ['demo', 'fresh'] })
        yield* write(
          'verification/features/generated.json',
          JSON.stringify({
            targets: [
              { kind: 'panel', plugin: 'demo', id: 'demo.view' },
              { kind: 'panel', plugin: 'fresh', id: 'fresh.view' },
            ],
            features: {},
          }),
        )
        assert.deepStrictEqual(yield* CaptureFreshness.stale(root), [])
      }).pipe(Effect.scoped),
    )

    /**
     * Every UI line retakes some group: with one shared stamps file, two lines that retook different groups conflicted in
     * it at every landing (2026-12-06). One file per group means they never touch the same file.
     */
    it.effect('stamps each group in its own file, and a stamp for one group writes no other group’s file', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, write } = yield* scratch
        yield* write('plugins/other/src/ui/view.ts', 'export const view = 1\n')
        yield* CaptureFreshness.stamp({ root, kind: 'panel', plugins: ['other'] })
        const otherFile = path.join(root, CaptureFreshness.stampsDir, 'panel.other.txt')
        const otherBefore = yield* fs.stat(otherFile)
        yield* CaptureFreshness.stamp({ root, kind: 'panel', plugins: ['demo'] })
        assert.deepStrictEqual((yield* fs.readDirectory(path.join(root, CaptureFreshness.stampsDir))).toSorted(), ['panel.demo.txt', 'panel.other.txt'])
        assert.match(yield* fs.readFileString(path.join(root, CaptureFreshness.stampsDir, 'panel.demo.txt')), /^[0-9a-f]{64}\n$/u)
        assert.deepStrictEqual((yield* fs.stat(otherFile)).mtime, otherBefore.mtime, 'stamping demo leaves other untouched')
        assert.deepStrictEqual(yield* CaptureFreshness.stale(root), [])
      }).pipe(Effect.scoped),
    )

    it.effect('a file outside the plugin UI leaves its captures fresh', () =>
      Effect.gen(function* () {
        const { root, write } = yield* scratch
        yield* CaptureFreshness.stamp({ root, kind: 'panel', plugins: ['demo'] })
        yield* write('plugins/demo/src/store.ts', 'export const store = 1\n')
        assert.deepStrictEqual(yield* CaptureFreshness.stale(root), [])
      }).pipe(Effect.scoped),
    )

    it.effect('a retired group loses its stamp, and a group with no stamp file is a no-op', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root } = yield* scratch
        yield* CaptureFreshness.stamp({ root, kind: 'panel', plugins: ['demo'] })
        const stampFile = path.join(root, CaptureFreshness.stampsDir, 'panel.demo.txt')
        assert.isTrue(yield* fs.exists(stampFile))
        yield* CaptureFreshness.forget({ root, kind: 'panel', plugins: ['demo', 'never-stamped'] })
        assert.isFalse(yield* fs.exists(stampFile))
      }).pipe(Effect.scoped),
    )
  })
})
