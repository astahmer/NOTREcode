import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { CaptureFreshness } from '../../../tooling/capture-freshness/freshness.ts'
import { SceneIndex } from '@notrecode/web-testing/scenes/discovery'
import { sceneIsland } from '../sandbox/islands.ts'
import { sandboxIndex, serveSandbox } from '../sandbox/serve.ts'
import {
  captureFile,
  captureLink,
  capturedPlugin,
  capturing,
  capturePicture,
  captureViewport,
  captureScheme,
  islandShows,
  sceneClock,
  sceneReady,
} from './scene-captures.ts'
import { writeScreenshot } from '@notrecode/web-testing/screenshot-write'

/**
 * One capture per scene, named after its stable id (`plans/sandbox.md` §5B; §5, "a capture per plugin, by scene id"): the
 * picture a feature reference and the docs embed derive from the declarations alone, so a scene that gains or renames an id
 * gains or renames its picture, and two scenes can never share one.
 *
 * Only `NOTRECODE_SCREENSHOTS=1` writes, through the app's own writer (`screenshot-write.ts`: under 0.1 % changed pixels the
 * committed picture stays). A normal run still proves the picture would frame the real island — every scene opens at its
 * declared viewport, in dark, until the scene's own state is drawn — and writes no file.
 */

const appRoot = (path: Effect.Success<typeof Path.Path>) => path.join(import.meta.dirname, '..')

const committedFile = Effect.fn('scene committed file')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem

  return (yield* fs.exists(file)) ? file : file.replace(/\.webp$/u, '.png')
})

/** Whether two pictures are the same bytes: a capture that repeats another proves nothing about its own scene. */
const samePicture = (one: Uint8Array, other: Uint8Array) => one.length === other.length && one.every((byte, index) => byte === other[index])

/** The pixel size a captured PNG declares in its header: the picture's own edges, which the box assertions read. */
const pictureSize = (bytes: Uint8Array) => {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: header.getUint32(16), height: header.getUint32(20) }
}

