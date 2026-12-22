import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, openSession, openThreads, platform, press, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The thread list row's hover card shows the machine, model, account, turn, usage and project of the row under the
 * pointer, or of the row the keyboard focuses. One message is sent per viewport on the real app; desktop rests the
 * pointer on the row and shots the card, phone taps a row and never shows one.
 *
 * Screenshots under `plugins/threads/artifacts/thread-row-card/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: a thread list row shows a hover card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'desktop hovering a row shows its card; a phone tap never does',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const script = JSON.stringify(
            viewports.map(viewport => ({
              match: `Show the card ${viewport.name}`,
              text: [`Answered on ${viewport.name}.`],
            })),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'thread-row-card'), { recursive: true })
          const { open, paths, pageErrors } = yield* openSession(script, { devArgs: ['--project', project], artifacts: path.join(project, 'artifacts') })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Show the card ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '[data-wb-body]', `Answered on ${viewport.name}.`)
            yield* openThreads(page, viewport)
            const row = page.locator('#threads li[data-thread]', { hasText: `Show the card ${viewport.name}` })
            yield* Effect.promise(() => row.waitFor({ state: 'attached', timeout: 30_000 }))
            if (viewport.touch === true) {
              yield* Effect.promise(() => row.click())
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-row-card]').count()), 0, 'a touch tap shows no row card')
              yield* paths.shoot(page, `thread-row-card/${viewport.name}-01-no-card.png`)
            } else {
              yield* Effect.promise(() => row.hover())
              yield* Effect.promise(() => page.locator('[data-row-card]').waitFor({ state: 'visible', timeout: 30_000 }))
              yield* paths.shoot(page, `thread-row-card/${viewport.name}-01-card.png`)
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: the dev server and Chromium boot once, then each viewport waits for its scripted answer and the list.
      240_000,
    )
    it.effect(
      'a card closes once the mouse moves off it, when its row moved away under the pointer or took keyboard focus',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['First answer.'] }]))
          const page = yield* open({ name: 'desktop', width: 1280, height: 800 })
          yield* fill(page, '#message-draft', 'Moves away')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '[data-wb-body]', 'First answer.')
          const row = page.locator('#threads li[data-thread]', { hasText: 'Moves away' })
          const card = page.locator('[data-row-card]')
          const cardOpens = Effect.promise(() => card.waitFor({ state: 'visible', timeout: 30_000 }))
          const mouseMovesOff = Effect.gen(function* () {
            yield* Effect.promise(() => page.mouse.move(900, 400, { steps: 3 }))
            yield* Effect.promise(() => card.waitFor({ state: 'detached', timeout: 3_000 }))
          })

          // The list re-sorts: the row leaves the pointer's place and no other row takes it. Chromium sends no `mouseleave`.
          yield* Effect.promise(() => row.hover())
          yield* cardOpens
          yield* Effect.promise(() =>
            row.evaluate(element => {
              const gap = document.createElement('li')
              gap.style.height = '120px'
              element.before(gap)
              gap.after(element)
            }),
          )
          yield* mouseMovesOff

          // A closing dialog hands focus back to the row after a key press: the pointer was never on it.
          yield* Effect.promise(() => page.keyboard.press('Shift'))
          yield* Effect.promise(() => row.locator('button[id^="select-"]').focus())
          yield* cardOpens
          yield* mouseMovesOff
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: the dev server and Chromium boot once and one scripted turn runs.
      120_000,
    )
  })
})
