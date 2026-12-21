import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Schema, type Scope } from 'effect'
import type { Readiness } from '../src/contracts.ts'
import Island, { LoadReady, ReadyEvents, ReadyMessage, ReadyNoDeps } from '../src/ui/ready.ts'
import { scratch, session } from './harness.ts'

/**
 * The Ready work panel (`ui-metadata.ts`, features.json `ready-panel`): what an agent can start now, and why every other
 * item waits. It replaces `ui/ready.html` + `ui/ready.js`, a sandboxed frame that talked `postMessage` `notre.invoke` over
 * `backlog.ready`; the behaviours below are that frame's, one assertion each, plus the one the port adds:
 *
 * 1. One read of `backlog.ready` with no arguments when the panel starts, and no poll: nothing asks again by itself.
 * 2. A row names its item as `b:<id>`, its column and its priority on the header line, its title under it, and the why.
 * 3. Ready reads `ready`; `BlockedBy` reads `blocked by b:<item> (<status>)`; `OpenChildren` reads `<n> open child` /
 *    `<n> open children`; `Claimed` reads `claimed by <holder.id>`; `InProgress` reads `in progress (<status>)`; `Closed`
 *    reads its status. Several reasons join with ` · `, in the order the operation answered them.
 * 4. A read that answered nothing ready says `Nothing ready.`, and no item is drawn as a row of its own.
 * 5. A read that failed says why and never claims there is nothing ready: it is the panel's retry.
 * 6. A row opens its item: the reasons one per line, and the items it waits on and its children by id.
 * 7. Two panels are two views: opening a row in one leaves the other as it was.
 *
 * The declaration test runs a real kernel, because a panel kind nobody lists draws nothing.
 */

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), 20_000) // boots the local runtime

/** One item as `backlog.ready` answers it: every field, so a row draws from the contract and not from a shortcut. */
const item = (over: Partial<Readiness> = {}): Readiness => ({
  id: 'aaaa',
  title: 'Ship the release notes',
  status: 'todo',
  priority: 'high',
  ready: false,
  reasons: [],
  dependsOn: [],
  children: [],
  ...over,
})

/** The three rows this panel exists to tell apart: one waits on another item, one is taken, one can start now. */
const blocked = item({ id: 'aaaa', reasons: [{ _tag: 'BlockedBy', item: 'bbbb', status: 'doing' }], dependsOn: ['bbbb'] })
const claimed = item({
  id: 'cccc',
  title: 'Rewrite the scheduler',
  priority: 'medium',
  reasons: [{ _tag: 'Claimed', holder: { id: 'agent:bob', kind: 'agent' }, until: 1_767_226_200_000 }],
})
const ready = item({ id: 'dddd', title: 'Pin the timezone', priority: 'low', ready: true })

const row = (id: string) => Locator.attr('data-ready-row', id)

/** The panel with the one read its `init` asks for already answered: every scene starts settled. */
const opened = (entries: ReadonlyArray<Readiness>) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ReadyNoDeps, {})

    return s.resolve(LoadReady, ReadyMessage.Loaded({ entries: [...entries] }))
  })

describe('Ready work panel', () => {
  live('the backlog plugin contributes its panel kinds, each drawn by its own Effect UI island', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const PanelKind = Schema.Struct({
            _tag: Schema.Literal('PanelKind'),
            plugin: Schema.String,
            id: Schema.String,
            title: Schema.String,
            multiple: Schema.optionalKey(Schema.Boolean),
            source: Schema.Struct({ _tag: Schema.String, module: Schema.optionalKey(Schema.String), path: Schema.optionalKey(Schema.String) }),
          })
          const panels = (yield* kernel.invoke(uiContributions, {})).flatMap(raw => {
            const decoded = Schema.decodeUnknownOption(PanelKind)(raw)
            return decoded._tag === 'Some' && decoded.value.plugin === 'backlog' ? [decoded.value] : []
          })
          assert.deepStrictEqual(
            panels.map(panel => [panel.id, panel.title, panel.multiple ?? true, panel.source._tag, panel.source.module ?? panel.source.path]),
            // One Ready work panel and one board: a second of either would answer the same question with the same read.
            [
              ['backlog.ready', 'Ready work', false, 'Island', '@notrecode/backlog/ui/ready'],
              ['backlog.board', 'Board', false, 'Island', '@notrecode/backlog/ui/board'],
            ],
          )
          // The contributed module is this package's own `./ui/ready` export: a mountable component and the island's events.
          assert.isDefined(Island.component)
          assert.strictEqual(Island.events, ReadyEvents)
        }),
      )
    }),
  )
})

