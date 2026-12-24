import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, liveTimeout, openSession, platform, press, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Owner 2026-12-24: on a phone, with a turn running, the send button was cut off at the composer's edge. Every button the
 * composer's row shows is whole inside the row, whatever the state, at 390 and 360 px and beside a long model name. Stop and
 * Send are always in the row itself, and every button keeps its 44 px target.
 *
 * Screenshots under `plugins/threads/artifacts/composer-row/` with `NOTRECODE_SCREENSHOTS=1`.
 */
const phones: ReadonlyArray<Viewport> = [
  { name: 'phone-390', width: 390, height: 844, touch: true },
  { name: 'phone-360', width: 360, height: 740, touch: true },
]

/** What is wrong with the row: a button past the composer card or cut by a box around it, a small target, a `must` not shown. */
const measureRow = (must: ReadonlyArray<string>) => {
  const card = document.querySelector('[data-part="composer-card"]')
  const bar = document.querySelector('[data-part="composer-bar"]')
  if (card === null || bar === null) return null
  const edge = card.getBoundingClientRect()
  const shown = [...bar.querySelectorAll('button')].filter(button => button.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
  const clip = (button: Element) => {
    let { left, right } = edge
    for (let box = button.parentElement; box !== null && box !== card; box = box.parentElement) {
      if (getComputedStyle(box).overflowX === 'visible') continue
      const bounds = box.getBoundingClientRect()
      left = Math.max(left, bounds.left)
      right = Math.min(right, bounds.right)
    }
    return { left, right }
  }
  return {
    buttons: shown.map(button => {
      const box = button.getBoundingClientRect()
      return `${button.getAttribute('aria-label') ?? button.id} ${String(Math.round(box.left))}-${String(Math.round(box.right))}`
    }),
    cut: shown
      .filter(button => {
        const box = button.getBoundingClientRect()
        const bounds = clip(button)
        return box.left < bounds.left - 1 || box.right > bounds.right + 1
      })
      .map(button => button.getAttribute('aria-label') ?? button.id),
    small: shown
      .filter(button => {
        const box = button.getBoundingClientRect()
        return box.width < 44 || box.height < 44
      })
      .map(button => button.getAttribute('aria-label') ?? button.id),
    missing: must.filter(id => !shown.some(button => button.id === id)),
    edge: `${String(Math.round(edge.left))}-${String(Math.round(edge.right))}`,
  }
}

describe('web: the composer’s row on a phone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps every button whole, at rest, with a turn running, with a message typed meanwhile, and beside a long model name',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-composer-row-' })
          const gate = (viewport: Viewport) => path.join(gates, `${viewport.name}.open`)
          yield* Effect.addFinalizer(() => Effect.ignore(Effect.forEach(phones, viewport => fs.writeFileString(gate(viewport), ''))))
          const script = JSON.stringify(
            phones.flatMap(viewport => [
              {
                match: `Hang on ${viewport.name}`,
                toolCalls: [{ id: `${viewport.name}-hang`, name: 'shell_run', params: { command: `while [ ! -e ${gate(viewport)} ]; do sleep 0.05; done` } }],
              },
              // Every call takes one step of the script, so each turn has its last ones here, the steered one included.
              { match: `Hang on ${viewport.name}`, text: ['Done.'] },
              { match: `Hang on ${viewport.name}`, text: ['Done.'] },
            ]),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'composer-row'), { recursive: true })
          const { open, paths, pageErrors, invoke } = yield* openSession(script, {
            // A folder of its own: in the checkout the page's version control reads would run `jj` on it, past the test's end.
            devArgs: ['--project', gates],
            artifacts: path.join(project, 'artifacts'),
          })
          for (const [key, value] of [
            ['agent-loop.agents', [{ id: 'default', tools: ['shell.run'] }]],
            ['approvals.mode', 'full-access'],
          ] as const)
            yield* invoke('config.set', { key, value })
          const faults: Array<string> = []
          for (const viewport of phones) {
            const page = yield* open(viewport)
            const look = (state: string, ...must: ReadonlyArray<string>) =>
              Effect.gen(function* () {
                const row = yield* Effect.promise(() => page.evaluate(measureRow, must))
                assert.isNotNull(row, 'the composer draws its row')
                yield* paths.shoot(page, `composer-row/${viewport.name}-${state}.png`)
                if (row === null) return
                for (const [wrong, names] of [
                  ['cut', row.cut],
                  ['under 44 px', row.small],
                  ['not in the row', row.missing],
                ] as const)
                  if (names.length > 0) faults.push(`${viewport.name} ${state}: ${names.join(', ')} ${wrong}; edge ${row.edge}; ${row.buttons.join(' | ')}`)
              })
            /** Opens ⋯ and waits for the buttons the row folded into it: they are read once the menu is open. */
            const holds = (state: string, wanted: ReadonlyArray<string>) =>
              Effect.promise(async () => {
                const opened = await page
                  .locator('#composer-more')
                  .click({ timeout: 5_000 })
                  .then(() => true)
                  .catch(() => false)
                if (!opened) return void faults.push(`${viewport.name} ${state}: ⋯ cannot be pressed`)
                await page.locator('[data-composer-more] [data-more-entry]').first().waitFor({ timeout: 10_000 })
                const entries = page.locator('[data-composer-more] [data-more-entry^="page:button:"]')
                const found = await page
                  .waitForFunction(
                    names =>
                      [...document.querySelectorAll('[data-composer-more] [data-more-entry^="page:button:"]')]
                        .map(entry => (entry.textContent ?? '').trim())
                        .join() === names,
                    wanted.join(),
                    { timeout: 5_000 },
                  )
                  .then(() => wanted)
                  .catch(() => entries.allInnerTexts())
                if (found !== wanted) faults.push(`${viewport.name} ${state}: ⋯ holds [${found.join(', ')}], not [${wanted.join(', ')}]`)
              })
            const longModel = Effect.promise(() =>
              page.evaluate(() => {
                const label = document.querySelector('#model-chip [data-part="chip-label"]')
                if (label !== null) label.textContent = 'Codex (existing login) gpt-6.3-astra-preview-2026-12'
              }),
            )
            yield* seeVisible(page, '#model-chip', 30_000)
            yield* look('1-at-rest', 'send')
            yield* fill(page, '#message-draft', `Hang on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* Effect.promise(() => page.locator('[data-part="calls-head"][data-status="running"]', { hasText: 'while' }).waitFor({ timeout: 60_000 }))
            yield* look('2-running', 'interrupt')
            yield* fill(page, '#message-draft', 'And then the tests')
            yield* Effect.promise(() => page.locator('#send').waitFor({ timeout: 30_000 }))
            yield* look('3-running-typed', 'interrupt', 'send')
            // What does not fit is in ⋯, never gone.
            yield* holds('4-more', ['Interrupt and send now'])
            yield* paths.shoot(page, `composer-row/${viewport.name}-4-more.png`)
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* longModel
            yield* look('5-long-model', 'interrupt', 'send')
            // An hour in, the clock of the running command is wider.
            yield* fill(page, '#message-draft', '')
            yield* Effect.promise(() => page.locator('[data-part="composer-seat"] #interrupt').waitFor({ timeout: 30_000 }))
            yield* Effect.promise(() =>
              page.evaluate(() => {
                const time = document.querySelector('[data-part="running-time"]')
                if (time !== null) time.textContent = '11h 59m'
              }),
            )
            yield* look('6-long-clock', 'interrupt')
            // Plan mode adds its mark to the row, and Leave and Approve to ⋯.
            yield* Effect.promise(() => page.locator('#composer-more').click())
            yield* Effect.promise(() => page.locator('[data-composer-more] [data-more-entry]', { hasText: 'Plan mode' }).click())
            yield* seeVisible(page, '[data-mode="plan"]', 30_000)
            yield* look('7-plan-running', 'interrupt')
            yield* fill(page, '#message-draft', 'And then the tests')
            yield* Effect.promise(() => page.locator('#send').waitFor({ timeout: 30_000 }))
            yield* look('8-plan-running-typed', 'interrupt', 'send')
            // ⋯ sends as the hidden button would: the steer reaches the running turn's queue.
            if (viewport === phones.at(-1) && faults.length === 0) {
              yield* fill(page, '#message-draft', 'Steered from the menu')
              yield* holds('steering', ['Leave plan mode', 'Approve the plan and build it', 'Interrupt and send now'])
              yield* Effect.promise(() => page.locator('[data-composer-more] [data-more-entry="page:button:steer-now"]').click())
              yield* Effect.promise(() =>
                page.waitForFunction(() => document.querySelector('#message-draft')?.textContent === '', undefined, { timeout: 30_000 }),
              )
            }
            // At rest in plan mode, Send is still there, and ⋯ leaves the mode.
            yield* fs.writeFileString(gate(viewport), '')
            yield* fill(page, '#message-draft', '')
            yield* Effect.promise(() => page.locator('#send').waitFor({ timeout: 60_000 }))
            yield* look('9-plan-at-rest', 'send')
            yield* holds('9-plan-more', ['Leave plan mode', 'Approve the plan and build it'])
            yield* paths.shoot(page, `composer-row/${viewport.name}-9-plan-more.png`)
            if (faults.length === 0) {
              yield* Effect.promise(() => page.locator('[data-more-entry="page:button:plan-toggle"]').click())
              yield* Effect.promise(() => page.locator('[data-mode="plan"]').waitFor({ state: 'detached', timeout: 30_000 }))
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(faults, [])
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
