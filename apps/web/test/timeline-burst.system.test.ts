import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, notreCli, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A burst of commands is one row from its first call to its last, in the real app at 1280 and 390 px (owner
 * 2026-12-11: each running call drew its own row for half a second, then snapped into "Ran N commands"). A scripted turn
 * runs two quick commands, then one held open by a gate file: while it runs, the burst's one group names it in its head
 * and no running call has a row of its own; once the gate opens, the turn answers.
 *
 * Screenshots under `apps/web/artifacts/timeline-burst/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const answer = 'Patched the three files.'

describe('web: a burst of commands is one row while it runs', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a running call joins its burst, and the burst names it in its head',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-burst-' })
          const gate = (viewport: Viewport) => path.join(gates, `${viewport.name}.open`)
          const script = JSON.stringify(
            viewports.flatMap(viewport => [
              { match: `Patch on ${viewport.name}`, toolCalls: [{ id: `${viewport.name}-a`, name: 'shell_run', params: { command: 'echo listing' } }] },
              { match: `Patch on ${viewport.name}`, toolCalls: [{ id: `${viewport.name}-b`, name: 'shell_run', params: { command: 'echo searching' } }] },
              {
                match: `Patch on ${viewport.name}`,
                toolCalls: [
                  {
                    id: `${viewport.name}-c`,
                    name: 'shell_run',
                    params: { command: `while [ ! -e ${gate(viewport)} ]; do sleep 0.05; done\necho patched` },
                  },
                ],
              },
              { match: `Patch on ${viewport.name}`, text: [answer] },
            ]),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'timeline-burst'), { recursive: true })
          const { open, paths, pageErrors, home } = yield* openLiveSession(script, { devArgs: ['--project', project] })
          for (const args of [
            ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])],
            ['config', 'set', 'approvals.mode', 'full-access'],
          ])
            yield* notreCli(home, args)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Patch on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')

            const head = page.locator('[data-part="calls-head"][data-status="running"]', { hasText: 'while' })
            yield* Effect.promise(() => head.waitFor({ timeout: 60_000 }))
            const group = yield* Effect.promise(() => head.locator('xpath=..').getAttribute('data-calls'))
            assert.strictEqual(group, '3', 'the two settled calls and the running one are one group')
            assert.match(
              yield* Effect.promise(() => head.innerText()),
              /^Running while.*2 done$/su,
              'the head names the running call, then counts the settled ones',
            )
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('#messages [data-part="tool"][data-status="running"]').count()),
              0,
              'no running call has a row of its own',
            )
            yield* paths.shoot(page, `timeline-burst/${viewport.name}-01-running.png`)

            yield* fs.writeFileString(gate(viewport), '')
            yield* seeText(page, '#messages', answer)
            yield* seeAttached(page, '#run-state[data-state="completed"]')
            yield* paths.shoot(page, `timeline-burst/${viewport.name}-02-settled.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
