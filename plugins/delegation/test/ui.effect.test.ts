import { Story } from '@effect/ui/testing'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { ChildStatus } from '../src/contracts.ts'
import { subagentsPanel } from '../src/ui-metadata.ts'
import subagentsIsland, { AskStop, LoadChildren, StopChild, Subagents, SubagentsEvents, SubagentsMessage, SubagentsNoDeps } from '../src/ui/children.ts'

/**
 * The Subagents panel: the children a coordinator thread delegated to, each with its agent, its run state, whether it
 * reported back and the first line of its latest result, with Open (the child's thread, through the island's one upward
 * event, never a new turn) and Stop (agent.interrupt, a person's decision behind a confirm). The panel re-reads when a
 * child settles, so a child that reported moves its row without a reload and without a timer.
 */

/** One child as `agent.children` returns it: the fixtures only vary what the panel draws. */
const child = (runId: string, over: Partial<ChildStatus> = {}): ChildStatus => ({
  threadId: `thread-${runId}`,
  runId,
  agent: 'worker',
  title: 'apples',
  depth: 1,
  parentThreadId: 'thread-coordinator',
  task: 'Task: count apples',
  state: 'running',
  reported: false,
  result: null,
  triggerId: 'trigger-1',
  ...over,
})

const loaded = (threadId: string, children: ReadonlyArray<ChildStatus>) => SubagentsMessage.Loaded({ threadId, children: [...children] })

describe('Subagents on Effect UI', () => {
  it.effect('the entry it contributes is a PanelKind whose code is its own island module', () =>
    Effect.sync(() =>
      assert.deepStrictEqual(subagentsPanel, {
        _tag: 'PanelKind',
        plugin: 'delegation',
        id: 'subagents',
        title: 'Subagents',
        category: 'agents',
        icon: 'layers',
        multiple: true,
        params: ['threadId'],
        source: { _tag: 'Island', module: '@notrecode/delegation/ui/children' },
      }),
    ),
  )

  it.effect('the module the layout loads is the component with its two calls provided, and its events schema', () =>
    Effect.sync(() => {
      assert.strictEqual(subagentsIsland.component, Subagents)
      assert.strictEqual(subagentsIsland.events, SubagentsEvents)
    }),
  )

  it.effect('scene: three children draw as three rows, each with its agent, state, report and latest result line', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SubagentsNoDeps, {})
      s.resolve(
        LoadChildren,
        loaded('thread-coordinator', [
          child('run_aaaaaaaa', { title: 'apples', result: 'apples: 3\n(three baskets)' }),
          child('run_bbbbbbbb', { title: 'pears', state: 'failed', agent: 'auditor', task: 'Task: count pears' }),
          child('run_cccccccc', { title: 'plums', state: 'completed', reported: true, result: 'plums: 7' }),
        ]),
      )
        .expect(Locator.attr('data-child'))
        .toHaveCount(3)
        .expect(Locator.attr('data-child', 'run_aaaaaaaa'))
        .toHaveText(/apples[\s\S]*running · worker · not reported[\s\S]*apples: 3/)
        .expect(Locator.attr('data-child', 'run_cccccccc'))
        .toHaveText(/completed · worker · reported[\s\S]*plums: 7/)
        .expect(Locator.attr('data-child', 'run_bbbbbbbb'))
        .toHaveAttribute('data-child-state', 'failed')
        .expect(Locator.attr('data-subagents-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Open shows the child’s thread and starts nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SubagentsNoDeps, {})
      s.resolve(LoadChildren, loaded('thread-coordinator', [child('run_aaaaaaaa'), child('run_bbbbbbbb')]))
        .fire(Locator.attr('data-child-open', 'run_bbbbbbbb'), 'click')
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'thread-run_bbbbbbbb' } }))
        .expectNone()
    }),
  )

  it.effect('scene: Stop asks first, and only the confirm interrupts that child’s run', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SubagentsNoDeps, {})
      s.resolve(LoadChildren, loaded('thread-coordinator', [child('run_aaaaaaaa')]))
        .fire(Locator.attr('data-child-stop', 'run_aaaaaaaa'), 'click')
        // Asked in the page dialog: a no interrupts nothing.
        .resolve(AskStop, SubagentsMessage.ClickedKeep())
        .expectNone()
        .fire(Locator.attr('data-child-stop', 'run_aaaaaaaa'), 'click')
        .resolve(AskStop, SubagentsMessage.ConfirmedStop({ runId: 'run_aaaaaaaa' }))
        .expectExact(StopChild.make({ runId: 'run_aaaaaaaa' }))
        .resolve(StopChild, SubagentsMessage.Stopped({ runId: 'run_aaaaaaaa', state: 'cancelled' }))
        .expect(Locator.attr('data-child', 'run_aaaaaaaa'))
        .toHaveAttribute('data-child-state', 'cancelled')
        .expect(Locator.attr('data-subagents-notice'))
        .toHaveText(/Stopping/)
    }),
  )

  it.effect('scene: two panels keep their own thread, so one listing children leaves the other empty', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(SubagentsNoDeps, {})
      const second = yield* HtmlScene.make(SubagentsNoDeps, {})
      first
        .resolve(LoadChildren, loaded('thread-one', [child('run_aaaaaaaa'), child('run_bbbbbbbb', { title: 'pears' })]))
        .expect(Locator.attr('data-child'))
        .toHaveCount(2)
      second
        .resolve(LoadChildren, loaded('thread-two', [child('run_cccccccc', { title: 'plums' })]))
        .expect(Locator.attr('data-child'))
        .toHaveCount(1)
      // The first panel still holds its own two rows: a second instance changed nothing of it.
      first.expect(Locator.attr('data-child')).toHaveCount(2).expect(Locator.attr('data-child', 'run_cccccccc')).toBeAbsent()
      second.expect(Locator.attr('data-child', 'run_aaaaaaaa')).toBeAbsent()
    }),
  )

  it.effect('scene: a panel opened without a thread says which command opens it for one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SubagentsNoDeps, {})
      s.resolve(LoadChildren, loaded('', []))
        .expect(Locator.attr('data-subagents-untargeted'))
        .toHaveText(/Open Subagents/)
        .expect(Locator.attr('data-subagents-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('story: a child settling re-reads, so the row it reported moves to reported without a refresh', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SubagentsNoDeps, {})
      s.resolve(LoadChildren, loaded('thread-coordinator', [child('run_aaaaaaaa')]))
      assert.isFalse(s.model.children[0]?.reported === true, 'the child has not reported yet')
      s.send(SubagentsMessage.ChildMoved({ runId: 'run_aaaaaaaa', state: 'completed' }))
        .expectExact(LoadChildren.make())
        .resolve(LoadChildren, loaded('thread-coordinator', [child('run_aaaaaaaa', { state: 'completed', reported: true, result: 'apples: 3' })]))
      assert.isTrue(s.model.children[0]?.reported === true, 'the settled child’s re-read marks it reported')
      assert.strictEqual(s.model.children[0]?.state, 'completed')
    }),
  )
})
