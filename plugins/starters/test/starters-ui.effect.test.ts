// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { startersList, type StarterTask } from '../src/contracts.ts'
import { startersSlot } from '../src/ui-metadata.ts'
import startersIsland, { LoadStarters, Starters, StartersMessage, StartersNoDeps } from '../src/ui/starters.ts'

/**
 * The empty thread's starter tasks (VISION §2.13 and §2.14), carried from the web shell's system test into the plugin: the
 * rows wait while the first-run card is on screen (the item's `when`), a project's three tasks draw above the composer,
 * and picking one fills the composer through `page.composer.type` without sending.
 */

const tasks: ReadonlyArray<StarterTask> = [
  { id: 'run-tests', title: 'Run the test suite', prompt: 'Run pnpm test and fix the first failure.', source: 'scripts' },
  { id: 'todo-src/queue.ts:2', title: 'Fix the TODO in src/queue.ts:2', prompt: 'src/queue.ts:2: queue drains twice on restart.', source: 'todos' },
  { id: 'explain-project', title: 'Explain this project', prompt: 'Explain how Widget is built.', source: 'readme' },
]

const rows = Locator.attr('data-starter')
const list = Locator.attr('data-part', 'starters')

/** The island on its own element with the shell's `params`, once it has its answer; each read's input lands in `asked`. */
const drawn = Effect.fn('starter tasks drawn')(function* (options: { readonly asked: Array<unknown>; readonly params: Readonly<Record<string, string>> }) {
  const element = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement('div'))),
    created => Effect.sync(() => created.remove()),
  )
  const client = KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) =>
      Effect.suspend(() => {
        if (operation.id !== startersList.id) return Effect.die(`no ${operation.id} in this test`)
        options.asked.push(input)
        return Schema.decodeUnknownEffect(operation.output)({ project: '/dev/widget', tasks, unreadable: 0 }).pipe(Effect.orDie)
      }),
    invokeById: operation => Effect.die(`no ${operation} in this test`),
    stream: operation => Stream.die(`no ${operation.id} in this test`),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })
  yield* BrowserHost.mountEffect(Starters.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of(options.params))])), {}, element, {
    head: false,
  }).pipe(Effect.provideService(KernelClient, client))
  yield* Effect.callback<void>(resume => {
    const holds = () => element.querySelectorAll('[data-starter]').length === tasks.length
    if (holds()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (holds()) resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true })
    return Effect.sync(() => observer.disconnect())
  })
})

describe('the starter tasks', () => {
  it('fill the composer region of a new thread only once its first-run card is gone, from the plugin’s island', () => {
    const slot = startersSlot('phone')
    assert.strictEqual(slot.slot, 'thread.composer')
    const everywhere = [
      { param: 'threadId', equals: '' },
      { param: 'firstRun', equals: 'done' },
      { param: 'host', equals: '' },
    ]
    assert.deepStrictEqual(slot.when, [...everywhere, { param: 'phone', equals: 'true' }], 'a wide page loads none of it')
    assert.deepStrictEqual(startersSlot('everywhere').when, everywhere)
    assert.deepStrictEqual(slot.after, ['core:notices'])
    assert.deepStrictEqual(slot.before, ['core:composer'])
    assert.deepStrictEqual(slot.source, { _tag: 'Island', module: '@notrecode/starters/ui/starters' })
    assert.strictEqual(startersIsland.component, Starters)
  })

  it.effect('draw the project’s three tasks, and a pick writes its prompt into the composer unsent', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartersNoDeps, {})
      s.expectHas(LoadStarters.make())
      s.expect(list).toHaveAttribute('hidden', '')
      s.resolve(LoadStarters, StartersMessage.Loaded({ tasks }))
      s.expect(list).toHaveAttribute('aria-label', 'Starter tasks')
      s.expect(Locator.attr('data-starter', 'run-tests')).toHaveText('Run the test suite')
      s.expect(Locator.attr('data-starter', 'explain-project')).toExist()
      s.click(Locator.attr('data-starter', 'todo-src/queue.ts:2')).emitted(
        IslandEvents.RunCommand({ command: 'composer.type', input: { text: 'src/queue.ts:2: queue drains twice on restart.' } }),
      )
    }),
  )

  it.effect('are about the folder picked for the thread, and the server’s own when none is', () =>
    Effect.gen(function* () {
      const asked: Array<unknown> = []
      yield* drawn({ asked, params: { threadId: '', project: '/dev/widget' } })
      yield* drawn({ asked, params: { threadId: '', project: '' } })
      assert.deepStrictEqual(asked, [{ project: '/dev/widget' }, {}])
    }).pipe(Effect.scoped),
  )

  it.effect('a refused or empty read draws nothing: a missing suggestion is not a failure', () =>
    Effect.gen(function* () {
      const failed = yield* HtmlScene.make(StartersNoDeps, {})
      failed.resolve(LoadStarters, StartersMessage.Failed())
      failed.expect(list).toHaveAttribute('data-starters', 'none').expect(rows).toBeAbsent()
      const empty = yield* HtmlScene.make(StartersNoDeps, {})
      empty.resolve(LoadStarters, StartersMessage.Loaded({ tasks: [] }))
      empty.expect(list).toHaveAttribute('hidden', '').expect(rows).toBeAbsent()
    }),
  )

  // Writing-plugins rule 7: two new-thread tabs draw two instances, each with its own read.
  it.effect('two instances keep their own rows: one tab’s tasks leave the other’s failed read alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(StartersNoDeps, {})
      const second = yield* HtmlScene.make(StartersNoDeps, {})
      first.resolve(LoadStarters, StartersMessage.Loaded({ tasks }))
      second.resolve(LoadStarters, StartersMessage.Failed())
      first.expect(Locator.attr('data-starter', 'run-tests')).toExist()
      second.expect(rows).toBeAbsent().expect(list).toHaveAttribute('data-starters', 'none')
      first
        .click(Locator.attr('data-starter', 'explain-project'))
        .emitted(IslandEvents.RunCommand({ command: 'composer.type', input: { text: 'Explain how Widget is built.' } }))
      second.expect(rows).toBeAbsent()
    }),
  )
})
