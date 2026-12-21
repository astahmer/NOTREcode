import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { testOwnerEnv } from '@notrecode/host'
import { Effect, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const fixture = new URL('./fixtures/serve-exit-child.ts', import.meta.url)

/**
 * The exit guard in a real process: a stuck teardown ends by the guard's SIGKILL after it names the held runs, and a
 * clean one exits as soon as its work is done even with a ten-minute grace, which proves the disarmed guard keeps no
 * timer referenced on the event loop (a referenced one would hold the child past this test's timeout).
 */
describe('a stopping server process ends within its exit grace', () => {
  const run = (options: { readonly teardown: 'stuck' | 'clean' | 'lingering'; readonly graceMs: number }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(
        ChildProcess.make('node', [yield* path.fromFileUrl(fixture)], {
          env: { ...(yield* testOwnerEnv), SERVE_EXIT_TEARDOWN: options.teardown, NOTRECODE_SERVE_EXIT_GRACE_MS: String(options.graceMs) },
          extendEnv: true,
          stdin: 'ignore',
          killSignal: 'SIGKILL',
        }),
      )
      const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))], {
        concurrency: 2,
      })
      const code = yield* child.exitCode.pipe(Effect.exit)

      return { stdout, stderr, code }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

  it.live('forces the exit of a process whose teardown never ends, naming the runs it held', () =>
    Effect.gen(function* () {
      const ended = yield* run({ teardown: 'stuck', graceMs: 50 })
      assert.include(ended.stdout, 'stopped')
      assert.include(ended.stderr, 'run-held')
      assert.include(ended.stderr, 'forcing the exit')
    }),
  )

  it.live('forces the exit of a process whose teardown ended while a fiber outside it keeps running', () =>
    Effect.gen(function* () {
      const ended = yield* run({ teardown: 'lingering', graceMs: 50 })
      assert.include(ended.stdout, 'stopped')
      assert.include(ended.stderr, 'forcing the exit')
    }),
  )

  it.live('lets a process whose teardown ends exit at once, however long the grace', () =>
    Effect.gen(function* () {
      const ended = yield* run({ teardown: 'clean', graceMs: 600_000 })
      assert.include(ended.stdout, 'stopped')
      assert.strictEqual(ended.stderr, '')
      assert.deepStrictEqual(ended.code._tag === 'Success' ? Number(ended.code.value) : ended.code, 0)
    }),
  )
})
