import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, openSession, platform, press, seeAttached, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Stop on a turn that does not reach a step boundary, in the real app at 1280 and 390 px: a scripted turn starts two
 * background commands, then runs one held open by a gate file nobody opens, and that a stop may not cut (`interruptibleTools` is empty), so Stop only
 * records the cancel and the turn keeps running. The next frame after the press says Stopping…, on the button at a desk
 * and in the line above it on a phone. Once the turn ran on past `web.forceStopAfter` (3 s here), the same seat reads
 * Force stop, that line names the background commands it also ends, and pressing it ends the turn `cancelled` at once and
 * names on the thread what it ended.
 *
 * The composer row's edges and the words a phone folds away are `apps/web/test/menu-boxes.system.test.ts`'s.
 *
 * A real browser every time: the frame after the press is a claim about boxes and styles, and a live session has neither.
 * Screenshots under `plugins/threads/artifacts/force-stop/` with `NOTRECODE_SCREENSHOTS=1`.
 */

/** Each page starts commands of its own names, so what one page ended never reads as the other's. */
const viewports: ReadonlyArray<Viewport & { readonly background: ReadonlyArray<string> }> = [
  { name: 'desktop', width: 1280, height: 800, background: ['tail -f /dev/null', 'sleep 600'] },
  { name: 'phone', width: 390, height: 844, touch: true, background: ['tail -F /dev/null', 'sleep 900'] },
]

describe('web: Stop becomes Force stop on a turn that runs on', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a turn still running after Stop offers Force stop, which cancels it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-force-stop-' })
          const gate = (viewport: Viewport) => path.join(gates, `${viewport.name}.open`)
          // Whatever the stop did to the command, the gate opens at the end so no loop outlives the test.
          yield* Effect.addFinalizer(() => Effect.ignore(Effect.forEach(viewports, viewport => fs.writeFileString(gate(viewport), ''))))
          const script = JSON.stringify(
            viewports.map(viewport => ({
              match: `Hang on ${viewport.name}`,
              toolCalls: [
                ...viewport.background.map((command, index) => ({
                  id: `${viewport.name}-background-${String(index)}`,
                  name: 'shell_run',
                  params: { command, background: true },
                })),
                { id: `${viewport.name}-hang`, name: 'shell_run', params: { command: `while [ ! -e ${gate(viewport)} ]; do sleep 0.05; done` } },
              ],
            })),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'force-stop'), { recursive: true })
          const { open, paths, pageErrors, invoke } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          for (const [key, value] of [
            ['agent-loop.agents', [{ id: 'default', tools: ['shell.run'] }]],
            ['approvals.mode', 'full-access'],
            // A command ends with a plain Stop: this one stands for a change that must finish first.
            ['agent-loop.steering', { interruptibleTools: [] }],
            ['web.forceStopAfter', 3],
          ] as const)
            yield* invoke('config.set', { key, value })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Hang on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* Effect.promise(() => page.locator('[data-part="calls-head"][data-status="running"]', { hasText: 'while' }).waitFor({ timeout: 60_000 }))
            yield* paths.shoot(page, `force-stop/${viewport.name}-00-running.png`)
            const drawn = yield* Effect.promise(() =>
              page.locator('#interrupt[aria-label="Stop"]').evaluate(async button => {
                const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
                if (button instanceof HTMLElement) button.click()
                // The first callback runs before the press is painted, the second after.
                await frame()
                await frame()
                const pressed = document.querySelector<HTMLElement>('#interrupt')
                const card = document.querySelector('[data-part="composer-card"]')?.getBoundingClientRect()
                const box = pressed?.getBoundingClientRect()
                return {
                  label: pressed?.getAttribute('aria-label'),
                  // What a person reads: the button's own word at a desk, the line above the row on a phone.
                  words: [document.querySelector<HTMLElement>('[data-part="stop-note"]'), pressed].map(element =>
                    element?.checkVisibility() === true ? element.innerText.trim() : '',
                  ),
                  inside: card !== undefined && box !== undefined && box.left >= card.left && box.right <= card.right,
                  least: box === undefined ? 0 : Math.round(Math.min(box.width, box.height)),
                }
              }),
            )
            assert.deepStrictEqual(
              drawn,
              {
                label: 'Stopping…',
                words: viewport.name === 'phone' ? ['Stopping…', ''] : ['', 'Stopping…'],
                inside: true,
                least: viewport.name === 'phone' ? 44 : 32,
              },
              `${viewport.name}: the frame after the press`,
            )
            yield* paths.shoot(page, `force-stop/${viewport.name}-03-stopping.png`)
            const force = page.locator('#interrupt[aria-label="Force stop"]')
            yield* Effect.promise(() => force.waitFor({ timeout: 30_000 }))
            yield* seeAttached(page, '#run-state[data-state="running"]')
            const names = `2 background commands: ${viewport.background.join(', ')}.`
            const ends = page.locator('[data-part="stop-note"]', { hasText: `Force stop ends this turn. Also ends ${names}` })
            yield* Effect.promise(() => ends.waitFor({ state: 'visible', timeout: 10_000 }))
            yield* paths.shoot(page, `force-stop/${viewport.name}-01-force-stop.png`)

            yield* Effect.promise(() => force.click())
            yield* seeAttached(page, '#run-state[data-state="cancelled"]')
            yield* seeAttached(page, '#send')
            yield* Effect.promise(() => page.getByText(`Force stop ended ${names}`).waitFor({ state: 'visible', timeout: 10_000 }))
            yield* paths.shoot(page, `force-stop/${viewport.name}-02-cancelled.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // A dev server's boot, a browser's, and two turns that each run on past their Stop.
      180_000,
    )
  })
})