describe('Ready work on Effect UI', () => {
  it.effect('scene: a blocked, a claimed and a ready item draw three rows, each with its own reason', () =>
    Effect.gen(function* () {
      const s = yield* opened([ready, claimed, blocked])
      s.expect(Locator.attr('data-ready-row')).toHaveCount(3)
      // The ready one: its id, its column, its priority and the one word that says it can start now.
      s.expect(row('dddd')).toHaveText(/b:dddd · todo · low/)
      s.expect(row('dddd')).toHaveText(/Pin the timezone/)
      s.expect(row('dddd')).toHaveText(/ready/)
      // The claimed one: who holds it, as the operation named the holder.
      s.expect(row('cccc')).toHaveText(/claimed by agent:bob/)
      // The blocked one: the item it waits on and what that item is doing.
      s.expect(row('aaaa')).toHaveText(/blocked by b:bbbb \(doing\)/)
    }),
  )

  it.effect("scene: every reason reads in the frame's own words, one joined line per item", () =>
    Effect.gen(function* () {
      const closed = item({ id: 'eeee', status: 'done', reasons: [{ _tag: 'Closed', status: 'done' }] })
      const doing = item({ id: 'ffff', status: 'doing', reasons: [{ _tag: 'InProgress', status: 'doing' }] })
      const children = item({ id: 'gggg', reasons: [{ _tag: 'OpenChildren', items: ['1111', '2222'] }] })
      const oneChild = item({ id: 'hhhh', reasons: [{ _tag: 'OpenChildren', items: ['1111'] }] })
      const both = item({
        id: 'iiii',
        reasons: [
          { _tag: 'Claimed', holder: { id: 'agent:bob', kind: 'agent' }, until: 1_767_226_200_000 },
          { _tag: 'BlockedBy', item: 'bbbb', status: 'doing' },
        ],
      })
      const s = yield* opened([closed, doing, children, oneChild, both])
      s.expect(row('eeee')).toHaveText(/ · done · /)
      s.expect(row('ffff')).toHaveText(/in progress \(doing\)/)
      s.expect(row('gggg')).toHaveText(/2 open children/)
      s.expect(row('hhhh')).toHaveText(/1 open child/)
      // Two reasons join in the order the operation answered them.
      s.expect(row('iiii')).toHaveText(/claimed by agent:bob · blocked by b:bbbb \(doing\)/)
    }),
  )

  it.effect('scene: a row opens its item, listing each reason and the items it waits on, and closing runs nothing', () =>
    Effect.gen(function* () {
      const s = yield* opened([ready, blocked])
      s.expect(Locator.attr('data-ready-open', 'aaaa')).toBeAbsent()
      s.click(row('aaaa'))
        .expect(Locator.attr('data-ready-open', 'aaaa'))
        .toExist()
        .expect(Locator.attr('data-ready-reason', 'BlockedBy'))
        .toHaveText('blocked by b:bbbb (doing)')
        .expect(Locator.attr('data-ready-depends', 'bbbb'))
        .toHaveText('b:bbbb')
        .expectNone()
      // Pressing the open row again closes it, and the panel asked the kernel for nothing either time.
      s.click(row('aaaa')).expect(Locator.attr('data-ready-open', 'aaaa')).toBeAbsent().expectNone()
    }),
  )

  it.effect('scene: nothing ready says so once, and claims nothing about the items themselves', () =>
    Effect.gen(function* () {
      const s = yield* opened([])
      s.expect(Locator.attr('data-ready-empty', '')).toHaveText('Nothing ready.')
      s.expect(Locator.attr('data-ready-row')).toHaveCount(0)
    }),
  )

  it.effect('scene: a read that failed says why, draws no empty state and offers the retry', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ReadyNoDeps, {})
      const failed = s.resolve(LoadReady, ReadyMessage.Failed({ message: 'backlog.ready failed: the store is locked' }))
      failed.expect(Locator.attr('data-ready-error')).toHaveAttribute('role', 'alert')
      failed.expect(Locator.attr('data-ready-error')).toHaveText(/the store is locked/)
      // A failed read knows nothing about the list: no empty state may claim there is nothing to start.
      failed.expect(Locator.attr('data-ready-empty', '')).toBeAbsent()
      failed.expect(Locator.attr('data-ready-row')).toHaveCount(0)
      const after = failed.click(Locator.attr('data-ready-retry', '')).expectExact(LoadReady.make({}))
      after
        .resolve(LoadReady, ReadyMessage.Loaded({ entries: [ready] }))
        .expect(row('dddd'))
        .toExist()
        .expect(Locator.attr('data-ready-error'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: two panels are two views, and a row opened in one leaves the other closed', () =>
    Effect.gen(function* () {
      const left = yield* opened([ready, blocked])
      const right = yield* opened([ready, blocked])
      left.click(row('aaaa')).expect(Locator.attr('data-ready-open', 'aaaa')).toExist()
      right.expect(Locator.attr('data-ready-open', 'aaaa')).toBeAbsent()
      right.click(row('dddd')).expect(Locator.attr('data-ready-open', 'dddd')).toExist()
      left.expect(Locator.attr('data-ready-open', 'dddd')).toBeAbsent()
      left.expect(row('dddd')).toHaveText(/ready/)
    }),
  )
})
