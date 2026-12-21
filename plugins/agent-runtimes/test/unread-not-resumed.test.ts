import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Logger, References } from 'effect'
import { unreadNotResumed } from '../src/unread-not-resumed.ts'

// 2026-12-21: about ten of these warnings followed a handover's "stopped pid" line, and nothing told whether the old or
// the new server logged them.
describe('a recovery pass that did not resume unread input', () => {
  it.effect('warns with the pid of the server that logged it', () =>
    Effect.gen(function* () {
      const logged: Array<{ readonly level: string; readonly pid: unknown }> = []
      const logger = Logger.make<unknown, void>(options => {
        logged.push({ level: options.logLevel, pid: options.fiber.getRef(References.CurrentLogAnnotations)['pid'] })
      })
      yield* unreadNotResumed({ threadId: 'thread-1', cause: Cause.fail('refused') }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })))

      assert.strictEqual(logged.length, 1)
      assert.strictEqual(logged[0]?.level, 'Warn')
      assert.strictEqual(logged[0]?.pid, process.pid)
    }),
  )
})
