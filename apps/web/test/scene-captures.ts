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

/**
 * Waits until the scene's own state is drawn: the loading scene is ready as it reads, every other scene as it answers.
 *
 * A loading scene is a scene whose read never settles, so what it has to show is the island mounted with nothing to
 * draw yet — the frame's own `data-scene-mount` (`sandbox/mount.ts`), which every plugin's island sets once it mounted.
 * A spinner is one way for a view to say it is waiting (Health draws one), never a rule the viewer can rely on.
 *
 * Every scene also waits for that mark: a scene that presses something to show its state (a diff, a layout, a thread's
 * comments) returns from its draw only once the press drew its result, so the first drawn element is not yet its state.
 */
export const sceneReady = (page: Page, scene: { readonly id: string; readonly state: string }) =>
  Effect.promise(async () => {
    await waitForMount(page)
    if (scene.state === 'loading') return
    await page
      .locator('#scene-frame *')
      .first()
      .waitFor({ state: 'attached', timeout: 10_000 })
      .catch((cause: unknown) => {
        throw new Error(`${scene.id}: the scene mounted but drew nothing into #scene-frame within 10 s`, { cause })
      })
  })
