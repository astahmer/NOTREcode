import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Option, Path, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { serveControl } from '../src/commands/serve-control.ts'
import { served } from '../src/served.ts'

/**
 * After the whole machine went down, `serve.lock` and `served.json` still name the old server's pid, and the OS may have
 * given that number to any program since. That program started after the lock was written, so it never wrote it: a server
 * nobody starts by hand (launchd, systemd) must take the home, and `notre serve stop` must not signal the stranger.
 */

/** Long before any process of this machine started: a lock a server wrote before the crash. */
const beforeTheCrash = 1_000_000_000

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lock-holder-' })
  const lock = path.join(home, 'servers', 'serve.lock')
  yield* fs.makeDirectory(path.dirname(lock), { recursive: true })
  const leave = (options: { readonly pid: number; readonly crashed: boolean }) =>
    Effect.gen(function* () {
      const record = { schema: 3, pid: options.pid, url: 'http://127.0.0.1:9', startedAt: 1, safe: false, safeHint: null, build: 'b1', version: '0.0.0-test' }
      yield* fs.writeFileString(path.join(home, 'servers', 'served.json'), JSON.stringify(record))
      yield* fs.writeFileString(lock, JSON.stringify({ pid: options.pid }))
      if (options.crashed) yield* fs.utimes(lock, beforeTheCrash, beforeTheCrash)
    })
  const claim = served.claim({ home, notreCommand: 'notre' })

  return { home, leave, claim, lockText: fs.readFileString(lock) }
})

/** A living program of this test's own, which says when it runs. `title` renames it the way `notre serve` names itself. */
const program = (title: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const script = `process.title = ${JSON.stringify(title)}; console.log('runs'); setInterval(() => {}, 60000)`
    const child = yield* spawner.spawn(ChildProcess.make(globalThis.process.execPath, ['-e', script], { stdin: 'ignore' }))
    yield* child.stdout.pipe(Stream.decodeText, Stream.take(1), Stream.runDrain)

    return Number(child.pid)
  })

const live = <E>(name: string, test: () => Effect.Effect<void, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie))

describe('the lock of a server that went down with the machine', () => {
  live('is taken over when its pid now belongs to another program', () =>
    Effect.gen(function* () {
      const { home, leave, claim, lockText } = yield* scratch
      yield* leave({ pid: yield* program('some editor'), crashed: true })
      assert.isFalse(yield* served.heldLive(home))
      assert.isTrue(Option.isNone(yield* claim), 'no server is replaced')
      assert.deepStrictEqual(JSON.parse(yield* lockText), { pid: (yield* Host).pid })
    }),
  )

  live('is no server to stop: the program that has its pid now is never signalled', () =>
    Effect.gen(function* () {
      const { home, leave } = yield* scratch
      yield* leave({ pid: yield* program('some editor'), crashed: true })
      assert.strictEqual((yield* serveControl.inspect(home))._tag, 'Stopped')
    }),
  )

  live('still holds while its pid runs a `notre serve`, whatever the clock says', () =>
    Effect.gen(function* () {
      const { home, leave, claim } = yield* scratch
      yield* leave({ pid: yield* program('notre serve :7340'), crashed: true })
      assert.isTrue(yield* served.heldLive(home))
      assert.include((yield* Effect.flip(claim)).message, 'already holds')
    }),
  )

  live('still holds while the process that runs is older than the lock', () =>
    Effect.gen(function* () {
      const { home, leave, claim } = yield* scratch
      yield* leave({ pid: yield* program('some editor'), crashed: false })
      assert.isTrue(yield* served.heldLive(home))
      assert.include((yield* Effect.flip(claim)).message, 'already holds')
    }),
  )

  // 2026-12-25, in a sandbox: a server killed in a container started again with the same pid and took the dead one for itself.
  live('is taken over by a server that starts again with the pid the lock names', () =>
    Effect.gen(function* () {
      const { leave, claim, lockText } = yield* scratch
      const { pid } = yield* Host
      yield* leave({ pid, crashed: true })
      assert.isTrue(Option.isNone(yield* claim), 'no server is replaced')
      assert.deepStrictEqual(JSON.parse(yield* lockText), { pid })
    }),
  )

  live('still holds when this process wrote the lock after it started', () =>
    Effect.gen(function* () {
      const { home, leave, claim } = yield* scratch
      yield* leave({ pid: (yield* Host).pid, crashed: false })
      assert.isTrue(yield* served.heldLive(home))
      assert.include((yield* Effect.flip(claim)).message, 'already holds')
    }),
  )
})
