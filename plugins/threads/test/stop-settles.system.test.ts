import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, liveTimeout, notreCli, openLiveSession, platform, press, seeAttached, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * After Stop/Force stop cancels a turn, its interrupted tool row and the composer's running-tool chip settle to a stopped
 * state: the row reads Stopped (never Running), and the chip with its spinner goes. In the real app at 1280 and 390 px,
 * a scripted turn runs a command held open by a gate file nobody opens, so Stop records the cancel and Force stop ends
 * the turn at once.
 *
 * Screenshots under `plugins/threads/artifacts/stop-settles/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: a cancelled turn settles its tool row and running chip', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a stopped turn marks its interrupted tool Stopped and hides the running-tool chip',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-stop-settles-' })
          const gate = (viewport: Viewport) => path.join(gates, `${viewport.name}.open`)
          yield* Effect.addFinalizer(() => Effect.ignore(Effect.forEach(viewports, viewport => fs.writeFileString(gate(viewport), ''))))
          const script = JSON.stringify(
            viewports.map(viewport => ({
              match: `Hang on ${viewport.name}`,
              toolCalls: [
                {
                  id: `${viewport.name}-hang`,
                  name: 'shell_run',
                  params: { command: `while [ ! -e ${gate(viewport)} ]; do sleep 0.05; done` },
                },
              ],
            })),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'stop-settles'), { recursive: true })
          const { open, paths, pageErrors, home } = yield* openLiveSession(script, {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          for (const args of [
            ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])],
            ['config', 'set', 'approvals.mode', 'full-access'],
            ['config', 'set', 'web.forceStopAfter', '1'],
          ])
            yield* notreCli(home, args)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Hang on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* Effect.promise(() => page.locator('[data-part="calls-head"][data-status="running"]', { hasText: 'while' }).waitFor({ timeout: 60_000 }))
            yield* Effect.promise(() => page.locator('[data-running-tool]').waitFor({ state: 'visible', timeout: 30_000 }))
            yield* paths.shoot(page, `stop-settles/${viewport.name}-01-running.png`)

            yield* Effect.promise(() => page.locator('#interrupt[aria-label="Stop"]').click())
            const force = page.locator('#interrupt[aria-label="Force stop"]')
            yield* Effect.promise(() => force.waitFor({ timeout: 30_000 }))
            yield* Effect.promise(() => force.click())
            yield* seeAttached(page, '#run-state[data-state="cancelled"]')
            yield* seeAttached(page, '#send')
            yield* paths.shoot(page, `stop-settles/${viewport.name}-02-cancelled.png`)

            const settled = yield* Effect.promise(() =>
              page
                .locator('#messages [data-part="tool"][data-status="stopped"]')
                .first()
                .waitFor({ timeout: 10_000 })
                .then(
                  () => true,
                  () => false,
                ),
            )
            const after = yield* Effect.promise(() =>
              page.evaluate(() => ({
                tools: [...document.querySelectorAll('#messages [data-part="tool"]')].map(element => ({
                  status: element.getAttribute('data-status'),
                  text: element.textContent ?? '',
                })),
                calls: [...document.querySelectorAll('#messages [data-part="calls-head"]')].map(element => ({
                  status: element.getAttribute('data-status'),
                  text: element.textContent ?? '',
                })),
                runningTool: document.querySelector('[data-running-tool]')?.outerHTML ?? null,
              })),
            )
            yield* paths.shoot(page, `stop-settles/${viewport.name}-03-settled.png`)
            assert.isTrue(settled, `the interrupted tool row reads Stopped (${JSON.stringify(after.tools)})`)
            assert.deepStrictEqual(
              after.calls.filter(head => head.status === 'running'),
              [],
              `no running group head remains (${JSON.stringify(after)})`,
            )
            assert.strictEqual(after.runningTool, null, `the running-tool chip and its spinner are gone (${JSON.stringify(after)})`)
            assert.isTrue(
              after.tools.some(tool => tool.status === 'stopped' && tool.text.includes('Stopped')),
              `the stopped tool row says Stopped (${JSON.stringify(after.tools)})`,
            )
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
