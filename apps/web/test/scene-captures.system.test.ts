import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Context, Effect, Exit, FileSystem, Layer, Option, Path } from 'effect'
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

/** The cases that share the scenes: one page after the other, so no case holds more than a quarter or a third of them. */
const desktopShares = [0, 1, 2, 3]
/** Fewer phone scenes, but each one takes its picture: that is most of the time a phone scene costs on a busy host. */
const phoneShares = [0, 1, 2]

/** A phone page's picture in this run, and the file that holds the committed one. */
interface PhoneShot {
  readonly scene: string
  readonly file: string
  readonly bytes: Uint8Array
}

/** Every plugin's declared scenes. Reading them loads each plugin's scene file, which took over 10 s on a busy host. */
class Declared extends Context.Service<Declared>()('test/scene-captures/Declared', {
  make: Effect.gen(function* () {
    const path = yield* Path.Path

    return { index: yield* SceneIndex.discover(path.resolve(import.meta.dirname, '../../..')) }
  }),
}) {
  static readonly layer = Layer.effect(this, this.make)
}

/** The viewer the browser cases open, built and served once, with one Chromium, and what they opened so far. */
class Viewer extends Context.Service<Viewer>()('test/scene-captures/Viewer', {
  make: Effect.gen(function* () {
    const pages = yield* serveSandbox()
    const index = yield* sandboxIndex()
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch()),
      closed => Effect.promise(() => closed.close()),
    )
    // A plugin with no web island (the TUI Config screen) declares terminal scenes: the web viewer cannot mount them.
    const mounted = index.filter(entry => sceneIsland(entry.scenes.plugin) !== undefined && capturedPlugin(entry.scenes.plugin))
    const opened: Array<string> = []
    // A phone page is its scene's island, so no two phone pictures may be the same: the last case compares them all.
    const phone: Array<PhoneShot> = []

    return { url: pages.url, browser, mounted, drawn: mounted.flatMap(entry => entry.scenes.scenes), opened, phone }
  }),
}) {
  static readonly layer = Layer.effect(this, this.make)
}

/** One page at a viewport. A scene is a fresh navigation, so a page is reused while every scene starts from a clean document. */
const scenePage = Effect.fn('scene page')(function* (viewport: '1280' | '390') {
  const { browser } = yield* Viewer

  return yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const page = await browser.newPage({ viewport: captureViewport(viewport), reducedMotion: 'reduce', colorScheme: 'dark' })
      await page.clock.setFixedTime(sceneClock)
      return page
    }),
    page => Effect.promise(() => page.close()),
  )
})

/** Opens a scene and waits until its own state is drawn. */
const openScene = Effect.fn('scene open')(function* (page: Page, scene: Parameters<typeof sceneReady>[1], viewport: '1280' | '390') {
  const { url, opened } = yield* Viewer
  yield* Effect.promise(() => page.goto(`${url}${captureLink(scene.id, viewport)}`))
  yield* sceneReady(page, scene)
  opened.push(scene.id)
})

/** Writes a picture where its scene's capture lives, and proves the file is there. */
const writeCapture = Effect.fn('scene capture write')(function* (file: string, bytes: Uint8Array) {
  const fs = yield* FileSystem.FileSystem
  yield* writeScreenshot({ file, bytes })
  assert.isTrue(yield* fs.exists(file), `${file} exists after writing it`)
})

/**
 * The picture of a phone scene is the island, edge to edge: its top edge is the island's top as the page lays it out,
 * and its other edges are the island's box. A 390 × 844 viewport capture got the top right and spent the rest of the
 * picture on the empty page below a 295-px island — nine phone captures that framed a phone, only one of which was
 * taller than its own content — and cut the one island taller than the screen.
 */
const assertIslandBox = Effect.fn('scene island box')(function* (page: Page, scene: string, bytes: Uint8Array) {
  const picture = pictureSize(bytes)
  // An island a phone hides on purpose has no box: its picture is the empty frame it leaves, edge to edge.
  if (!(yield* Effect.promise(() => islandShows(page)))) {
    const frame = yield* Effect.promise(() => page.locator('#scene-frame').boundingBox())
    assert.isNotNull(frame, `${scene}: the page draws the frame a hidden island leaves`)
    assert.isAtMost(Math.abs(picture.width - frame.width), 1, `${scene}: the picture is the frame's ${frame.width} px width`)
    assert.isAtMost(Math.abs(picture.height - frame.height), 1, `${scene}: the picture is the frame's ${frame.height} px height`)
    return
  }
  // The island the plugin mounted into the frame: its own box is what the picture has to be.
  const box = yield* Effect.promise(() => page.locator('#scene-frame [data-scene-island]').boundingBox())
  assert.isNotNull(box, `${scene}: the page marks the island whose box the picture has to be`)
  assert.isAtMost(box.y, 1, `${scene}: the island starts at the picture's top edge, at ${box.y} px from it`)
  assert.isAtMost(Math.abs(picture.width - box.width), 1, `${scene}: the picture is ${box.width} px wide, the island's own width`)
  assert.isAtMost(
    Math.abs(picture.height - box.height),
    1,
    `${scene}: the picture is the island's ${box.height} px box, not the ${captureViewport('390').height} px viewport around it`,
  )
})

