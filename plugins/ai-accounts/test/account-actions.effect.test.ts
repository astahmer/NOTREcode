import { KernelClient } from '@notrecode/web-plugin/client'
import { pageDialogs } from '@notrecode/web-plugin/dialog'
import { toasts, type ToastInput } from '@notrecode/web-plugin/toast'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Schema, Stream } from 'effect'
import { AccountActions } from '../src/ui/account-actions.ts'

const clientOf = (calls: Array<{ readonly operation: string; readonly input: unknown }>) =>
  KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) => {
      calls.push({ operation: operation.id, input })
      if (operation.id !== 'accounts.remove') return Effect.die(new Error(`unexpected operation ${operation.id}`))

      return Schema.decodeUnknownEffect(operation.output)({ account: 'claude-work', profileDeleted: false }).pipe(
        Effect.mapError(error => new Error(`${operation.id} answered a shape its contract does not read: ${error.message}`)),
        Effect.orDie,
      )
    },
    invokeById: () => Effect.die('no invokeById in this test'),
    stream: () => Stream.empty,
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const heardToasts = () => {
  const heard: Array<ToastInput> = []
  const off = toasts.subscribe(input => heard.push(input))

  return { heard, off }
}

describe('AccountActions.remove', () => {
  it.effect('yes removes the profile and answers the words `<name> removed.`', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
      const { heard, off } = heardToasts()
      yield* Effect.gen(function* () {
        const asked = yield* Effect.forkChild(
          AccountActions.remove({ client: clientOf(calls), dialogs: pageDialogs, account: 'claude-work', name: 'ClaudeWork' }),
        )
        yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => pageDialogs.pending() !== undefined }))
        const open = pageDialogs.pending()
        assert.strictEqual(open?.request.title, 'Remove ClaudeWork?')
        if (open === undefined) return
        yield* pageDialogs.answer({ id: open.id, choice: 'confirm', by: 'human' })
        const answer = yield* Fiber.join(asked)
        assert.deepStrictEqual(answer, { _tag: 'Removed', notice: 'ClaudeWork removed.' })
        assert.deepStrictEqual(calls, [{ operation: 'accounts.remove', input: { account: 'claude-work', confirm: true } }])
        assert.deepStrictEqual(
          heard.map(toast => toast.message),
          ['ClaudeWork removed.'],
        )
      }).pipe(Effect.ensuring(Effect.sync(() => off())))
    }),
  )

  it.effect('no keeps the profile, answers `Kept`, and never calls `accounts.remove`', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
      const { heard, off } = heardToasts()
      yield* Effect.gen(function* () {
        const asked = yield* Effect.forkChild(
          AccountActions.remove({ client: clientOf(calls), dialogs: pageDialogs, account: 'claude-work', name: 'ClaudeWork' }),
        )
        yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => pageDialogs.pending() !== undefined }))
        const open = pageDialogs.pending()
        if (open === undefined) return
        yield* pageDialogs.answer({ id: open.id, choice: 'cancel', by: 'human' })
        const answer = yield* Fiber.join(asked)
        assert.deepStrictEqual(answer, { _tag: 'Kept' })
        assert.deepStrictEqual(calls, [])
        assert.deepStrictEqual(heard, [])
      }).pipe(Effect.ensuring(Effect.sync(() => off())))
    }),
  )
})
