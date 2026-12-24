// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Combobox, ComboboxEvents, Popover, PopoverEvents } from '@effect/ui-kit'
import { ScrollToTurn } from '@notrecode/web-plugin/scroll-to-turn'
import type { TurnRef } from '@notrecode/web-plugin/turn-list'
import { turnList } from '@notrecode/web-plugin/turn-list'
import { Effect } from 'effect'
import type { ThreadUsage } from '../src/usage-contracts.ts'
import { LoadTiming, LoadTurns, LoadUsage, MeterReadings, ThreadMeterMessage, ThreadMeterNoDeps } from '../src/ui/thread-meter.ts'

/**
 * dshfiles' composer statistics on the meter line (owner round 38, img5-7): turns and steps open Thread statistics,
 * tokens open Token usage, each figure an operation's answer and a figure nothing measured left out. Thread statistics
 * also lists the thread's turns to jump to (the turn rail's own list).
 */

const usage = {
  turns: 298,
  steps: 5327,
  tokens: 3_005_068_751,
  cacheHit: 97.14,
  costMicros: 1_177_430_000,
  uncachedInputTokens: 10_902,
  cachedInputTokens: 2_897_202_208,
  cacheWriteTokens: 103_976_176,
  outputTokens: 3_879_465,
  tokensPerSecond: 78.4,
}

const loaded = (overrides: Partial<ThreadUsage> = {}) => ThreadMeterMessage.Loaded({ thread: 't1', usage: { ...usage, ...overrides } })

