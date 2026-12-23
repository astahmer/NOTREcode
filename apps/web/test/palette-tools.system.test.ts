import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { fill, openSession, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

const script = JSON.stringify([{ text: ['Done.'] }, { text: ['Done.'] }])

describe('web: every exposed operation is a palette action', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the palette lists tools.list after the curated actions, runs a generated form and renders the result with its render spec',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-palette-tools-${name}.png`)
            // ⌘K opens the palette from the composer (the header has no Commands button; `/` is the card's slash menu).
            const openPalette = Effect.promise(() =>
              page
                .locator('#message-draft')
                .first()
                .press(globalThis.process.platform === 'darwin' ? 'Meta+k' : 'Control+k'),
            ).pipe(Effect.andThen(seeAttached(page, '#palette-input')))

            /** From the commands: Backspace in the empty field goes back to Everything, then the query's reads answer. */
            const searchEverything = (query: string) =>
              Effect.gen(function* () {
                yield* fill(page, '#palette-input', '')
                yield* press(page, '#palette-input', 'Backspace')
                yield* Effect.promise(() => page.locator('#palette-list [data-value^="tool:"]').first().waitFor({ state: 'detached', timeout: 10_000 }))
                yield* fill(page, '#palette-input', query)
                yield* Effect.promise(async () => {
                  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
                  await page.locator('#palette-loading').waitFor({ state: 'detached', timeout: 10_000 })
                })
              })

            // A turn, so runs.list has a row for its table.
            yield* fill(page, '#message-draft', `Hello (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Done.')

            yield* openPalette
            // `>` lists the operations; Everything opens no operation form (owner round 28 #14).
            yield* fill(page, '#palette-input', '> runs list')
            yield* seeAttached(page, '#palette-list [data-value="tool:runs.list"]')
            yield* searchEverything('runs list')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#palette-list [data-value^="tool:"]').count()), 0, 'Everything lists no form')
            yield* fill(page, '#palette-input', '> runs list')
            yield* seeAttached(page, '#palette-list [data-value="tool:runs.list"]')
            // The id ranks first: `runs list` is the runs.list action, not every operation whose description says "list".
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('#palette-list [data-value^="tool:"]').first().getAttribute('data-value')),
              'tool:runs.list',
            )
            yield* shoot('01-rows')
            yield* Effect.promise(() => page.locator('#palette-list [data-value="tool:runs.list"]').click())
            yield* seeAttached(page, '#tool-form[data-operation="runs.list"]')
            yield* fill(page, '#tool-field-limit', '5')
            yield* Effect.promise(() => page.locator('#tool-run').click())
            // The runs.list exposure renders a table: the agent turn's run is a row.
            yield* seeText(page, '#tool-result table', 'agent.turn')
            yield* seeText(page, '#tool-result table', 'completed')
            yield* Effect.promise(() => page.locator('#tool-result').scrollIntoViewIfNeeded())
            yield* shoot('02-table-result')

            // A required field left empty is refused next to the form; filled, the mutation runs and prints its output.
            yield* Effect.promise(() => page.locator('#tool-back').click())
            yield* fill(page, '#palette-input', '> threads.create')
            yield* Effect.promise(() => page.locator('#palette-list [data-value="tool:threads.create"]').click())
            yield* seeAttached(page, '#tool-form[data-operation="threads.create"]')
            yield* Effect.promise(() => page.locator('#tool-run').click())
            yield* seeText(page, '#tool-form [role="alert"]', 'Fill in Title.')
            yield* fill(page, '#tool-field-title', `From the palette (${viewport.name})`)
            yield* Effect.promise(() => page.locator('#tool-run').click())
            yield* seeText(page, '#tool-result', `From the palette (${viewport.name})`)
            yield* Effect.promise(() => page.locator('#tool-result').scrollIntoViewIfNeeded())
            yield* shoot('03-form-result')

            // Owner round 22 (r22-img2..4): plumbing an agent drives is not an everyday row; `>` still lists it.
            yield* Effect.promise(() => page.locator('#tool-back').click())
            yield* searchEverything('paired terminal')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('#palette-list [data-value="tool:tui.call"]').count()),
              0,
              'Everything offers no terminal plumbing',
            )
            yield* fill(page, '#palette-input', '> paired terminal')
            yield* seeAttached(page, '#palette-list [data-value="tool:tui.call"]')

            // A short form asks one field at a time (Raycast's arguments, VS Code's quick input): the thread picked from
            // the threads list, the focused one first, then the title; Enter moves on and runs, the answer shows below.
            yield* fill(page, '#palette-input', '> threads rename')
            yield* Effect.promise(() => page.locator('#palette-list [data-value="tool:threads.rename"]').click())
            yield* seeAttached(page, '#tool-form[data-operation="threads.rename"] [data-tool-field="thread"]')
            yield* seeText(page, '#tool-step', '1/2')
            yield* seeText(page, '#tool-form [data-tool-field="thread"]', `Hello (${viewport.name})`)
            yield* shoot('04-step-picker')
            yield* Effect.promise(() => page.locator('#tool-run').click())
            yield* seeText(page, '#tool-step', '2/2')
            yield* fill(page, '#tool-field-title', `Renamed (${viewport.name})`)
            yield* shoot('05-step-text')
            yield* press(page, '#tool-field-title', 'Enter')
            yield* seeAttached(page, '#tool-result')
            yield* shoot('06-step-result')

            // A text render spec: the same lines `notre tools list` prints (`runs.kinds` renders a table since e98d80a5f).
            // Back steps back through the form, then to the rows.
            yield* Effect.promise(() => page.locator('#tool-back').click())
            yield* seeText(page, '#tool-step', '1/2')
            yield* Effect.promise(() => page.locator('#tool-back').click())
            yield* fill(page, '#palette-input', '> tools.list')
            yield* Effect.promise(() => page.locator('#palette-list [data-value="tool:tools.list"]').click())
            yield* Effect.promise(() => page.locator('#tool-run').click())
            yield* seeText(page, '#tool-result pre', 'runs.kinds\tread\t')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports of a turn and three palette runs.
      60_000,
    )
  })
})
