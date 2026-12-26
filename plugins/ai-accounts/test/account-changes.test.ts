import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { onFollowing } from '@notrecode/kernel/following'
import { CallerGrant } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { awaitEvent, runKind, runsPlugin, runsSignal, runsStart, runsWatch, WaitOutcome } from '@notrecode/runs'
import { Deferred, Effect, Exit, Fiber, Queue, Schema, Scope, Stream } from 'effect'
import { type AccountChange, accountsAdd, accountsDisable, accountsObserveRateLimits, accountsSelect, accountsWatch } from '../src/contracts.ts'
import { accountsKernel } from './harness.ts'

/**
 * Idle for 5 minutes, a live page read `accounts.list` and `accounts.working` 21 times each (20 duplicates): every
 * refresh announced each account it re-read as a `state` change even when only the reading's time moved, every routed
 * turn re-announced its thread's account, and the chips followed `runs.watch` to learn who works. Now a write that
 * changes nothing is not sent, a reading that only moved its time is `checked`, and the server announces `working`
 * itself when an account's running threads change.
 */

const turnsPlugin = definePlugin({
  id: 'fixture-turns',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'fixture.turn',
      description: 'Waits for the done event.',
      input: Schema.Struct({}),
      output: WaitOutcome,
      run: () => awaitEvent('done', { key: 'signal' }),
    }),
  ),
})

const window = { id: 'five_hour', usedPercent: 40, resetsAt: 1_900_000_000_000, status: 'allowed' as const }

describe('accounts.watch announces only what changed', () => {
  it.live('a repeated reading is checked, a repeated route says nothing', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude', displayName: 'Claude A' })
      const follows = yield* Deferred.make<void>()
      const seen = yield* Effect.forkScoped(
        kernel.stream(accountsWatch, {}).pipe(
          onFollowing(accountsWatch.id, Effect.asVoid(Deferred.succeed(follows, undefined))),
          Stream.takeUntil(change => change.change === 'updated'),
          Stream.runCollect,
        ),
      )
      yield* Deferred.await(follows)
      yield* kernel.invoke(accountsObserveRateLimits, { account: 'claude-a', windows: [window] })
      yield* kernel.invoke(accountsObserveRateLimits, { account: 'claude-a', windows: [window] })
      yield* kernel.invoke(accountsSelect, { kind: 'claude', thread: 't' })
      yield* kernel.invoke(accountsSelect, { kind: 'claude', thread: 't' })
      yield* kernel.invoke(accountsDisable, { account: 'claude-a' })
      const changes: ReadonlyArray<AccountChange> = yield* Fiber.join(seen)
      // Each reading saves its quota and its sign-in; the second pair only moved their time.
      assert.deepStrictEqual(
        changes.map(change => change.change),
        ['state', 'state', 'checked', 'checked', 'state', 'updated'],
      )
    }),
  )

  it.live('a run starting or ending for a routed thread announces its account working', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [runsPlugin(), turnsPlugin] })
      yield* kernel.invoke(accountsAdd, { id: 'first', kind: 'claude', priority: 0 })
      yield* kernel.invoke(accountsSelect, { kind: 'claude', thread: 'a' })
      const working = yield* Queue.unbounded<string>()
      const follows = yield* Deferred.make<void>()
      yield* kernel.stream(accountsWatch, {}).pipe(
        onFollowing(accountsWatch.id, Effect.asVoid(Deferred.succeed(follows, undefined))),
        Stream.filter(change => change.change === 'working'),
        Stream.runForEach(change => Queue.offer(working, change.account)),
        Effect.forkScoped,
      )
      // Once the watch says it follows, it hears the runs too: the first start is announced, without a second try.
      yield* Deferred.await(follows)
      yield* kernel.invoke(runsStart, { kind: 'fixture.turn', input: {}, threadId: 'unrouted', runId: 'turn-unrouted' })
      yield* kernel.invoke(runsStart, { kind: 'fixture.turn', input: {}, threadId: 'a', runId: 'turn-a' })
      const started = yield* Queue.take(working)
      yield* kernel.invoke(runsSignal, { event: 'done', runId: 'turn-a' })
      const ended = yield* Queue.take(working)
      assert.deepStrictEqual([started, ended], ['first', 'first'])
    }),
  )

  // Every open page read the running turns, their threads' states and their accounts again after each turn's event.
  it.live('three open pages follow the runs once, as the plugin itself, and the last to close ends it', () =>
    Effect.gen(function* () {
      const follows = yield* Queue.unbounded<{ readonly restricted: boolean }>()
      const ended = yield* Queue.unbounded<void>()
      const countingPlugin = definePlugin({
        id: 'fixture-counting',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsWatch).around({
            name: 'count the followers',
            wrap: next => input =>
              Stream.unwrap(
                Effect.gen(function* () {
                  yield* Queue.offer(follows, { restricted: (yield* CallerGrant) !== undefined })

                  return Stream.ensuring(next(input), Queue.offer(ended, undefined))
                }),
              ),
          }),
        ]),
      })
      const { kernel } = yield* accountsKernel({ plugins: [runsPlugin(), turnsPlugin, countingPlugin] })
      yield* kernel.invoke(accountsAdd, { id: 'first', kind: 'claude', priority: 0 })
      yield* kernel.invoke(accountsSelect, { kind: 'claude', thread: 'a' })

      /** A page that follows the accounts until its scope closes, and what it was told. */
      const open = Effect.gen(function* () {
        const page = yield* Scope.make()
        const told = yield* Queue.unbounded<string>()
        const ready = yield* Deferred.make<void>()
        yield* kernel.stream(accountsWatch, {}).pipe(
          onFollowing(accountsWatch.id, Effect.asVoid(Deferred.succeed(ready, undefined))),
          Stream.filter(change => change.change === 'working'),
          Stream.runForEach(change => Queue.offer(told, change.account)),
          Effect.forkIn(page),
        )
        yield* Deferred.await(ready)

        return { told, close: Scope.close(page, Exit.void) }
      })

      // The first page may use fewer operations than the others: what it may read decides nothing for them.
      const pages = [yield* open.pipe(Effect.provideService(CallerGrant, new Set([accountsWatch.id]))), yield* open, yield* open]
      assert.deepStrictEqual(yield* Queue.takeAll(follows), [{ restricted: false }])

      yield* kernel.invoke(runsStart, { kind: 'fixture.turn', input: {}, threadId: 'a', runId: 'turn-a' })
      assert.deepStrictEqual(yield* Effect.forEach(pages, page => Queue.take(page.told)), ['first', 'first', 'first'])

      for (const page of pages) yield* page.close
      yield* Queue.take(ended)
      const again = yield* open
      assert.strictEqual(yield* Queue.size(follows), 1, 'a page opened later follows the runs again')
      yield* kernel.invoke(runsSignal, { event: 'done', runId: 'turn-a' })
      assert.strictEqual(yield* Queue.take(again.told), 'first')
    }),
  )
})