describe('the thread meter on the composer’s meter line', () => {
  it.effect('reads turns and steps, then tokens, cache hit and cost, as dshfiles’ two pills', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadMeterNoDeps, {})
      s.expectHas(LoadUsage.make()).resolve(LoadUsage, loaded())
      s.expect(Locator.attr('data-meter', 'stats')).toHaveText('298 turns · 5327 steps · 78 tok/s')
      s.expect(Locator.attr('data-meter', 'tokens')).toHaveText('3005M tok · Cache hit 97.14% · ≈$1,177')
    }),
  )

  it('leaves the speed out when the last turn was not measured, and never rounds a slow one to 0', () => {
    const texts = (tokensPerSecond: number | null) => MeterReadings.stats({ ...usage, tokensPerSecond }).map(segment => segment.text)
    assert.deepStrictEqual(texts(null), ['298 turns', '5327 steps'])
    assert.deepStrictEqual(texts(0.4), ['298 turns', '5327 steps', '0.4 tok/s'])
  })

  it.effect('opens Thread statistics, reads the timing then, and drops what nothing measured', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadMeterNoDeps, {})
      s.expectHas(LoadUsage.make()).resolve(LoadUsage, loaded())
      s.childEmit(Popover, 'meter-stats', PopoverEvents.RequestedOpen({ triggerId: 'meter-stats-t1', reason: 'trigger-press' }))
      s.expect(Locator.attr('data-meter', 'stats')).toHaveAttribute('aria-expanded', 'true')
      s.expectHas(LoadTiming.make()).resolve(
        LoadTiming,
        ThreadMeterMessage.TimingLoaded({ timing: { llmMs: 39_660_000, toolMs: null, turnMs: null, activeMs: null, ttftMs: 3_600, tokensPerSecond: 191.4 } }),
      )
      s.expectHas(LoadTurns.make()).resolve(LoadTurns, ThreadMeterMessage.TurnsRead({ turns: [] }))
      s.expect(Locator.attr('data-meter-rows', 'stats')).toHaveText('LLM time11h 01mAvg time to first token (TTFT)3.6sTokens per second (TPS)191 tok/s')
    }),
  )

  it.effect('lists the token buckets under the exact total, and leaves out a cache that was never written', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(MeterReadings.usage(usage), [
        ['Cache hit', '97.14%'],
        ['Uncached input', '10,902 tok'],
        ['Cached input', '2,897,202,208 tok'],
        ['Cache write', '103,976,176 tok'],
        ['Output', '3,879,465 tok'],
        ['Cost', '≈$1,177.43'],
      ])
      const s = yield* HtmlScene.make(ThreadMeterNoDeps, {})
      s.expectHas(LoadUsage.make()).resolve(LoadUsage, loaded({ cacheWriteTokens: 0, cacheHit: 0, costMicros: 0 }))
      // A zero cache hit and no cost leave the pill; the popover still lists the cache hit.
      s.expect(Locator.attr('data-meter', 'tokens')).toHaveText('3005M tok')
      s.childEmit(Popover, 'meter-tokens', PopoverEvents.RequestedOpen({ triggerId: 'meter-tokens-t1', reason: 'trigger-press' }))
      s.expect(Locator.attr('data-meter-rows', 'tokens')).toHaveText('Cache hit0.00%Uncached input10,902 tokCached input2,897,202,208 tokOutput3,879,465 tok')
    }),
  )

  it.effect('draws no pill before a step ran, or when the totals could not be read', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadMeterNoDeps, {})
      s.expectHas(LoadUsage.make()).resolve(LoadUsage, ThreadMeterMessage.Loaded({ thread: 't1', usage: null }))
      s.expect(Locator.attr('data-meter', 'stats')).toBeAbsent()
      const fresh = yield* HtmlScene.make(ThreadMeterNoDeps, {})
      fresh
        .expectHas(LoadUsage.make())
        .resolve(LoadUsage, loaded({ turns: 0, steps: 0, tokens: 0, uncachedInputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }))
      fresh.expect(Locator.attr('data-meter', 'stats')).toBeAbsent()
    }),
  )

  it.effect('lists the thread’s turns, newest first, a message without words named by its answer, and filters them as they are typed', () =>
    Effect.gen(function* () {
      // The thread panel publishes what its rail counts (`turnList`): the jump list reads that list, never the messages.
      const turns: ReadonlyArray<TurnRef> = [
        { elementId: 'msg-a', title: 'first ask', preview: 'first answer', kind: 'Asked a question' },
        { elementId: 'msg-b', title: 'User message', preview: 'the reply that named it', kind: 'Edited files' },
      ]
      turnList.publish({ thread: 't2', turns })
      const s = yield* HtmlScene.make(ThreadMeterNoDeps, {})
      s.expectHas(LoadUsage.make()).resolve(LoadUsage, ThreadMeterMessage.Loaded({ thread: 't2', usage }))
      s.childEmit(Popover, 'meter-stats', PopoverEvents.RequestedOpen({ triggerId: 'meter-stats-t2', reason: 'trigger-press' }))
      // The rail's list is read when Thread statistics opens, as the timing is.
      s.expectHas(LoadTiming.make()).resolve(
        LoadTiming,
        ThreadMeterMessage.TimingLoaded({ timing: { llmMs: 1_200, toolMs: null, turnMs: null, activeMs: null, ttftMs: 400, tokensPerSecond: 40 } }),
      )
      s.expectHas(LoadTurns.make()).resolve(LoadTurns, ThreadMeterMessage.TurnsRead({ turns }))
      // Newest first (Slack's and Linear's jump-to open on the last turn taken), each under what it did.
      s.expect(Locator.attr('data-meter-turn')).toHaveCount(2)
      s.expect(Locator.attr('data-meter-turn', 'msg-b')).toHaveText('Edited filesthe reply that named it')
      s.expect(Locator.attr('data-meter-turn', 'msg-a')).toHaveText('Asked a questionfirst ask')
      s.childEmit(Combobox, 'meter-jump:t2', ComboboxEvents.RequestedInputValue({ inputValue: 'first', reason: 'input-change' }))
        .expect(Locator.attr('data-meter-turn'))
        .toHaveCount(1)
        .expect(Locator.attr('data-meter-turn', 'msg-a'))
        .toExist()
      s.childEmit(Combobox, 'meter-jump:t2', ComboboxEvents.RequestedInputValue({ inputValue: 'nothing like it', reason: 'input-change' }))
        .expect(Locator.attr('data-meter-turn'))
        .toBeAbsent()
        .expect(Locator.attr('data-meter-jump-empty'))
        .toHaveText('No turn matches “nothing like it”.')
    }),
  )

  it.effect('a picked turn runs the rail’s own scroll-to-turn and closes the popover', () =>
    Effect.gen(function* () {
      const turns: ReadonlyArray<TurnRef> = [
        { elementId: 'msg-a', title: 'first ask', preview: 'first answer', kind: 'Answered' },
        { elementId: 'msg-b', title: 'second ask', preview: '', kind: 'Ran commands' },
      ]
      turnList.publish({ thread: 't3', turns })
      const s = yield* HtmlScene.make(ThreadMeterNoDeps, {})
      s.expectHas(LoadUsage.make()).resolve(LoadUsage, ThreadMeterMessage.Loaded({ thread: 't3', usage }))
      s.childEmit(Popover, 'meter-stats', PopoverEvents.RequestedOpen({ triggerId: 'meter-stats-t3', reason: 'trigger-press' }))
        .resolve(
          LoadTiming,
          ThreadMeterMessage.TimingLoaded({ timing: { llmMs: 1_200, toolMs: null, turnMs: null, activeMs: null, ttftMs: 400, tokensPerSecond: 40 } }),
        )
        .resolve(LoadTurns, ThreadMeterMessage.TurnsRead({ turns }))
        // Pressing the row is the combobox's own pick (the kit's tests cover the press itself).
        .childEmit(Combobox, 'meter-jump:t3', ComboboxEvents.Picked({ value: 'msg-b', reason: 'item-press' }))
        // The typed command, the rail's press runs, with the row's element id: a view-only scroll would not show here.
        .expectExact(ScrollToTurn.make({ elementId: 'msg-b' }))
        .resolve(ScrollToTurn, undefined)
        .expect(Locator.attr('data-meter', 'stats'))
        .toHaveAttribute('aria-expanded', 'false')
    }),
  )
})
