import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { sandboxIndex, serveSandbox } from '../sandbox/serve.ts'
import { capturing, capturePicture, captureLink, captureViewport, matrixCells, matrixDirectory, matrixFile, sceneReady } from './scene-captures.ts'
import { decodeScreenshot, writeScreenshot } from '@notrecode/web-testing/screenshot-write'

/**
 * One scene in every cell it can be shown in — 1280 and 390, light and dark — the phone/desktop theme matrix of
 * `plans/sandbox.md` §5B and VISION §16.21. The scene id never changes between the four cells, so the only things that
 * differ between two pictures are the viewport and the scheme: a cell that also changed scene would prove nothing.
 *
 * This is controlled evidence, not a production preference: the canonical capture stays one dark picture per declared scene,
 * the canonical enumerator (`scene-captures.system.test.ts`) keeps naming it, and nothing here reaches the app.
 *
 * The folded sidebar's threads ride in the same browser: three scenes of `plugins/threads/ui/scenes.ts` — none, three and
 * twelve threads that run or need the person — each in the same four cells, written to `artifacts/collapsed-rail/` so a
 * person compares the rail before and after the section in the same room, and no scene boots a browser of its own (G14).
 */

/** The populated Health scene: two background failures, one of them recovered, with the doctor's report beside them. */
const scene = 'health-populated'

/** The scenes of a folded rail's threads: none, three and twelve of them. */
const railCases = ['threads-rail-none', 'threads-rail-three', 'threads-rail-twelve'] as const

/** The cells every scene of the matrix is drawn in, desktop pair first: the order the pictures are compared in. */
const viewports = ['1280', '390'] as const
const schemes = ['light', 'dark'] as const

/** Where a folded rail's picture lands: its own folder beside the scene captures, named from the case, the viewport and the scheme. */
const railFile = (options: { readonly root: string; readonly scene: string; readonly viewport: '1280' | '390'; readonly scheme: 'light' | 'dark' }) =>
  Effect.map(Path.Path, path =>
    path.join(options.root, 'artifacts', 'collapsed-rail', `${options.scene.replace(/^threads-rail-/u, 'rail-')}-${options.viewport}-${options.scheme}.webp`),
  )

/** Whether two pictures are the same bytes: a theme that painted leaves a different picture behind. */
const sameBytes = (one: Uint8Array, other: Uint8Array) => one.length === other.length && one.every((byte, index) => byte === other[index])

/** A picture's average channel value: a light cell must read brighter than its dark pair of the same scene and viewport. */
const brightness = (bytes: Uint8Array) =>
  Effect.promise(async () => {
    const decoded = await decodeScreenshot(bytes)
    let total = 0
    for (let at = 0; at < decoded.pixels.length; at += 4) total += (decoded.pixels[at] ?? 0) + (decoded.pixels[at + 1] ?? 0) + (decoded.pixels[at + 2] ?? 0)
    return total / Math.max(1, decoded.pixels.length * 0.75)
  })

