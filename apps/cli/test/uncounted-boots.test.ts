import { assert, it } from '@effect/vitest'
import { bootScope, type BootScope } from '@notrecode/runtime/boot-scope'
import { Effect } from 'effect'
import { uncounted } from './uncounted-boots.ts'

/**
 * 2026-12-24: the turn that loads a worker's first runtime was charged to the first file of that worker. Alone,
 * `command-aliases.test.ts` failed for 61 operations it never calls; in a group it passed.
 */
it.effect('a start that only loads the runtime boots what the file boots, and that file is not charged for its calls', () =>
  Effect.gen(function* () {
    const calls: Array<string> = []
    const before = bootScope.choose
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        bootScope.choose = before
      }),
    )
    const only = ['threads']
    bootScope.choose = () => Effect.succeed({ only, watch: { reached: operation => calls.push(operation), absent: operation => calls.push(operation) } })
    const request = { entries: [], enabled: new Set<string>(), asked: new Set<string>() }
    const boot = (operation: string) =>
      Effect.map(
        Effect.suspend(() => bootScope.choose?.(request) ?? Effect.succeed<BootScope | undefined>(undefined)),
        scope => {
          scope?.watch.reached?.(operation)
          scope?.watch.absent?.(operation)

          return scope?.only
        },
      )

    assert.deepStrictEqual(yield* uncounted(boot('agent.run')), only)
    assert.deepStrictEqual(calls, [])
    yield* boot('threads.list')
    assert.deepStrictEqual(calls, ['threads.list', 'threads.list'], 'the next boot is watched again')
  }).pipe(Effect.scoped),
)
