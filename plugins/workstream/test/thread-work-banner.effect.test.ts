// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { threadWorkBanner, threadWorkEntries, workCard } from '../src/ui-metadata.ts'
import threadWorkBannerIsland, {
  DeclineAsk,
  LoadThreadWork,
  StartThreadWork,
  ThreadWorkBanner,
  ThreadWorkBannerMessage,
  ThreadWorkBannerNoDeps,
} from '../src/ui/thread-work-banner.ts'

const part = Locator.attr('data-part', 'thread-work')
const row = (id: string) => ({ key: `p:${id}`, project: 'p', id, proposed: false })

const started = (threadId: string) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadWorkBannerNoDeps, {})

    s.expectHas(StartThreadWork.make()).resolve(StartThreadWork, ThreadWorkBannerMessage.Started({ threadId, panel: 'p1', open: false }))
    s.expectHas(LoadThreadWork.make({ threadId }))
    return s
  })

describe('the thread work dock item', () => {
  it.effect('sits in the composer dock after the automations, and the threadWork setting picks the line, the card, both or neither', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(threadWorkBanner, {
        _tag: 'SlotItem',
        plugin: 'workstream',
        slot: 'thread.composer.dock',
        id: 'workstream.thread-work-banner',
        rank: 350,
        title: 'Workstream',
        source: { _tag: 'Island', module: '@notrecode/workstream/ui/thread-work-banner' },
      })
      assert.deepStrictEqual(threadWorkEntries('both'), [threadWorkBanner, workCard])
      assert.deepStrictEqual(threadWorkEntries('banner'), [threadWorkBanner])
      assert.deepStrictEqual(threadWorkEntries('card'), [workCard])
      assert.deepStrictEqual(threadWorkEntries('none'), [])
      assert.strictEqual(threadWorkBannerIsland.component, ThreadWorkBanner)
      assert.strictEqual(threadWorkBannerIsland.events, IslandEvents)
    }),
  )

  it.effect('draws nothing for a thread linked to no work', () =>
    Effect.gen(function* () {
      const s = yield* started('t1')
      s.resolve(LoadThreadWork, ThreadWorkBannerMessage.Loaded({ rows: [] }))
      s.expect(part).toHaveAttribute('hidden')
    }),
  )

  it.effect('folded, counts what landed and names the first open row; unfolded, a row opens the Workstreams panel on it', () =>
    Effect.gen(function* () {
      const s = yield* started('t1')
      s.resolve(
        LoadThreadWork,
        ThreadWorkBannerMessage.Loaded({
          rows: [
            { ...row('ak000001'), title: 'Board stages from Work-Done', stage: 'landed', stageText: 'Landed' },
            { ...row('ak000002'), title: 'Questions without waiting', stage: 'built', stageText: 'Built · #2 to land' },
            { ...row('ak000003'), title: 'Workstream banner', stage: 'in-progress', stageText: 'In progress' },
          ],
        }),
      )
      s.expect(Locator.attr('data-thread-work-action', 'toggle')).toHaveText('Workstream1/3Questions without waitingBuilt · #2 to land')
      s.expect(Locator.attr('data-thread-work-row', 'p:ak000001')).toBeAbsent()
      s.click(Locator.attr('data-thread-work-action', 'toggle'))
      s.expect(Locator.attr('data-thread-work-action', 'toggle')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-part', 'thread-work-next')).toBeAbsent()
      s.expect(Locator.attr('data-thread-work-row', 'p:ak000003')).toHaveText('Workstream bannerIn progress')
      s.click(Locator.attr('data-thread-work-row', 'p:ak000002')).emitted(
        IslandEvents.OpenPanel({ kind: 'workstream.work', params: { thread: 't1', item: 'p:ak000002' } }),
      )
    }),
  )

  it.effect('an ask captured from a relayed owner message, still open, is declined in one press and the rows reload', () =>
    Effect.gen(function* () {
      const s = yield* started('t1')
      s.resolve(
        LoadThreadWork,
        ThreadWorkBannerMessage.Loaded({
          rows: [
            { ...row('ak000004'), title: 'Wrong split of a sentence', stage: 'queued', stageText: 'Queued', proposed: true },
            { ...row('ak000005'), title: 'Workstream banner', stage: 'in-progress', stageText: 'In progress' },
          ],
        }),
      )
      s.click(Locator.attr('data-thread-work-action', 'toggle'))
      s.expect(Locator.attr('data-thread-work-decline', 'p:ak000005')).toBeAbsent()
      s.click(Locator.attr('data-thread-work-decline', 'p:ak000004'))
      s.expectHas(DeclineAsk.make({ threadId: 't1', project: 'p', id: 'ak000004' })).resolve(
        DeclineAsk,
        ThreadWorkBannerMessage.Loaded({ rows: [{ ...row('ak000005'), title: 'Workstream banner', stage: 'in-progress', stageText: 'In progress' }] }),
      )
      s.expect(Locator.attr('data-thread-work-row', 'p:ak000004')).toBeAbsent()
    }),
  )

  it.effect('a failed read says so instead of drawing nothing', () =>
    Effect.gen(function* () {
      const s = yield* started('t1')
      s.resolve(LoadThreadWork, ThreadWorkBannerMessage.Failed({ message: "Could not read the thread's work: offline" }))
      s.expect(Locator.attr('role', 'alert')).toHaveText("Could not read the thread's work: offline")
    }),
  )
})
