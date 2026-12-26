import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { Effect } from 'effect'
import type { OnlyReadsReport } from '../src/only-reads-contracts.ts'
import { onlyReadsDockItem } from '../src/ui-metadata.ts'
import { OnlyReadsMessage, OnlyReadsNoDeps, StopWriters } from '../src/ui/only-reads.ts'

/**
 * What a thread that only reads says above its composer (plans/work/web-thread-ux.md, sc3cmdtn): "pending" with who can
 * still change files and one stop, then "on". It never says "on" while somebody is listed.
 */

type Writer = OnlyReadsReport['writers'][number]

const minute = 60_000
const now = 1_798_200_000_000

const writer = (over: Partial<Writer> = {}): Writer => ({
  runId: 'r1',
  threadId: 't1',
  agent: 'claude-code',
  kind: 'turn',
  startedAt: now - 4 * minute,
  label: null,
  title: 'Fix the login',
  ...over,
})

const reported = (
  state: OnlyReadsReport['state'],
  writers: ReadonlyArray<Writer> = [],
  options: { readonly at?: number; readonly by?: string; readonly why?: OnlyReadsReport['why'] } = {},
) => OnlyReadsMessage.Loaded({ report: { threadId: 't1', state, by: options.by ?? 't1', why: options.why ?? 'setting', writers }, now: options.at ?? now })

const reading = (held: boolean, pending: boolean, asked = 0) => Subscription.keyOf('report', [held, pending, asked])

const dock = Locator.attr('data-only-reads')
const notice = Locator.attr('data-notice', 'only-reads')
const line = Locator.attr('data-only-reads-line')
const stop = Locator.inside(notice, Locator.attr('data-notice-action'))

const scene = HtmlScene.make(OnlyReadsNoDeps, {})

describe('the notice of a thread that only reads', () => {
  it('stands over the composer of a thread, not of a draft', () => {
    assert.strictEqual(onlyReadsDockItem.slot, 'thread.composer.dock')
    assert.isFalse(slotWhenHolds({ when: onlyReadsDockItem.when, params: { threadId: '', scope: 'draft' } }))
    assert.isTrue(slotWhenHolds({ when: onlyReadsDockItem.when, params: { threadId: 't1' } }))
  })

  it.effect('draws nothing on a thread that may change files', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription(reading(false, false), reported('off'))
      s.expect(dock).toHaveAttribute('data-empty', 'true')
      s.expect(notice).toBeAbsent()
      s.expect(line).toBeAbsent()
    }),
  )

  it.effect('counts and names who can still change files, stops them all with one press, then says on', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription(reading(false, false), reported('pending', [writer(), writer({ runId: 'r2', threadId: 't2', agent: 'codex', startedAt: now - minute })]))
      s.expect(notice).toHaveText(
        /Only reads: pending\. 2 agents started earlier and can still change files: claude-code in this thread, started 4m ago; codex in “Fix the login”, started 1m ago\. A background command may still be writing too\. Stopping cuts the step in progress, which may leave a half-made change\./u,
      )
      s.expect(stop).toHaveText('Stop them now')
      s.expect(dock).toHaveAttribute('data-dock-approval', '')
      s.click(stop).expectHas(StopWriters.make({ runIds: ['r1', 'r2'] }))
      s.expect(stop).toHaveText('Stopping 2 agents…')
      s.resolve(StopWriters, OnlyReadsMessage.StopsAnswered({ refused: [], at: now }))
      // One ended, the other's CLI has not yet: still pending, never "on".
      s.subscription(reading(true, true, 1), reported('pending', [writer()], { at: now + 1_000 }))
      s.expect(dock).toHaveAttribute('data-only-reads', 'pending')
      s.subscription(reading(true, true, 1), reported('on', [], { at: now + 2_000 }))
      s.expect(dock).toHaveAttribute('data-dock-approval', false)
      s.expect(notice).toBeAbsent()
      s.expect(line).toHaveText(
        'Only reads: on. Agents here can read files but not change them. 2 agents stopped: check the last changes. A background command started earlier may still be writing.',
      )
    }),
  )

  it.effect('names the agent that did not stop and offers another try, whether its stop was refused or never ended', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription(reading(false, false), reported('pending', [writer()]))
      s.click(stop).resolve(StopWriters, OnlyReadsMessage.StopsAnswered({ refused: ['r1'], at: now }))
      s.expect(notice).toHaveText(/1 agent could not be stopped and can still change files: claude-code in this thread/u)
      s.expect(stop).toHaveText('Try again')
      s.click(stop).expectHas(StopWriters.make({ runIds: ['r1'] }))
      s.resolve(StopWriters, OnlyReadsMessage.StopsAnswered({ refused: [], at: now }))
      s.subscription(reading(true, true, 2), reported('pending', [writer()], { at: now + 14_000 }))
      s.expect(stop).toHaveText('Stopping 1 agent…')
      s.subscription(reading(true, true, 2), reported('pending', [writer()], { at: now + 15_000 }))
      s.expect(notice).toHaveText(/could not be stopped/u)
      s.expect(stop).toHaveText('Try again')
    }),
  )

  it.effect('a command left running is counted and has no stop: nothing stops one today', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription(reading(false, false), reported('pending', [writer({ kind: 'background', label: 'pnpm build' })]))
      s.expect(notice).toHaveText(
        /1 background command started earlier and can still change files: pnpm build \(claude-code\) in this thread.*It ends on its own\./u,
      )
      s.expect(stop).toBeAbsent()
    }),
  )

  it.effect('in plan mode says who can still change files until nobody can, then leaves it to the Plan chip', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription(reading(false, false), reported('pending', [writer()], { why: 'plan' }))
      s.expect(notice).toHaveText(/Plan mode: pending\. 1 agent started earlier and can still change files/u)
      s.expect(stop).toHaveText('Stop it now')
      s.subscription(reading(true, true), reported('on', [], { why: 'plan' }))
      s.expect(dock).toHaveAttribute('data-empty', 'true')
      s.expect(line).toBeAbsent()
      s.subscription(reading(true, false), reported('unknown', [], { why: 'plan' }))
      s.expect(notice).toHaveText(/Plan mode: unknown\..*agent-loop\.mode/u)
    }),
  )

  it.effect('says why a thread below only reads, and that an unreadable setting refuses changes', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription(reading(false, false), reported('on', [], { by: 't0' }))
      s.expect(line).toHaveText('Only reads: on. Agents here can read files but not change them, because a thread above this one only reads.')
      s.subscription(reading(true, false), reported('unknown'))
      s.expect(notice).toHaveText(/Only reads: unknown\. The setting could not be read, so changes are refused\./u)
    }),
  )

  it.effect('a list that could not be read is said, not taken for on', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription(reading(false, false), reported('on'))
      s.subscription(reading(true, false), OnlyReadsMessage.Failed({ message: 'the server did not answer', hidden: false }))
      s.expect(line).toBeAbsent()
      s.expect(notice).toHaveText(/Only reads: unknown\. Who can still change files could not be read: the server did not answer/u)
    }),
  )
})