describe('the scene captures', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('names one WebP per scene by its stable id, at its declared viewport and the canonical scheme', () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const index = yield* SceneIndex.discover(path.resolve(import.meta.dirname, '../../..'))
        const scenes = index.flatMap(entry => entry.scenes.scenes)
        const files = yield* Effect.forEach(scenes, scene =>
          captureFile({ root: appRoot(path), scene: scene.id, viewport: scene.viewport === 'phone' ? '390' : '1280', scheme: captureScheme }),
        )
        const names = files.map(file => path.basename(file))
        // Derived from the index, not pinned: a pinned list went stale at 50 names while plugins declared 111 scenes, and
        // every new scene failed this test for a reason that had nothing to do with its picture.
        assert.deepStrictEqual(
          names,
          scenes.map(scene => `scene-${scene.id}-${scene.viewport === 'phone' ? 390 : 1280}-dark.webp`),
        )
        assert.include(names, 'scene-health-loading-1280-dark.webp')
        assert.include(names, 'scene-health-phone-390-dark.webp')
        assert.strictEqual(new Set(names).size, names.length, 'two scenes never share a capture')
        for (const file of files) assert.strictEqual(path.dirname(file), path.join(appRoot(path), 'artifacts'))
      }),
    )

    /**
     * The file, not just its name: the naming check above derives every name from the declarations alone, so it keeps
     * passing while a scene's committed picture is gone and the docs and the feature references embed a broken picture. This
     * reads the disk where the writer puts a capture (`captureFile`, same viewport and scheme), opens no browser and
     * writes nothing, so a normal run requires the evidence without refreshing it.
     *
     * Terminal-only declarations stay out: a plugin the viewer cannot mount (the TUI Config screen) has no page to
     * photograph, so requiring a capture for it would demand a picture nobody can take.
     */
    it.effect('requires a committed capture for every web-mountable scene', () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const repository = path.resolve(import.meta.dirname, '../../..')
        const index = yield* SceneIndex.discover(repository)
        const root = appRoot(path)
        const mounted = index.filter(entry => sceneIsland(entry.scenes.plugin) !== undefined).flatMap(entry => entry.scenes.scenes)
        assert.isAtLeast(mounted.length, 1, 'the index declares web-mountable scenes to require committed captures for')
        for (const scene of mounted) {
          const file = yield* captureFile({
            root,
            scene: scene.id,
            viewport: scene.viewport === 'phone' ? '390' : '1280',
            scheme: captureScheme,
          })
          const info = yield* fs.stat(yield* committedFile(file)).pipe(Effect.option)
          assert.isTrue(
            Option.isSome(info) && info.value.type === 'File' && Number(info.value.size) > 0,
            `${scene.id}: no committed capture at ${path.relative(repository, file)} — write it with \`NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run --project system apps/web/test/scene-captures.system.test.ts\``,
          )
        }
      }),
    )

    it.effect('builds each link from the scene id and its declared viewport: a capture and a person load one page', () =>
      Effect.sync(() => {
        assert.strictEqual(captureLink('health-loading', '1280'), '/?scene=health-loading&viewport=1280&scheme=dark')
        assert.strictEqual(captureLink('health-phone', '390'), '/?scene=health-phone&viewport=390&scheme=dark')
        assert.deepStrictEqual(captureViewport('390'), { width: 390, height: 844 })
        assert.deepStrictEqual(captureViewport('1280'), { width: 1280, height: 800 })
      }),
    )
  })

  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'opens every scene at its own viewport until its state is drawn, proves each phone page is its own island, and writes its WebP only under NOTRECODE_SCREENSHOTS=1',
      () =>
        Effect.gen(function* () {
          const pages = yield* serveSandbox()
          const index = yield* sandboxIndex()
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const root = appRoot(path)
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )
          const scenePage = (viewport: '1280' | '390') =>
            Effect.acquireRelease(
              Effect.promise(async () => {
                const opened = await browser.newPage({ viewport: captureViewport(viewport), reducedMotion: 'reduce', colorScheme: 'dark' })
                await opened.clock.setFixedTime(sceneClock)
                return opened
              }),
              (page: Page) => Effect.promise(() => page.close()),
            )
          // One page per viewport: a scene is a fresh navigation, so reusing the page saves 249 context creations while
          // every scene still starts from a clean document.
          const desktopPage = yield* scenePage('1280')
          const phonePage = yield* scenePage('390')
          const written: Array<{ readonly file: string; readonly report: string }> = []
          // The phone captures of this run: a phone page is its scene's island, so no two of them may be the same picture.
          const phone: Array<{ readonly scene: string; readonly file: string; readonly bytes: Uint8Array }> = []
          // A plugin with no web island (the TUI Config screen) declares terminal scenes: the web viewer cannot mount them.
          const mounted = index.filter(entry => sceneIsland(entry.scenes.plugin) !== undefined && capturedPlugin(entry.scenes.plugin))
          const drawn = mounted.flatMap(entry => entry.scenes.scenes)
          for (const found of drawn) {
            const viewport = found.viewport === 'phone' ? '390' : '1280'
            const page = viewport === '390' ? phonePage : desktopPage
            yield* Effect.promise(() => page.goto(`${pages.url}${captureLink(found.id, viewport)}`))
            yield* sceneReady(page, found)
            const file = yield* captureFile({ root, scene: found.id, viewport, scheme: captureScheme })
            // A normal run writes nothing: only a phone page compares pixels, and only a capture run needs every picture.
            let report = 'not written'
            if (viewport === '390' || capturing) {
              const bytes = yield* capturePicture(page, viewport)
              if (viewport === '390') {
                // The scene root is the frame the viewer draws the island into, and a phone page makes its box the island's.
                const top = yield* Effect.promise(() => page.locator('#scene-frame').evaluate(frame => frame.getBoundingClientRect().top))
                assert.isBelow(
                  top,
                  captureViewport(viewport).height,
                  `${found.id}: the scene root starts inside the 390 × 844 viewport, not below a list that fills it`,
                )
                phone.push({ scene: found.id, file: capturing ? file : yield* committedFile(file), bytes })
              }
              if (capturing) report = yield* writeScreenshot({ file, bytes })
            }
            written.push({ file, report })
          }
          assert.lengthOf(written, drawn.length)
          if (capturing) for (const capture of written) assert.isTrue(yield* fs.exists(capture.file), `${capture.file} exists after writing it`)
          // Every scene was just retaken from the UI on disk: the stamp `captures:check` compares the next change against.
          if (capturing) yield* CaptureFreshness.stamp({ root: path.resolve(root, '../..'), kind: 'scene', plugins: mounted.map(entry => entry.scenes.plugin) })
          // A run narrowed to a few plugins compares the phone pictures it took; the whole run needs two to compare at all.
          if (capturedPlugin('')) assert.isAtLeast(phone.length, 2, 'the index declares more than one phone scene to compare')
          // Every phone capture is its own picture, in this run and in the committed file: nine identical list screenshots
          // were what a scene below the fold left behind, and a name-only check could not tell them apart.
          for (const [one, other] of phone.flatMap((one, here) => phone.slice(here + 1).map(other => [one, other] as const))) {
            assert.isFalse(
              samePicture(one.bytes, other.bytes),
              `${one.scene} and ${other.scene} captured the same pixels in this run: a phone page is its scene's island`,
            )
            const committed = yield* fs.readFile(one.file)
            const beside = yield* fs.readFile(other.file)
            assert.isFalse(
              samePicture(committed, beside),
              `${path.basename(one.file)} and ${path.basename(other.file)} are one picture on disk: re-record them with NOTRECODE_SCREENSHOTS=1`,
            )
          }
        }),
      120_000,
    )

    /**
     * The picture of a phone scene is the island, edge to edge: its top edge is the island's top as the page lays it out,
     * and its other edges are the island's box. A 390 × 844 viewport capture got the top right and spent the rest of the
     * picture on the empty page below a 295-px island — nine phone captures that framed a phone, only one of which was
     * taller than its own content — and cut the one island taller than the screen.
     */
    it.effect(
      'captures each phone scene as its island’s own box, not the 390 × 844 viewport around it',
      () =>
        Effect.gen(function* () {
          const pages = yield* serveSandbox()
          const index = yield* sandboxIndex()
          // Only a plugin the viewer mounts draws an island to measure: a terminal or unwired plugin's phone scene has none.
          const phone = index
            .filter(entry => sceneIsland(entry.scenes.plugin) !== undefined)
            .flatMap(entry => entry.scenes.scenes)
            .filter(scene => scene.viewport === 'phone')
          assert.isAtLeast(phone.length, 2, 'the index declares more than one phone scene')
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )
          for (const found of phone) {
            const page = yield* Effect.acquireRelease(
              Effect.promise(async () => {
                const opened = await browser.newPage({ viewport: captureViewport('390'), reducedMotion: 'reduce', colorScheme: 'dark' })
                await opened.goto(`${pages.url}${captureLink(found.id, '390')}`)
                return opened
              }),
              (page: Page) => Effect.promise(() => page.close()),
            )
            yield* sceneReady(page, found)
            // An island a phone hides on purpose has no box: its picture is the empty frame it leaves, edge to edge.
            if (!(yield* Effect.promise(() => islandShows(page)))) {
              const hidden = pictureSize(yield* capturePicture(page, '390'))
              const frame = yield* Effect.promise(() => page.locator('#scene-frame').boundingBox())
              assert.isNotNull(frame, `${found.id}: the page draws the frame a hidden island leaves`)
              assert.isAtMost(Math.abs(hidden.width - frame.width), 1, `${found.id}: the picture is the frame's ${frame.width} px width`)
              assert.isAtMost(Math.abs(hidden.height - frame.height), 1, `${found.id}: the picture is the frame's ${frame.height} px height`)
              continue
            }
            // The island the plugin mounted into the frame: its own box is what the picture has to be.
            const box = yield* Effect.promise(() => page.locator('#scene-frame [data-scene-island]').boundingBox())
            assert.isNotNull(box, `${found.id}: the page marks the island whose box the picture has to be`)
            const picture = pictureSize(yield* capturePicture(page, '390'))
            assert.isAtMost(box.y, 1, `${found.id}: the island starts at the picture's top edge, at ${box.y} px from it`)
            assert.isAtMost(Math.abs(picture.width - box.width), 1, `${found.id}: the picture is ${box.width} px wide, the island's own width`)
            assert.isAtMost(
              Math.abs(picture.height - box.height),
              1,
              `${found.id}: the picture is the island's ${box.height} px box, not the ${captureViewport('390').height} px viewport around it`,
            )
          }
        }),
      120_000,
    )
  })
})
