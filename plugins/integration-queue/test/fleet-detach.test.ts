import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Duration, Effect, FileSystem, Option, Path, Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { backgroundHook, readWithin } from '../src/landing-detach.ts'

/**
 * A consumer turn never waits on a hook or on a read (2026-12-14, the 30-minute stall): `tick` spawned main-check with a
 * `capture`, and that read waited for the shell's pipes and its exit, while the shell stayed alive as the parent of the
 * nohup'd hook. Every consumer therefore hung on its first turn, before composition, with the lanes idle and no ledger
 * row. A hook is started and never awaited; a composition read is abandoned at its window.
 */

const run = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const read = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
  })

/** Poll a file until it holds `text`, at most `seconds`: the hook's own process writes it, so this is real time. */
const waitFor = (file: string, text: string, seconds: number) =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + seconds * 1000
    while ((yield* Clock.currentTimeMillis) < until) {
      if ((yield* read(file)).includes(text)) return true
      // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the hook is another OS process and its own log is the only readiness signal; no Deferred or TestClock reaches across it
      yield* Effect.sleep(Duration.millis(100))
    }

    return false
  })

describe('landing detach', () => {
  it.live('starts a hook and returns before the hook has run, and the hook still writes its log', () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const fleet = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-detach-hook-' })
        const logFile = path.join(fleet, 'hook.log')
        // The hook runs until this test writes `go`, so a spawn that waited for its hook would never come back. It also
        // ends with the folder, should the test die first.
        const go = path.join(fleet, 'go')
        const spawned = yield* backgroundHook({
          fleet,
          command: `until [ -e '${go}' ] || [ ! -d '${fleet}' ]; do sleep 0.05; done; echo hook-ran`,
          logName: 'hook.log',
        }).pipe(Effect.timeoutOption('5 seconds'))
        const early = yield* read(logFile)
        yield* fs.writeFileString(go, '')
        assert.isTrue(Option.isSome(spawned), 'backgroundHook waited for its hook')
        assert.notInclude(early, 'hook-ran', 'the hook finished before this test let it')
        assert.isTrue(yield* waitFor(logFile, 'hook-ran', 15), 'the hook never wrote its log')
      }),
    ),
  )

  it.live('abandons a read that never answers at its window', () =>
    run(
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis
        const answer = yield* readWithin({ seconds: 1, effect: Effect.never })
        const elapsed = (yield* Clock.currentTimeMillis) - started
        assert.isTrue(Option.isNone(answer), 'a read that never answers came back with a value')
        assert.isBelow(elapsed, 5000, `the read window held the turn for ${String(elapsed)} ms`)
      }),
    ),
  )

  it.live('hands back what a read inside its window answers, untouched', () =>
    run(
      Effect.gen(function* () {
        const answer = yield* readWithin({ seconds: 10, effect: Effect.succeed('answers') })
        assert.deepStrictEqual(answer, Option.some('answers'))
      }),
    ),
  )
})
