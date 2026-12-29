import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { runningToolItem } from '../src/ui-metadata.ts'
import runningToolIsland, { ReadThread, RunningTool, RunningToolMessage, RunningToolNoDeps } from '../src/ui/running-tool.ts'

/** DSH's running tool beside the composer's model: the call the turn runs now and how long it has run. */

const chip = Locator.attr('data-running-tool', 'c1')
const calls = Subscription.keyOf('calls', 't1')

const placed = Effect.gen(function* () {
  const s = yield* HtmlScene.make(RunningToolNoDeps, {})
  s.resolve(ReadThread, RunningToolMessage.Placed({ threadId: 't1' }))

  return s
})

describe('the running tool beside the model', () => {
  it.effect('is declared as an island in the composer row’s end group, where the shell drew it', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(runningToolItem.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/running-tool' })
      assert.strictEqual(runningToolItem.slot, 'thread.composer.end')
      // Before `core:more` (rank 100): a label that changes width never shifts more or the model picker.
      assert.isBelow(runningToolItem.rank, 100)
      assert.strictEqual(runningToolIsland.component, RunningTool)
      assert.strictEqual(runningToolIsland.events, IslandEvents)
    }),
  )

  it.effect('names the call by its command and counts from its start; it goes once the call ends', () =>
    Effect.gen(function* () {
      const s = yield* placed
      assert.deepStrictEqual([...s.subscriptions], [calls])
      s.subscription(
        calls,
        RunningToolMessage.Called({ call: { runId: 'run-1', callId: 'c1', label: 'pnpm', detail: 'pnpm exec vitest run', startedAt: 1_000 } }),
      )
      s.expect(chip).toHaveAttribute('data-tip', 'pnpm exec vitest run')
      s.subscription('tick', RunningToolMessage.Ticked({ now: 4_000 }))
      s.expect(Locator.attr('data-part', 'running-time')).toHaveText('3s')
      // Another call's end changes nothing; this one's removes the chip.
      s.subscription(calls, RunningToolMessage.Ended({ callId: 'c0' }))
      s.expect(chip).toHaveText(/pnpm/u)
      s.subscription(calls, RunningToolMessage.Ended({ callId: 'c1' }))
      s.expect(chip).toBeAbsent()
      assert.deepStrictEqual([...s.subscriptions], [calls])
    }),
  )

  it.effect('a turn that ends takes the chip with it', () =>
    Effect.gen(function* () {
      const s = yield* placed
      s.subscription(calls, RunningToolMessage.Called({ call: { runId: 'run-1', callId: 'c1', label: 'read', detail: 'fs.read', startedAt: 1_000 } }))
      s.subscription(calls, RunningToolMessage.Ended({ callId: '' }))
      s.expect(chip).toBeAbsent()
    }),
  )

  it.effect('a cancelled run settles the chip from its journal even with no turn event', () =>
    Effect.gen(function* () {
      const s = yield* placed
      s.subscription(calls, RunningToolMessage.Called({ call: { runId: 'run-7', callId: 'c1', label: 'while', detail: 'while true', startedAt: 1_000 } }))
      assert.includeMembers([...s.subscriptions], [calls, 'tick', Subscription.keyOf('run', ['run-7'])])
      s.subscription(Subscription.keyOf('run', ['run-7']), RunningToolMessage.Ended({ callId: '' }))
      s.expect(chip).toBeAbsent()
      assert.deepStrictEqual([...s.subscriptions], [calls])
    }),
  )
})

describe('a call the page finds stored after it started', () => {
  const stored = { runId: 'run-1', callId: 'c1', label: 'sleep', detail: 'sleep 90', startedAt: 1_000 }

  it.effect('is shown with its command when no live event came first', () =>
    Effect.gen(function* () {
      const s = yield* placed
      s.subscription(calls, RunningToolMessage.Found({ call: stored }))
      s.expect(chip).toHaveAttribute('data-tip', 'sleep 90')
    }),
  )

  it.effect('is not shown once its own end came first', () =>
    Effect.gen(function* () {
      const s = yield* placed
      s.subscription(calls, RunningToolMessage.Ended({ callId: 'c1' }))
      s.subscription(calls, RunningToolMessage.Found({ call: stored }))
      s.expect(chip).toBeAbsent()
    }),
  )

  it.effect('is not shown once the turn ended first', () =>
    Effect.gen(function* () {
      const s = yield* placed
      s.subscription(calls, RunningToolMessage.Ended({ callId: '' }))
      s.subscription(calls, RunningToolMessage.Found({ call: stored }))
      s.expect(chip).toBeAbsent()
    }),
  )

  it.effect('leaves a live call on the chip when a stored one of another id arrives', () =>
    Effect.gen(function* () {
      const s = yield* placed
      s.subscription(calls, RunningToolMessage.Called({ call: { ...stored, callId: 'c2', label: 'pnpm', detail: 'pnpm test', startedAt: 2_000 } }))
      s.subscription(calls, RunningToolMessage.Found({ call: stored }))
      s.expect(Locator.attr('data-running-tool', 'c2')).toHaveAttribute('data-tip', 'pnpm test')
    }),
  )

  it.effect('a stored read that answers after the call ended stays off; the next stored call shows', () =>
    Effect.gen(function* () {
      const s = yield* placed
      const other = Locator.attr('data-running-tool', 'c2')
      s.subscription(calls, RunningToolMessage.Found({ call: stored }))
      s.expect(chip).toHaveAttribute('data-tip', 'sleep 90')
      // The live end of c1 is lost in the gap; the next stored read ends it from the results the thread holds.
      s.subscription(calls, RunningToolMessage.Ended({ callId: 'c1' }))
      s.expect(chip).toBeAbsent()
      s.subscription(calls, RunningToolMessage.Found({ call: { ...stored, callId: 'c2', label: 'pnpm', detail: 'pnpm test', startedAt: 2_000 } }))
      s.expect(other).toHaveAttribute('data-tip', 'pnpm test')
      // A read that still holds c1 as running, answered late, does not bring it back over c2.
      s.subscription(calls, RunningToolMessage.Found({ call: stored }))
      s.expect(other).toHaveAttribute('data-tip', 'pnpm test')
      s.expect(chip).toBeAbsent()
    }),
  )
})
