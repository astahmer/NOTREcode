import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Schema } from 'effect'
import { timestampsBuiltin } from '../src/builtin.ts'
import { TimestampsOptions } from '../src/settings.ts'
import { Configure, StampMessage, stampComponent } from '../src/ui/stamp.ts'

/**
 * The timestamps plugin: the time beside every message, tool call and turn card, drawn by an island in the timeline's
 * meta slots (`timeline.message.meta`, `timeline.tool.meta`, `timeline.rail.meta`); `show` picks absolute, relative or
 * nothing at all. The page proof is `plugins/timestamps/test/timeline-long.system.test.ts`.
 */

const at = new Date(2026, 11, 3, 21, 40).getTime()
const minutes = (count: number) => count * 60_000

/** The layout's place in a real kernel: it registers `ui.contributions`, and every plugin adds its entries to it. */
const uiBase = definePlugin({
  id: 'ui-base',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const contributed = (options: TimestampsOptions) =>
  Effect.gen(function* () {
    const [plugin] = yield* Effect.promise(() => timestampsBuiltin.load(options))
    if (plugin === undefined) return []
    const kernel = yield* makeKernel([uiBase, plugin])
    return yield* kernel.invoke(uiContributions, {})
  }).pipe(Effect.scoped)

describe('timestamps', () => {
  it('reads the time of day today, the day before it otherwise, and how long ago in the relative style', () => {
    const today = TextKit.clock({ at, now: at + minutes(5) })
    assert.match(today, /^\d{1,2}:\d{2}/u)
    assert.match(TextKit.clock({ at, now: at + 86_400_000 }), /^Yesterday \d{1,2}:\d{2}/u)
    assert.match(TextKit.clock({ at: new Date(2025, 0, 2, 9, 5).getTime(), now: at }), /2025/u)
  })

  it.effect('is on by default, absolute, beside messages, tool rows and the rail', () =>
    Effect.gen(function* () {
      assert.isTrue(timestampsBuiltin.enabledByDefault)
      const entries = yield* contributed({})
      const stamps = entries.filter(entry => entry.plugin === 'timestamps')
      assert.deepStrictEqual(
        stamps.map(entry => (entry._tag === 'SlotItem' ? [entry.slot, entry.source._tag === 'Island' ? entry.source.module : ''] : [])),
        [
          ['timeline.message.meta', '@notrecode/timestamps/ui/absolute'],
          ['timeline.tool.meta', '@notrecode/timestamps/ui/absolute'],
          ['timeline.rail.meta', '@notrecode/timestamps/ui/absolute'],
        ],
      )
      // A row with no time yet (a call still streaming: `at` is `0`) is skipped by the shell, so no stamp code loads for it.
      for (const entry of stamps) {
        const when = entry._tag === 'SlotItem' ? entry.when : undefined
        assert.isFalse(slotWhenHolds({ when, params: { at: '0' } }), entry.id)
        assert.isTrue(slotWhenHolds({ when, params: { at: String(at) } }), entry.id)
      }
    }),
  )

  it.effect('loads the relative island when asked, and contributes nothing when off', () =>
    Effect.gen(function* () {
      const relative = yield* contributed({ show: 'relative' })
      assert.isTrue(
        relative
          .filter(entry => entry.plugin === 'timestamps')
          .every(entry => entry._tag === 'SlotItem' && entry.source._tag === 'Island' && entry.source.module === '@notrecode/timestamps/ui/relative'),
      )
      const off = yield* contributed({ show: 'off' })
      assert.deepStrictEqual(
        off.filter(entry => entry.plugin === 'timestamps'),
        [],
      )
    }),
  )

  it('describes its one setting and refuses an unknown style', () => {
    const document = Schema.toJsonSchemaDocument(TimestampsOptions)
    assert.match(JSON.stringify(document), /relative/u)
    assert.isTrue(Schema.is(TimestampsOptions)({ show: 'off' }))
    assert.isFalse(Schema.is(TimestampsOptions)({ show: 'sometimes' }))
  })

  it.effect('draws the row time quietly, the full date as its tooltip, and nothing for a row with no time', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(stampComponent('absolute'), {})
      s.resolve(Configure, StampMessage.Configured({ at, now: at + minutes(5) }))
      s.expect(Locator.attr('data-part', 'timestamp')).toHaveAttribute('datetime', new Date(at).toISOString())
      s.expect(Locator.attr('data-part', 'timestamp')).toHaveAttribute('data-tip', TextKit.fullDate({ at }))
      s.expect(Locator.attr('data-part', 'timestamp')).toHaveText(TextKit.clock({ at, now: at + minutes(5) }))
      const empty = yield* HtmlScene.make(stampComponent('absolute'), {})
      empty.resolve(Configure, StampMessage.Configured({ at: 0, now: at }))
      empty.expect(Locator.attr('data-part', 'timestamp')).toBeAbsent()
    }),
  )

  it.effect('the relative style counts on as the clock ticks', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(stampComponent('relative'), {})
      s.resolve(Configure, StampMessage.Configured({ at, now: at + minutes(5) }))
      s.expect(Locator.attr('data-part', 'timestamp')).toHaveText('5m ago')
      s.subscription('clock', StampMessage.Ticked({ now: at + minutes(7) }))
      s.expect(Locator.attr('data-part', 'timestamp')).toHaveText('7m ago')
    }),
  )

  it.effect('the relative style reads ages in the one app-wide vocabulary (TextKit.age)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(stampComponent('relative'), {})
      s.resolve(Configure, StampMessage.Configured({ at, now: at + 20_000 }))
      s.expect(Locator.attr('data-part', 'timestamp')).toHaveText('just now')
      s.subscription('clock', StampMessage.Ticked({ now: at + 86_400_000 + minutes(60) }))
      s.expect(Locator.attr('data-part', 'timestamp')).toHaveText('1d ago')
    }),
  )
})
