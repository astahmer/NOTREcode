import { Effect, Path } from 'effect'
import type { Page } from '@playwright/test'
import { Link, type Scheme } from '../sandbox/model.ts'

/**
 * A scene capture (`plans/sandbox.md` §5B): one WebP per declared scene, at the viewport and scheme its declaration names,
 * named after the scene's stable id — `scene-<id>-<viewport>-<scheme>.webp` — so a feature reference, a docs page and the
 * picture on disk all say the same thing. The writer is the app's own (`screenshot-write.ts`): a capture under the pixel
 * threshold leaves the committed picture alone, so a refresh run is not a diff.
 *
 * A capture is evidence, not a build output: only `NOTRECODE_SCREENSHOTS=1` writes, and a normal run proves the picture
 * frames the real island (the scene is ready when its own state is drawn) without touching a file.
 */

/** Whether this run rewrites the committed captures (golden rule 9): a test run must not churn them. */
export const capturing = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

/**
 * The plugins whose scenes a capture run retakes (`NOTRECODE_SCENE_PLUGINS=health,budgets`), every plugin when unset: a change
 * retakes the groups `captures:check` names stale instead of rewriting a hundred pictures it did not touch.
 */
export const capturedPlugin = (plugin: string, only = globalThis.process?.env.NOTRECODE_SCENE_PLUGINS ?? '') =>
  only.trim() === '' || only.split(',').some(each => each.trim() === plugin)

/** The viewport a capture is taken at: a phone scene is 390 × 844, every other 1280 × 800. */
export const captureViewport = (width: '1280' | '390') => (width === '390' ? { width: 390, height: 844 } : { width: 1280, height: 800 })

/** The scheme a capture records: one canonical scheme per viewport, dark, so a pair never differs by a theme. */
export const captureScheme: Scheme = 'dark'

/**
 * The instant a scene capture's page lives at: the newest anchor a scene fixture pins (the Runs scenes' working day,
 * 2026-12-05 17:00 UTC). A fixture's timestamps are fixed, so a view that measures them against the real clock drew
 * `8h ago` in the morning and `11h ago` that afternoon; against this instant it draws the same picture every day.
 */
export const sceneClock = 1_796_490_000_000

/** Where a scene's capture lives: `apps/web/artifacts`, next to the app's other pictures. */
export const captureFile = (options: { readonly root: string; readonly scene: string; readonly viewport: '1280' | '390'; readonly scheme: Scheme }) =>
  Effect.map(Path.Path, path => path.join(options.root, 'artifacts', `scene-${options.scene}-${options.viewport}-${options.scheme}.webp`))

/**
 * The link a capture loads for one scene: the same deep link a person copies, at the capture's viewport and scheme. The
 * scheme is the caller's, and its default is the canonical one a per-scene capture records, so asking for another cell of
 * the same scene never moves what the canonical capture loads.
 */
export const captureLink = (scene: string, viewport: '1280' | '390', scheme: Scheme = captureScheme) => Link.deepLink({ scene, viewport, scheme })

/** The evidence directory of a matched matrix: its own folder, so a scene shown four ways never mixes with a scene capture. */
export const matrixDirectory = 'g2-scene-matrix'

/** One cell of a matched matrix: one scene, at one viewport, in one scheme, and the link that draws it. */
interface MatrixCell {
  readonly scene: string
  readonly viewport: '1280' | '390'
  readonly scheme: Scheme
  readonly link: string
}

/**
 * One scene in every cell it can be shown in — 1280 and 390, light and dark — built from the scene id alone, so all four
 * cells name the same scene and only the viewport and the scheme differ between them. Order is the matrix's own: the
 * desktop pair, light then dark, then the phone pair, so a listing reads the way the pictures are compared.
 *
 * Controlled evidence, never a preference: the canonical capture of a scene stays its one dark PNG.
 */
export const matrixCells = (scene: string): ReadonlyArray<MatrixCell> =>
  (['1280', '390'] as const).flatMap(viewport =>
    (['light', 'dark'] as const).map(scheme => ({ scene, viewport, scheme, link: captureLink(scene, viewport, scheme) })),
  )

/** Where one cell's picture lives: the matrix's own directory, named from the scene id, the viewport and the scheme. */
export const matrixFile = (options: { readonly root: string; readonly cell: MatrixCell }) =>
  Effect.map(Path.Path, path =>
    path.join(options.root, 'artifacts', matrixDirectory, `scene-${options.cell.scene}-${options.cell.viewport}-${options.cell.scheme}.webp`),
  )

