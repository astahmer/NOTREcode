import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Path, Schedule, Schema } from 'effect'
import { desktop, liveTimeout, openSession, phone, platform, seeAttached, seeGone, seeText, seeVisible } from '@notrecode/web-plugin/testing'

/**
 * Excalidraw's own controls inside the page: the page's preset styles every bare checkbox and radio, and Excalidraw lays
 * invisible native ones over the switches it draws, so its export dialog showed both. In a real browser because the claim
 * is what the two stylesheets add up to. Screenshots under `plugins/whiteboard/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const Created = Schema.Struct({ id: Schema.String })
const Read = Schema.Struct({ scene: Schema.Struct({ elements: Schema.Array(Schema.Struct({ type: Schema.String })) }) })

const dialog = '.excalidraw-modal-container'

/** What each native input of the export dialog draws by itself: nothing, when the editor's sheet has the last word. */
const drawnByInputs = (page: Page) =>
  Effect.promise(() =>
    page.locator(`${dialog} :is(input[type="checkbox"], input[type="radio"])`).evaluateAll(inputs =>
      inputs.map(input => {
        const own = getComputedStyle(input)
        return { border: own.borderTopWidth, background: own.backgroundColor, tick: getComputedStyle(input, '::before').content }
      }),
    ),
  )

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

describe('web: a whiteboard in the Excalidraw editor', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the export dialog with the editor’s controls alone, names the file after the board, and saves a drawn shape',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { paths, invoke, openAt, pageErrors } = yield* openSession('[]', { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* invoke('plugins.enable', { id: 'whiteboard' })
          const board = yield* invoke('whiteboard.create', {
            title: 'Login flow',
            shapes: [
              { kind: 'rectangle', id: 'client', text: 'Client' },
              { kind: 'rectangle', id: 'server', text: 'Server' },
              { kind: 'arrow', from: 'client', to: 'server' },
            ],
          }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Created)))

          for (const viewport of [desktop, phone]) {
            const page = yield* openAt(viewport, '/?view=whiteboard')
            // Without the browser's save dialog, which no test can answer, the editor downloads the file. It looks once, as it loads.
            yield* Effect.promise(() =>
              page.evaluate(() => {
                Reflect.deleteProperty(globalThis, 'showSaveFilePicker')
                Reflect.deleteProperty(globalThis, 'showOpenFilePicker')
              }),
            )
            yield* click(page, '[data-board-action="open"]')
            yield* seeVisible(page, '[data-board-canvas] canvas.interactive', 60_000)
            yield* seeText(page, '[data-board-status]', 'Saved')
            yield* paths.shoot(page, `wb-board-${viewport.name}.png`)
            // The editor's bottom bar keeps its corner: the shell's New button is not over it.
            if (viewport === phone) assert.isFalse(yield* Effect.promise(() => page.locator('#phone-nav-new').isVisible()))

            yield* click(page, '[data-testid="main-menu-trigger"]')
            yield* click(page, '[data-testid="image-export-button"]')
            yield* seeAttached(page, `${dialog} #exportEmbedSwitch`)
            const drawn = yield* drawnByInputs(page)
            assert.isAtLeast(drawn.length, 5)
            for (const input of drawn) assert.deepStrictEqual(input, { border: '0px', background: 'rgba(0, 0, 0, 0)', tick: 'none' })
            yield* paths.shoot(page, `wb-export-${viewport.name}.png`)

            if (viewport === desktop) {
              const [download] = yield* Effect.promise(() =>
                Promise.all([page.waitForEvent('download'), page.locator(dialog).getByRole('button', { name: 'Export to PNG' }).click()]),
              )
              assert.match(download.suggestedFilename(), /^Login flow.*\.png$/u)
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* seeGone(page, dialog)

              yield* click(page, '[data-board-canvas] [data-testid="toolbar-rectangle"]')
              const box = yield* Effect.promise(() => page.locator('[data-board-canvas]').boundingBox())
              assert.isNotNull(box)
              const [x, y] = [box.x + box.width / 2, box.y + box.height * 0.8]
              yield* Effect.promise(async () => {
                await page.mouse.move(x, y)
                await page.mouse.down()
                await page.mouse.move(x + 90, y + 40, { steps: 4 })
                await page.mouse.up()
              })
              // The board's own "Saving…" can be over before it is painted: the stored scene is the claim.
              yield* invoke('whiteboard.read', { boardId: board.id }).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Read)),
                Effect.repeat({
                  until: saved => saved.scene.elements.filter(element => element.type === 'rectangle').length === 3,
                  schedule: Schedule.spaced('100 millis'),
                }),
                Effect.timeout('15 seconds'),
              )
            }
          }
          assert.deepStrictEqual([...pageErrors], [])
        }),
      liveTimeout,
    )
  })
})
