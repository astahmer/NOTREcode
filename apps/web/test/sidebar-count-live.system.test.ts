import { assert, describe, it } from '@effect/vitest'
import { Clock, Console, Effect, FileSystem, Path, Schema } from 'effect'
import { liveTimeout, openLiveSession, openThreads, platform, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The number beside Running follows the turns on an open page, with no reload (`plans/work/repeated-work.md`, ^r3cnt8wd):
 * the server counts less often after a message, and a turn that starts or ends still counts at once. The time each change
 * took to reach the screen is printed, not asserted.
 */

const Created = Schema.Struct({ id: Schema.String })
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

describe('web: the sidebar count of running threads', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'goes up when a turn starts and down when it ends, on a page nobody reloads',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-sidebar-count-' })
          const names = ['first', 'second'] as const
          const gate = (name: string) => path.join(gates, `${name}.open`)
          const script = JSON.stringify(
            names.flatMap(name => [
              {
                match: `Hold the ${name}`,
                toolCalls: [{ name: 'shell_run', params: { command: `while [ ! -e ${gate(name)} ]; do sleep 0.05; done; echo released` } }],
              },
              { match: `Hold the ${name}`, text: [`The ${name} is done.`] },
            ]),
          )
          const { open, pageErrors, invoke } = yield* openLiveSession(script, {
            devArgs: ['--project', path.resolve(import.meta.dirname, '..')],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['shell.run'], model: 'scripted/default' }] })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          const page = yield* open(desktop)
          yield* openThreads(page, desktop)
          yield* Effect.promise(() => page.evaluate(() => document.body.setAttribute('data-never-reloaded', '')))

          const drawn = page.locator('#section-running [data-part="section-count"]')
          const shows = (count: string | null) =>
            Effect.promise(() =>
              count === null
                ? drawn.waitFor({ state: 'detached', timeout: 30_000 })
                : drawn.filter({ hasText: new RegExp(`^${count}$`, 'u') }).waitFor({ state: 'visible', timeout: 30_000 }),
            )
          const timed = <E, R>(change: string, act: Effect.Effect<unknown, E, R>, count: string | null) =>
            Effect.gen(function* () {
              const from = yield* Clock.currentTimeMillis
              yield* act
              yield* shows(count)
              yield* Console.log(`sidebar count: ${change} → ${count ?? 'gone'} on screen after ${(yield* Clock.currentTimeMillis) - from} ms`)
            })
          const start = (name: string) =>
            Effect.gen(function* () {
              const { id } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: `The ${name} thread` }))
              yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: `Hold the ${name}` }] })
              yield* invoke('agent.run', { threadId: id, agent: 'default', wait: false })
            })

          yield* timed('one turn starts', start('first'), '1')
          yield* timed('a second turn starts', start('second'), '2')
          yield* timed('the first turn ends', fs.writeFileString(gate('first'), ''), '1')
          yield* timed('the second turn ends', fs.writeFileString(gate('second'), ''), null)

          const kept = yield* Effect.promise(() => page.evaluate(() => document.body.hasAttribute('data-never-reloaded')))
          assert.isTrue(kept, 'the page was never loaded again')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