describe('the scene captures', () => {
  // Named, like the block below, so the scene files are loaded before the first case and not inside its time.
  it.layer(Declared.layer.pipe(Layer.provideMerge(NodeServices.layer)), { timeout: '60 seconds' })('from the declarations', it => {
    it.effect('names one WebP per scene by its stable id, at its declared viewport and the canonical scheme', () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const { index } = yield* Declared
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
        const { index } = yield* Declared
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

  // The block has a name so the viewer is bundled before its first case: an unnamed layer is built inside that case, and
  // the first quarter of the scenes then took 72 s on a busy host, where the other three took 21 to 31 s.
  // It keeps the 120 s the bundling had inside a case: over 60 s once on a host that was swapping.
  it.layer(Viewer.layer.pipe(Layer.provideMerge(NodeServices.layer)), { excludeTestServices: true, timeout: '120 seconds' })('in one viewer', it => {
    it.effect('counts a scene as drawn only once its own content is on screen, and holds a scene that draws nothing to that', () =>
      Effect.gen(function* () {
        const page = yield* scenePage('390')
        const frame = (island: string) =>
          Effect.promise(() => page.setContent(`<main id="scene-frame" data-scene-mount="mounted"><div data-scene-island>${island}</div></main>`))
        const ready = (scene: { readonly drawsNothing?: string; readonly state?: 'loading' }) =>
          Effect.map(Effect.exit(sceneReady(page, { id: 'chip', state: 'populated', ...scene }, 100)), exit =>
            Exit.isFailure(exit) ? Cause.pretty(exit.cause) : 'drawn',
          )

        // What a chip draws while its read has not left, a button a phone hides, and a label for screen readers alone.
        for (const nothing of [
          '<span></span>',
          '<button style="display:none">Open</button>',
          '<p style="opacity:0">Open</p>',
          '<p style="position:absolute;width:1px;height:1px;overflow:hidden">Open</p>',
        ]) {
          yield* frame(nothing)
          assert.include(yield* ready({}), 'chip: the scene mounted but nothing of it is on screen', nothing)
          assert.strictEqual(yield* ready({ drawsNothing: 'it has nothing to say' }), 'drawn', nothing)
        }
        const icon = '<button><span style="display:block;width:16px;height:16px;mask-image:linear-gradient(red,red)"></span></button>'
        for (const content of ['<p>7 new</p>', '<input>', icon]) {
          yield* frame(content)
          assert.strictEqual(yield* ready({}), 'drawn', content)
          assert.include(yield* ready({ drawsNothing: 'it has nothing to say' }), 'chip has content on screen', content)
        }
        // The bars of a view that waits are what a loading scene shows, and no other scene's content.
        yield* frame('<div aria-busy="true" style="height:20px"></div>')
        assert.strictEqual(yield* ready({ state: 'loading' }), 'drawn')
        assert.include(yield* ready({}), 'nothing of it is on screen')
      }),
    )

    for (const share of desktopShares) {
      it.effect(
        `opens every desktop scene until its state is drawn, and writes its WebP only under NOTRECODE_SCREENSHOTS=1: part ${share + 1} of ${desktopShares.length}`,
        () =>
          Effect.gen(function* () {
            const { drawn } = yield* Viewer
            const path = yield* Path.Path
            const page = yield* scenePage('1280')
            for (const scene of drawn.filter(each => each.viewport !== 'phone').filter((_, at) => at % desktopShares.length === share)) {
              yield* openScene(page, scene, '1280')
              // A normal run takes no picture: only a capture run needs it.
              if (!capturing) continue
              const file = yield* captureFile({ root: appRoot(path), scene: scene.id, viewport: '1280', scheme: captureScheme })
              yield* writeCapture(file, yield* capturePicture(page, '1280'))
            }
          }),
        120_000,
      )
    }

    for (const share of phoneShares) {
      it.effect(
        `opens every phone scene until its state is drawn, captures it as its island’s own box, not the 390 × 844 viewport around it: part ${share + 1} of ${phoneShares.length}`,
        () =>
          Effect.gen(function* () {
            const { drawn, phone } = yield* Viewer
            const path = yield* Path.Path
            const page = yield* scenePage('390')
            for (const scene of drawn.filter(each => each.viewport === 'phone').filter((_, at) => at % phoneShares.length === share)) {
              yield* openScene(page, scene, '390')
              const bytes = yield* capturePicture(page, '390')
              // The scene root is the frame the viewer draws the island into, and a phone page makes its box the island's.
              const top = yield* Effect.promise(() => page.locator('#scene-frame').evaluate(frame => frame.getBoundingClientRect().top))
              assert.isBelow(
                top,
                captureViewport('390').height,
                `${scene.id}: the scene root starts inside the 390 × 844 viewport, not below a list that fills it`,
              )
              yield* assertIslandBox(page, scene.id, bytes)
              const file = yield* captureFile({ root: appRoot(path), scene: scene.id, viewport: '390', scheme: captureScheme })
              if (capturing) yield* writeCapture(file, bytes)
              phone.push({ scene: scene.id, file: capturing ? file : yield* committedFile(file), bytes })
            }
          }),
        120_000,
      )
    }

    // `tooling/land-queue/retake-main.ts` picks these cases by name, this one too: it writes the stamps of the pictures.
    it.effect('opened every web-mountable scene exactly once over the cases above, and no two phone pictures are alike', () =>
      Effect.gen(function* () {
        const { drawn, mounted, opened, phone } = yield* Viewer
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        assert.deepStrictEqual(opened.toSorted(), drawn.map(scene => scene.id).toSorted(), 'run the whole file: this case reads what the others opened')
        // A run narrowed to a few plugins compares the phone pictures it took; the whole run needs two to compare at all.
        if (capturedPlugin('')) assert.isAtLeast(phone.length, 2, 'the index declares more than one phone scene to compare')
        // Every phone capture is its own picture, in this run and in the committed file: nine identical list screenshots
        // were what a scene below the fold left behind, and a name-only check could not tell them apart.
        const pictures = yield* Effect.forEach(phone, shot => Effect.map(fs.readFile(shot.file), committed => ({ ...shot, committed })))
        for (const [one, other] of pictures.flatMap((one, here) => pictures.slice(here + 1).map(other => [one, other] as const))) {
          assert.isFalse(
            samePicture(one.bytes, other.bytes),
            `${one.scene} and ${other.scene} captured the same pixels in this run: a phone page is its scene's island`,
          )
          assert.isFalse(
            samePicture(one.committed, other.committed),
            `${path.basename(one.file)} and ${path.basename(other.file)} are one picture on disk: re-record them with NOTRECODE_SCREENSHOTS=1`,
          )
        }
        // Every scene was just retaken from the UI on disk: the stamp `captures:check` compares the next change against.
        if (capturing) {
          yield* CaptureFreshness.stamp({
            root: path.resolve(import.meta.dirname, '../../..'),
            kind: 'scene',
            plugins: mounted.map(entry => entry.scenes.plugin),
          })
        }
      }),
    )

    // A stale row's "Land anyway" lay over the reason beside it (2026-12-26). It opens the page itself: the case above counts `openScene`.
    it.effect('draws no button of a wide Workspaces row over the reason beside it', () =>
      Effect.gen(function* () {
        const { drawn, url } = yield* Viewer
        const scene = drawn.find(each => each.id === 'workspace-populated')
        // A capture run narrowed to other plugins does not open the board.
        if (scene === undefined) return assert.isFalse(capturedPlugin('workspace'), 'the workspace plugin declares its populated board')
        const page = yield* scenePage('1280')
        yield* Effect.promise(() => page.goto(`${url}${captureLink(scene.id, '1280')}`))
        yield* sceneReady(page, scene)
        const rows = yield* Effect.promise(() =>
          page.locator('[data-workspace]:has([data-workspace-reason]):has([data-action])').evaluateAll(all =>
            all.map(each => ({
              row: each.getAttribute('data-workspace'),
              reasonEnds: each.querySelector('[data-workspace-reason]')?.getBoundingClientRect().right ?? 0,
              // A closed menu's items have no box.
              buttonsStart: Math.min(
                ...[...each.querySelectorAll('[data-action]')]
                  .map(button => button.getBoundingClientRect())
                  .filter(box => box.width > 0)
                  .map(box => box.left),
              ),
            })),
          ),
        )
        assert.isNotEmpty(rows, 'the board draws rows with a reason and buttons')
        assert.deepStrictEqual(
          rows.filter(each => each.buttonsStart < each.reasonEnds),
          [],
        )
      }),
    )
  })
})
