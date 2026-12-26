import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { LiveConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Option } from 'effect'
import { threadsAncestry } from './ancestry-contracts.ts'
import { threadsFork } from './contracts.ts'

/**
 * A fork of a thread that only reads only reads too; one of a thread in plan mode starts in its own mode. It is part of the plugin that forks, not of the config or the tools
 * plugin: a fork made while either is off must not come out able to write.
 */
export const onlyReadsFork = Effect.gen(function* () {
  // Without it (a bare kernel in a test) no setting can be written, so a thread that is held anyway is not forked.
  const live = yield* Effect.serviceOption(LiveConfig)

  return [
    contribute(threadsFork).admit({
      name: 'only-reads-known',
      guard: input =>
        Effect.map(OnlyReads.holdOf(input.threadId, threadsAncestry), ({ state, why }) => {
          if (state === 'unknown')
            return Verdict.deny('the settings of this thread could not be read, so nobody can say whether its fork may write. Fix them, then fork again.')
          if (state === 'held' && why === 'setting' && Option.isNone(live))
            return Verdict.deny('this thread only reads, and its fork could not be set to only read here.')

          return Verdict.allow
        }),
    }),
    contribute(threadsFork).around({
      name: 'only-reads-copied',
      wrap: next => input =>
        Effect.gen(function* () {
          const { state, why } = yield* OnlyReads.holdOf(input.threadId, threadsAncestry)
          const child = yield* next(input)
          // `unknown` here means the settings broke between the guard and this line: the copy is held, never let free.
          if (state === 'free' || (state === 'held' && why === 'plan') || Option.isNone(live)) return child
          yield* live.value.holdReads(child.id).pipe(
            Effect.mapError(
              error =>
                new OperationDenied({
                  operationId: threadsFork.id,
                  reason: `the fork ${child.id} was made, but could not be set to only read: ${error.message}. Do not use it.`,
                  by: 'only-reads',
                  hint: 'Check that the settings folder of this installation is readable and writable (`notre doctor`), then fork again.',
                }),
            ),
          )

          return child
        }),
    }),
  ]
})