describe('the matched scene matrix', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('resolves one scene id to four distinct links, one per viewport and scheme', () =>
      Effect.sync(() => {
        const cells = matrixCells(scene)
        assert.deepStrictEqual(
          cells.map(cell => cell.link),
          [
            '/?scene=health-populated&viewport=1280&scheme=light',
            '/?scene=health-populated&viewport=1280&scheme=dark',
            '/?scene=health-populated&viewport=390&scheme=light',
            '/?scene=health-populated&viewport=390&scheme=dark',
          ],
        )
        assert.deepStrictEqual(
          cells.map(cell => [cell.viewport, cell.scheme]),
          [
            ['1280', 'light'],
            ['1280', 'dark'],
            ['390', 'light'],
            ['390', 'dark'],
          ],
        )
        assert.strictEqual(new Set(cells.map(cell => cell.link)).size, 4, 'four cells, four URLs')
        for (const cell of cells) assert.strictEqual(new URL(cell.link, 'http://page.invalid').searchParams.get('scene'), scene)
        // The canonical per-scene capture does not move: no scheme asked for is the scheme it records.
        assert.strictEqual(captureLink(scene, '390'), '/?scene=health-populated&viewport=390&scheme=dark')
      }),
    )

    it.effect('names each cell after the scene, its viewport and its scheme, inside the matrix’s own directory', () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.join(import.meta.dirname, '..')
        const files = yield* Effect.forEach(matrixCells(scene), cell => matrixFile({ root, cell }))
        assert.deepStrictEqual(
          files.map(file => path.basename(file)),
          [
            'scene-health-populated-1280-light.webp',
            'scene-health-populated-1280-dark.webp',
            'scene-health-populated-390-light.webp',
            'scene-health-populated-390-dark.webp',
          ],
        )
        for (const file of files) assert.strictEqual(path.dirname(file), path.join(root, 'artifacts', matrixDirectory))
      }),
    )
  })

  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'draws the worked scene and a folded rail’s three in all four cells — its own viewport, its own scheme, its own pixels — and writes the pictures only under NOTRECODE_SCREENSHOTS=1',
      () =>
        Effect.gen(function* () {
          const pages = yield* serveSandbox()
          const index = yield* sandboxIndex()
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const root = path.join(import.meta.dirname, '..')
          const declared = index.flatMap(entry => entry.scenes.scenes).find(found => found.id === scene)
          assert.isDefined(declared, `the scene index declares ${scene}; the matrix picks a real populated fixture, never an invented id`)
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )
          const cells = matrixCells(scene)
          const drawn: Array<{ readonly cell: (typeof cells)[number]; readonly bytes: Uint8Array; readonly file: string }> = []
          for (const cell of cells) {
            const page = yield* Effect.acquireRelease(
              Effect.promise(async () => {
                const opened = await browser.newPage({ viewport: captureViewport(cell.viewport), reducedMotion: 'reduce', colorScheme: cell.scheme })
                await opened.goto(`${pages.url}${cell.link}`)
                return opened
              }),
              (page: Page) => Effect.promise(() => page.close()),
            )
            yield* sceneReady(page, declared)
            // The scene's own mount: the island draws the fixture, and the marker names the scene it drew.
            yield* Effect.promise(() => page.locator(`#scene-frame [data-scene-island="${scene}"]`).waitFor({ state: 'attached', timeout: 0 }))
            const frame = yield* Effect.promise(() =>
              page.locator('#scene-frame').evaluate(element => ({
                scene: element.getAttribute('data-scene'),
                viewport: element.getAttribute('data-viewport'),
              })),
            )
            assert.strictEqual(frame.scene, scene, `${cell.viewport}/${cell.scheme}: the frame still names the one scene`)
            assert.strictEqual(frame.viewport, cell.viewport, `${cell.viewport}/${cell.scheme}: the frame is the cell's viewport`)
            const scheme = yield* Effect.promise(() => page.locator('html').evaluate(element => element.getAttribute('data-scheme')))
            assert.strictEqual(scheme, cell.scheme, `${cell.viewport}/${cell.scheme}: the page painted the cell's scheme`)
            const bytes = yield* capturePicture(page, cell.viewport)
            const file = yield* matrixFile({ root, cell })
            if (capturing) {
              yield* fs.makeDirectory(path.dirname(file), { recursive: true })
              yield* writeScreenshot({ file, bytes })
              assert.isTrue(yield* fs.exists(file), `${path.basename(file)} is on disk after writing it`)
            }
            drawn.push({ cell, bytes, file })
          }
          assert.lengthOf(drawn, 4, 'four cells were drawn')
          // Each pair differs by the theme alone: same scene, same viewport, one picture per scheme.
          for (const viewport of ['1280', '390'] as const) {
            const light = drawn.find(entry => entry.cell.viewport === viewport && entry.cell.scheme === 'light')
            const dark = drawn.find(entry => entry.cell.viewport === viewport && entry.cell.scheme === 'dark')
            assert.isDefined(light, `${viewport}: the matrix drew its light cell`)
            assert.isDefined(dark, `${viewport}: the matrix drew its dark cell`)
            assert.isFalse(
              sameBytes(light.bytes, dark.bytes),
              `${light.cell.scene}: the ${light.cell.viewport} light and dark cells are one picture, so no theme painted`,
            )
            assert.isAbove(
              yield* brightness(light.bytes),
              yield* brightness(dark.bytes),
              `${light.cell.scene}: the ${light.cell.viewport} light cell reads darker than its dark pair`,
            )
          }
          // A folded sidebar's threads, in the same four cells: the rail's own section over a rail folded at 1280, and the
          // same island re-framed at 390, where a phone opens its Search screen instead of a rail.
          const railed: Array<{
            readonly scene: (typeof railCases)[number]
            readonly viewport: '1280' | '390'
            readonly scheme: 'light' | 'dark'
            readonly bytes: Uint8Array
          }> = []
          for (const railScene of railCases) {
            const railDeclared = index.flatMap(entry => entry.scenes.scenes).find(found => found.id === railScene)
            assert.isDefined(railDeclared, `the scene index declares ${railScene}`)
            for (const viewport of viewports) {
              for (const scheme of schemes) {
                const page = yield* Effect.acquireRelease(
                  Effect.promise(async () => {
                    const opened = await browser.newPage({ viewport: captureViewport(viewport), reducedMotion: 'reduce', colorScheme: scheme })
                    await opened.goto(`${pages.url}${captureLink(railScene, viewport, scheme)}`)
                    return opened
                  }),
                  (opened: Page) => Effect.promise(() => opened.close()),
                )
                yield* sceneReady(page, railDeclared)
                const frame = yield* Effect.promise(() =>
                  page
                    .locator('#scene-frame')
                    .evaluate(element => ({ scene: element.getAttribute('data-scene'), viewport: element.getAttribute('data-viewport') })),
                )
                assert.strictEqual(frame.scene, railScene, `${railScene} ${viewport}/${scheme}: the frame names the case`)
                assert.strictEqual(frame.viewport, viewport, `${railScene} ${viewport}/${scheme}: the frame is the cell's viewport`)
                const bytes = yield* capturePicture(page, viewport)
                const file = yield* railFile({ root, scene: railScene, viewport, scheme })
                if (capturing) {
                  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
                  yield* writeScreenshot({ file, bytes })
                  assert.isTrue(yield* fs.exists(file), `${path.basename(file)} is on disk after writing it`)
                  // The desktop dark cell is also the scene's canonical capture (`scene-captures.system.test.ts` asks every
                  // declared scene for one), so the two names never disagree about the same picture.
                  if (viewport === '1280' && scheme === 'dark') {
                    yield* writeScreenshot({ file: path.join(root, 'artifacts', `scene-${railScene}-1280-dark.webp`), bytes })
                  }
                }
                railed.push({ scene: railScene, viewport, scheme, bytes })
              }
            }
          }
          assert.lengthOf(railed, railCases.length * viewports.length * schemes.length, 'every case drew its four cells')
          // A light cell is not its dark pair: a theme that painted leaves a different picture.
          for (const railScene of railCases) {
            for (const viewport of viewports) {
              const light = railed.find(entry => entry.scene === railScene && entry.viewport === viewport && entry.scheme === 'light')
              const dark = railed.find(entry => entry.scene === railScene && entry.viewport === viewport && entry.scheme === 'dark')
              assert.isDefined(light, `${railScene} ${viewport}: the light cell drew`)
              assert.isDefined(dark, `${railScene} ${viewport}: the dark cell drew`)
              assert.isFalse(sameBytes(light.bytes, dark.bytes), `${railScene} ${viewport}: light and dark are one picture, so no theme painted`)
            }
          }
        }),
      300_000,
    )
  })
})