/** A refused scene never sets the mounted mark. Report its card instead of waiting for the outer test cap. */
const waitForMount = async (page: Page) => {
  const result = page.locator('#scene-frame[data-scene-mount="mounted"], #scene-refusal')
  await result.waitFor({ state: 'attached', timeout: 30_000 })
  if ((await result.getAttribute('id')) === 'scene-refusal') throw new Error(await result.innerText())
}

/** Whether the mounted island shows: it is marked once mounted, so asking earlier reads a frame that has not drawn it yet. */
export const islandShows = async (page: Page) => {
  await waitForMount(page)
  return page.locator('#scene-frame [data-scene-island]').isVisible()
}

/**
 * The picture of one scene. At 390 px the island is the picture, so the frame is scrolled into view and the PNG is clipped
 * to its box: a 295-px island is a 390 × 295 picture, and an island taller than the screen keeps every row instead of
 * losing the ones below the fold. A 1280 capture is the page — the list and the frame together — unchanged.
 *
 * An island a phone hides on purpose (the Open in editor button: a phone is never the server's screen) has no box to
 * clip to, so its picture is the empty frame it leaves: waiting for a hidden island to scroll into view never ends.
 */
export const capturePicture = (page: Page, viewport: '1280' | '390') =>
  Effect.promise(async () => {
    if (viewport === '1280') return page.screenshot({ animations: 'disabled' })
    if (!(await islandShows(page))) return page.locator('#scene-frame').screenshot({ animations: 'disabled' })
    const island = page.locator('#scene-frame [data-scene-island]')
    await island.scrollIntoViewIfNeeded()
    const box = await island.boundingBox()
    if (box === null) throw new Error('the phone page drew no island to clip the picture to')
    // `fullPage` so a clip taller than the window is the island's whole box: a fixed-position island still clips to itself,
    // because the clip is applied to the page the browser lays out, not to the part of it the window happens to show.
    return page.screenshot({ animations: 'disabled', clip: box, fullPage: true })
  })

/** What `sceneReady` reads of a scene's declaration. */
interface ReadyScene {
  readonly id: string
  readonly state: string
  readonly drawsNothing?: string | undefined
}

/**
 * How many elements in the frame a person sees something of: words, a picture, an icon or a field, in a box and not hidden.
 * The bars of a view that waits count for a loading scene alone.
 */
const contentOnScreen = (page: Page, scene: ReadyScene) =>
  page.locator('#scene-frame').evaluate(
    (frame, seen) =>
      [...frame.querySelectorAll('*')].filter(element => {
        const box = element.getBoundingClientRect()
        const words = [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '')
        return (
          // An icon is a box cut to its shape by a mask.
          (words || element.matches(seen) || getComputedStyle(element).maskImage !== 'none') &&
          // A label for screen readers alone is a box of one pixel.
          box.width > 1 &&
          box.height > 1 &&
          element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        )
      }).length,
    `img, svg, canvas, video, iframe, input, textarea, select${scene.state === 'loading' ? ', [aria-busy="true"]' : ''}`,
  )

/**
 * Waits until the scene's own content is on screen. An island that mounted is not enough: a view whose read never leaves
 * stands in the frame as an empty element, and its picture is a blank page that proves nothing about the scene.
 *
 * A scene that shows nothing on purpose says so and why (`drawsNothing`), and then content on screen is the failure. A
 * loading scene's read never settles; what it shows is how the view says it waits.
 *
 * Every scene also waits for the frame's `data-scene-mount` (`sandbox/mount.ts`): a scene that presses something to show
 * its state (a diff, a layout, a thread's comments) returns from its draw only once the press drew its result, so the
 * first content is not yet its state.
 */
export const sceneReady = (page: Page, scene: ReadyScene, timeoutMs = 10_000) =>
  Effect.promise(async () => {
    await waitForMount(page)
    if (scene.drawsNothing !== undefined) {
      if ((await contentOnScreen(page, scene)) > 0)
        throw new Error(
          `${scene.id} has content on screen, but its declaration says it draws nothing (${scene.drawsNothing}): drop drawsNothing from its ui/scenes.ts`,
        )
      return
    }
    const start = performance.now()
    while ((await contentOnScreen(page, scene)) === 0) {
      if (performance.now() - start > timeoutMs)
        throw new Error(
          `${scene.id}: the scene mounted but nothing of it is on screen after ${timeoutMs} ms. Find the read its view still waits for; if it shows nothing on purpose, say why with drawsNothing in its ui/scenes.ts`,
        )
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
    }
    // A code view loads its renderer on demand: a file's lines, and so the scene's final layout, arrive after its first draw.
    while ((await page.locator('#scene-frame [data-code-view-pending]').count()) > 0) {
      if (performance.now() - start > timeoutMs) throw new Error(`${scene.id}: the scene mounted but its code view is still loading after ${timeoutMs} ms`)
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
    }
  })
