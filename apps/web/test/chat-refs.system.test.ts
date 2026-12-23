import { assert, describe, it } from '@effect/vitest'
import { jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { Base64 } from 'effect/encoding'
import { fill, openSession, platform, press, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * What an answer names, on the real dev app over a scratch jj repository (owner round 5, r5-img1…3): `jj:<change id>` is
 * a chip with the revision's first line whose card draws the graph around it (resolved with `vcs.show` and `vcs.log`
 * against the thread's workspace), and a click opens the Version control panel on that revision; an image the answer
 * links or names previews in a card on hover (the copy the answer carries in the artifact store), and a click opens the
 * gallery with its strip, which walks every image the thread names. The scripted model writes the answer: no tokens.
 *
 * Screenshots under `apps/web/artifacts/chat-refs/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 860 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** Two 320×200 screenshots of the same screen, before and after an orange block lands. */
const before =
  'iVBORw0KGgoAAAANSUhEUgAAAUAAAADICAIAAAAWZq/8AAACe0lEQVR42u3doQkAIBRFUfdyKCe1mu1WsVhcwKYgwoEzwePf/EMfE/hUMAEIGBAwIGAQMCBgQMCAgEHAgIABAYOAAQEDAgYEDAIGBAwIGBAwCHjGVIFDAgYBCxgEDAgYBCxgELCAQcCAgEHAAgYBWx8EDAIWMAhYwCBgQMAgYAGDgAUMAgYEDAIWMAgYEDAIWMAgYAGDgAEBg4AFDAIWMAgYeBsw4D8wIGAQMCBgQMCAgEHAgIABAQMCBgEDAgYEDAIGBAwIGBAwCBgQMPA64FwabElLwAgYASNgAQsYAQsYASNgBIyAEbCAQcACRsAIGAELWMAIWMAIGAEjYASMgAUsYAQsYASMgBGwgAWMgAUMAhYwAkbACFjAAkbAAkbACBgBI2AELGABI2ABI2AEjIAFLGAELGAQsIARMAJGwAIWMAIWMAJGwAgYASNgATtTBCxgBIyAEbCABYyABYyA1SVgBIyAEbCABYyABYyAETACRsAIWMAgYAEjYASMgAUsYAQsYASMgBEwAkbAAhYwAhYwAkbACFjAAkbAAgYBCxgBI2AELGABI2ABI2AEjIARMAIWsIARsIARMAJGwAIWMAIWMAhYwAgYASNgAQsYAQsYASNgBIyAEbCAXSoCFjACRsAIWMACRsACRsAIGAEjYAQsYAEjYAEjYASMgBEwAhYwCFjACBgBI2ABCxgBCxgBI2AEjIARsIAFjIAFjIARMAIWsIARsIBBwAJGwAgYAQtYwAhYwAgYASNgBIyABSxgBCxgBIyAEbCABYyABQwC/iFgQMCAgEHAgIABAQMCBgEDAgYEDAgYBAwIGBAwCBgQMCBgQMAgYEDAwAUL/BYFbNTIKpwAAAAASUVORK5CYII='
const after =
  'iVBORw0KGgoAAAANSUhEUgAAAUAAAADICAIAAAAWZq/8AAACr0lEQVR42u3doQ3AIBCGUfZiqHZRLBpf29RgWKCGVFwKL/km+HNPX7qfLumnJRNIAEsCWBLAEsCSAJYEsCSAJYAlASwJYAlgSQBLAlgSwBLAkgCWBLAkgCWAez6apI8BLAEMsASwJIAlgAGWAAZYAlgSwBLAAEsAW18CWAIYYAlggCWAJQEsAQywBDDAEsCSAJYABlgCWBLAEsAASwADLAEsCWAJYIAlgAGWAJYUC1iS/8CSAJYAlgSwJIAlASwBLAlgSQBLAlgCWBLAkgCWAJYEsCSAJQEsASwJYEnRgEu9pNemDqmdeecAFsAAAyyAAZYABlgAAwywAAYYYAEMsAAGGGABDDDAAhhglyqAARbAAAMsgAEGWAADLIABBlgAAwywAAYYYAEMsAAGGGABDDDAAhhgCWCABTDAAAtggAEWwAALYIABFsAAAyyAAQZYAAMsgAEGWAADDLAABlgCGGABDDDAAhhggAUwwAIYYIAFMMAAC2CAARbAAAtggAEWwAADLIABlgAGWAADDLAABhhgAQywAAYYYAEMMMACGGAJYIAFMMAAC2CAARbAAAtggAEWwAADLIABBlgAAyyAAQZYAAMMsAAGWAIYYAEMMMACGGCABTDAAhhggAUwwAALYIABFsAAC2CAARbAAAMsgAGWAAZYAAMMsAAGGGABDLAABhhgAQwwwAIYYIAFMMACGGCABTDAAAtggAUwwAALYIABFsAAAyyAARbAAAMsgAEGWAADLAEMsAAGGGABDDDAAhhgAQwwwAIYYIAFMMAAC2CABTDAAAtggAEWwABLAAMsgAEGWAADDLAABlgAAwywAAYYYAEMMMACGGABDHAcYEmxASwBLAlgSQBLAEsCWBLAkgCWAJYEsCSAJYAlASwJYEkASwBLAlgSwJIAlhZpAOhFpWIEIr2cAAAAAElFTkSuQmCC'

/** A scratch jj project: a few revisions, the last of which adds the two screenshots the answer names. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-chat-refs-' })
  const project = path.join(parent, 'app')
  yield* fs.makeDirectory(path.join(project, 'shots'), { recursive: true })
  yield* jj({ args: ['git', 'init'], cwd: project })
  const commit = (file: string, content: string | Uint8Array, message: string) =>
    Effect.gen(function* () {
      yield* typeof content === 'string' ? fs.writeFileString(path.join(project, file), content) : fs.writeFile(path.join(project, file), content)
      yield* jj({ args: ['describe', '-m', message], cwd: project })
      yield* jj({ args: ['new'], cwd: project })
    })
  yield* commit('README.md', 'app\n', 'docs: the project readme')
  yield* commit('src.ts', 'export const rail = 1\n', 'feat(web): the turn rail, a pill of turns with cards')
  yield* jj({ args: ['bookmark', 'create', 'r3-c7-rail', '-r', '@-'], cwd: project })
  yield* commit('shots/before.png', yield* Effect.fromResult(Base64.decode(before)), 'test(web): the rail before')
  yield* commit('shots/after.png', yield* Effect.fromResult(Base64.decode(after)), 'test(web): the rail after')
  const changeId = yield* jj({ args: ['log', '-r', 'r3-c7-rail', '--no-graph', '-T', 'change_id'], cwd: project })

  return { project, changeId: changeId.trim() }
})

/** Waits until the card holding `selector` is placed: its positioner carries the anchor's width once it is measured. */
const placed = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      target => {
        const popup = document.querySelector(target)
        const positioner = popup?.parentElement
        return positioner !== null && positioner !== undefined && positioner.style.getPropertyValue('--anchor-width') !== ''
      },
      selector,
      { timeout: 15_000 },
    ),
  )

/**
 * The gallery's picture by its name: an answer's named image is a copy in the artifact store (`artifacts` `namedMedia`, on
 * by default), so the gallery, its strip and the hover card key it by that copy's `artifact:` uri, not by the path written.
 */
const galleryImage = (name: string) => `img[data-gallery-image][alt="${name}"]`

const answerOf = (changeId: string) =>
  `Landed in \`jj:${changeId.slice(0, 8)}\`. The rail before ([screenshot](shots/before.png)) and after: \`shots/after.png\`.`

/**
 * How many line boxes an element's own text takes. An id chip is one line (owner r75, `commit-id-wrap.webp`): the revision
 * graph used to draw its change id in a 4.5 ch column with no `white-space`, so `lppny` wrapped to `lppn` and `y` at every
 * width. A Range counts the line boxes of the text, which a flex item's own client rects cannot (they report the block once).
 */
const textLines = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.locator(selector).evaluateAll(elements =>
      elements.map(element => {
        const range = document.createRange()
        range.selectNodeContents(element)
        return { text: element.textContent ?? '', lines: range.getClientRects().length, whiteSpace: getComputedStyle(element).whiteSpace }
      }),
    ),
  )

describe('web: revisions and images an answer names', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a revision chip shows its graph and opens Version control; an image previews and opens the gallery with its strip',
      () =>
        Effect.gen(function* () {
          const { project, changeId } = yield* makeProject
          const turn = { text: [answerOf(changeId)] }
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([turn, turn]), { devArgs: ['--project', project] })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            yield* fs.makeDirectory(path.join(paths.artifacts, 'chat-refs'), { recursive: true })
          }
          const chip = `[data-revision-chip="${changeId}"]`
          const send = (page: Page) => fill(page, '#message-draft', 'Where did the rail land?').pipe(Effect.andThen(press(page, '#message-draft', 'Enter')))

          // Phone first (the layout the desktop's chip changes is shared): no hover; a tap on the image opens the gallery.
          const small = yield* open(phone)
          // A phone's first load shows New thread: the rail's panels wait in the More sheet.
          yield* send(small)
          yield* seeVisible(small, chip, 30_000)
          yield* paths.shoot(small, 'chat-refs/phone-01-answer.png')
          yield* Effect.promise(() => small.locator('[data-image-ref="shots/after.png"]').first().tap())
          yield* seeVisible(small, galleryImage('after.png'), 15_000)
          yield* seeVisible(small, '[data-part="gallery-strip"]', 15_000)
          yield* paths.shoot(small, 'chat-refs/phone-02-gallery.png')
          yield* Effect.promise(() => small.keyboard.press('Escape'))
          yield* Effect.promise(() => small.close())

          // Desktop: hover, then click, both refs. The page may reopen the phone's thread: every ref is the newest answer's.
          const page = yield* open(desktop)
          yield* send(page)
          yield* Effect.promise(() => page.locator(chip).last().waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => page.locator(chip).last().innerText()), 'feat(web): the turn rail, a pill of turns with cards')

          // A 360 px pane (owner r75, commit-id-wrap.webp): every short id stays one line, and it is nowrap by the shared
          // id class (`@notrecode/web-plugin/design`) rather than by a column wide enough for it, so no id can split.
          yield* Effect.promise(() => page.setViewportSize({ width: 360, height: 800 }))
          yield* Effect.promise(() => page.mouse.move(0, 0))
          yield* Effect.promise(() => page.locator(chip).last().hover())
          yield* seeVisible(page, '[data-revision-card] [data-revision-graph]', 15_000)
          yield* placed(page, '[data-revision-card]')
          const ids = yield* textLines(page, '[data-revision-card] [data-short-id]')
          assert.isAtLeast(ids.length, 1, 'the narrow card draws its graph rows')
          for (const id of ids) {
            assert.strictEqual(id.lines, 1, `the change id ${id.text} stays on one line at 360 px (it takes ${id.lines})`)
            assert.strictEqual(id.whiteSpace, 'nowrap', `the change id ${id.text} draws with the shared id class`)
          }
          yield* paths.shoot(page, 'chat-refs/narrow-01-revision-card.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 860 }))

          // At the desktop's width, the same card around the same revision.
          yield* Effect.promise(() => page.mouse.move(0, 0))
          yield* Effect.promise(() => page.locator(chip).last().hover())
          yield* seeVisible(page, '[data-revision-card] [data-revision-graph]', 15_000)
          yield* placed(page, '[data-revision-card]')
          const card = page.locator('[data-revision-card]')
          assert.match(yield* Effect.promise(() => card.innerText()), /Revision graph · [0-9a-f]{9}/u)
          assert.match(yield* Effect.promise(() => card.innerText()), new RegExp(`Change ID: ${changeId.slice(0, 12)}`, 'u'))
          assert.strictEqual(yield* Effect.promise(() => card.locator(`[aria-current="true"][data-vcs-revision="${changeId}"]`).count()), 1)
          assert.strictEqual(yield* Effect.promise(() => card.locator('[data-bookmark="r3-c7-rail"]').count()), 1)
          yield* paths.shoot(page, 'chat-refs/desktop-01-revision-card.png')

          // The image: its card shows the copy the answer carries, named under it.
          yield* Effect.promise(() => page.mouse.move(0, 0))
          yield* Effect.promise(() => page.locator('[data-image-ref="shots/before.png"]').last().hover())
          yield* seeVisible(page, '[data-image-preview] img', 15_000)
          yield* placed(page, '[data-image-preview]')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="image-preview-name"]').innerText()), 'before.png')
          yield* paths.shoot(page, 'chat-refs/desktop-02-image-preview.png')

          // A click opens the gallery on it, with the strip of every image the thread names; → walks to the next.
          yield* Effect.promise(() => page.locator('[data-image-ref="shots/before.png"]').last().click())
          yield* seeVisible(page, galleryImage('before.png'), 15_000)
          yield* seeVisible(page, '[data-part="gallery-strip"] [data-gallery-thumb][aria-label$="after.png"] img', 15_000)
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-gallery-thumb]').count()), 2)
          // The copies are the message's own pictures, so the gallery counts them as it counts any message's images.
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="gallery-count"]').innerText()), 'Image 1 of 2 · before.png')
          yield* paths.shoot(page, 'chat-refs/desktop-03-gallery.png')
          yield* Effect.promise(() => page.keyboard.press('ArrowRight'))
          yield* seeAttached(page, galleryImage('after.png'))
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('[data-gallery-image]').waitFor({ state: 'detached', timeout: 5_000 }))

          // The chip's click: the Version control panel, on that revision, selected and read.
          yield* Effect.promise(() => page.locator(chip).last().click())
          const row = `#vcs-history-panel [data-vcs-revision="${changeId}"]`
          yield* seeVisible(page, `${row} [aria-selected="true"]`, 30_000)
          yield* seeVisible(page, `${row} [data-vcs-description]`, 15_000)
          yield* paths.shoot(page, 'chat-refs/desktop-04-version-control.png')
          yield* Effect.promise(() => page.close())

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process over a scratch jj repository and Chromium at two viewports.
      120_000,
    )
  })
})
