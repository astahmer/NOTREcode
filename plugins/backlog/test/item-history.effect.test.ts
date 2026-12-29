// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Scene } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { PluginComposer } from '@notrecode/web-plugin/composer'
import { Effect, Schema } from 'effect'
import { type Activity, Column, type HistoryLayout, Item, ItemDetail } from '../src/contracts.ts'
import { BacklogMessage, BacklogNoDeps, boardUrl, LayoutKeys, LoadItem, RememberHistoryPick } from '../src/ui/board.ts'
import { HistoryEvents, HistoryMessage, ItemHistory } from '../src/ui/history.ts'
import scenes from '../ui/scenes.ts'

/**
 * An item's history (`ui/history.ts`, plans/work/backlog-versions.md): the same versions in two layouts, a long text read
 * before it can go back, what a restore sends to the tracker said before the press, and a layout each panel keeps.
 */

const outputOf = (scene: string, operation: string) => {
  const reply = scenes.scenes.find(each => each.id === scene)?.fixtures.find(each => each.operation === operation)?.reply
  assert.isTrue(reply?.ok, `${operation} is answered in scene ${scene}`)
  return reply?.ok === true ? reply.output : undefined
}

const board = Schema.decodeUnknownSync(Schema.Struct({ columns: Schema.Array(Column), items: Schema.Array(Item) }))(outputOf('backlog-history', 'backlog.list'))
const twelve = Schema.decodeUnknownSync(ItemDetail)(outputOf('backlog-history', 'backlog.get'))
const one = Schema.decodeUnknownSync(ItemDetail)(outputOf('backlog-history-one', 'backlog.get'))
const text = Schema.decodeUnknownSync(Schema.Struct({ before: Schema.String, after: Schema.String }))(outputOf('backlog-history', 'backlog.version'))

const propsOf = (detail: ItemDetail, layout: HistoryLayout) => ({
  item: detail.item,
  activity: detail.activity,
  tracker: detail.tracker,
  columns: board.columns,
  titles: {},
  readAt: 1_766_000_000_000,
  busy: false,
  layout,
})

const id = (name: string) => Locator.attr('id', name)
const row = (entry: string) => id(`backlog-version-${entry}`)
const bodies = Locator.attr('data-version')
const found = { found: true }

describe('an item’s history', () => {
  it.effect('the reader shows the newest version first, a pressed one in its place, and the way back returns to the list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ItemHistory, propsOf(twelve, 'reader'))
      s.expect(id('backlog-history')).toHaveText(/12 versions/u)
      s.expect(bodies).toHaveCount(1)
      s.expect(row('v12')).toHaveAttribute('aria-current', 'true')
      s.expect(id('backlog-history-back')).toHaveAttribute('data-shown', 'false')
      s.click(row('v4')).resolve(HtmlCommand.Focus, found)
      s.expect(bodies).toHaveCount(1)
      s.expect(Locator.attr('data-version', 'v4')).toHaveText(/Priority/u)
      s.expect(id('backlog-history-back')).toHaveAttribute('data-shown', 'true')
      s.click(id('backlog-history-back')).resolve(HtmlCommand.Focus, found)
      s.expect(id('backlog-history-back')).toHaveAttribute('data-shown', 'false')
    }),
  )

  it.effect('inline opens each version under its row, several at once, and a second press closes it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ItemHistory, propsOf(twelve, 'inline'))
      s.expect(bodies).toHaveCount(0)
      s.click(row('v12')).click(row('v4')).expectNone()
      s.expect(bodies).toHaveCount(2)
      s.expect(row('v4')).toHaveAttribute('aria-expanded', 'true')
      s.click(row('v4')).expect(Locator.attr('data-version', 'v4')).toBeAbsent()
      s.expect(Locator.attr('data-version', 'v12')).toExist()
    }),
  )

  for (const layout of ['reader', 'inline'] as const)
    it.effect(`${layout}: a restored column says what Linear is sent before the press, then asks the board`, () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ItemHistory, propsOf(twelve, layout))
        s.click(row('v12'))
        if (layout === 'reader') s.resolve(HtmlCommand.Focus, found)
        s.expect(id('backlog-restore-v12-status')).toHaveText('Restore Review')
        s.expect(id('backlog-push-v12-status')).toHaveText('Also reopens TRAIL-42 on Linear at the next sync.')
        s.click(id('backlog-restore-v12-status')).emitted(HistoryEvents.RestoreAsked({ change: 'v12', field: 'status' }))
        s.expect(Locator.attr('data-version', 'v12')).toExist()
      }),
    )

  for (const layout of ['reader', 'inline'] as const)
    it.effect(`${layout}: a long description is read before it can go back, and a failed read offers Retry`, () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ItemHistory, propsOf(twelve, layout))
        s.click(row('v11'))
        if (layout === 'reader') s.resolve(HtmlCommand.Focus, found)
        s.expect(Locator.attr('data-version', 'v11')).toHaveText(/Reading…/u)
        s.expect(id('backlog-restore-v11-body')).toBeAbsent()
        s.subscription('text-v11-body:"t4m2","v11","body"', HistoryMessage.TextFailed({ key: 'v11:body', message: 'The store is locked.' }))
        s.expect(HtmlLocator.role('alert')).toHaveText('The store is locked.')
        s.expect(id('backlog-restore-v11-body')).toBeAbsent()
        s.click(HtmlLocator.role('button', { name: 'Retry' }))
        s.subscription('text-v11-body:"t4m2","v11","body"', HistoryMessage.TextRead({ key: 'v11:body', text }))
        s.expect(Locator.attr('data-change', 'removed')).toHaveText(/Remove saved maps after 30 days\./u)
        s.expect(Locator.attr('data-change', 'added')).toHaveText(/Keep saved maps until the walker removes them\./u)
        s.expect(id('backlog-restore-v11-body')).toHaveText('Restore description')
        s.expect(id('backlog-push-v11-body')).toHaveText('Only here, not in Linear.')
      }),
    )

  it.effect('a project reads as its folder, two folders of one name by their parents, and none as No project', () =>
    Effect.gen(function* () {
      const moved = (entry: string, before: string | null, after: string | null): Activity => ({
        id: entry,
        item: twelve.item.id,
        at: 5,
        actor: { id: 'kit', kind: 'human' },
        kind: 'updated',
        text: 'updated project',
        changes: [{ field: 'project', before, after }],
      })
      const detail = {
        ...twelve,
        item: { ...twelve.item, project: '/work/viewer' },
        activity: [moved('p1', null, '/work/a/site'), moved('p2', '/work/a/site', '/work/b/site'), moved('p3', '/work/b/site', '/work/viewer')],
      }
      const s = yield* HtmlScene.make(ItemHistory, propsOf(detail, 'inline'))
      s.expect(row('p3')).toHaveText(/Project · viewer/u)
      s.expect(row('p2')).toHaveText(/Project · site · b/u)
      s.click(row('p3')).expect(id('backlog-restore-p3-project')).toHaveText('Restore site · b')
      s.click(row('p1')).expect(id('backlog-restore-p1-project')).toHaveText('Clear project')
      s.click(id('backlog-restore-p3-project')).emitted(HistoryEvents.RestoreAsked({ change: 'p3', field: 'project' }))
      const reader = yield* HtmlScene.make(ItemHistory, propsOf(detail, 'reader'))
      reader.click(row('p1')).resolve(HtmlCommand.Focus, found)
      reader.expect(Locator.attr('data-version', 'p1')).toHaveText(/No project/u)
    }),
  )

  it.effect('a value the item already has offers no restore', () =>
    Effect.gen(function* () {
      const back = { ...twelve, item: { ...twelve.item, status: 'review' } }
      const s = yield* HtmlScene.make(ItemHistory, propsOf(back, 'reader'))
      s.expect(id('backlog-restore-v12-status')).toBeAbsent()
      s.expect(Locator.attr('data-same', 'v12:status')).toHaveText('Same as now.')
    }),
  )

  it.effect('while a write runs, Restore waits', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ItemHistory, { ...propsOf(twelve, 'reader'), busy: true })
      s.expect(id('backlog-restore-v12-status')).toHaveAttribute('disabled')
    }),
  )

  it.effect('an item with one version says so, with nothing to open and no layout to pick', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ItemHistory, propsOf(one, 'reader'))
      s.expect(id('backlog-history')).toHaveText(/1 version/u)
      s.expect(id('backlog-versions-empty')).toHaveText('This is the only version.')
      s.expect(id('backlog-history-layout')).toBeAbsent()
      s.expect(bodies).toHaveCount(0)
    }),
  )

  it.effect('a write that changed no field reads as one line: who, for whom and why', () =>
    Effect.gen(function* () {
      const attributed: Activity = {
        id: 'a1',
        item: 'k3f9',
        at: 5,
        actor: { id: 'agent-7', kind: 'agent' },
        kind: 'moved',
        text: 'on behalf of alice: tests green',
        changes: [],
        onBehalfOf: { id: 'alice', kind: 'human' },
        reason: 'verified task b:k3f9',
      }
      const s = yield* HtmlScene.make(ItemHistory, propsOf({ ...one, activity: [attributed] }, 'reader'))
      s.expect(Locator.text('agent-7')).toExist()
      s.expect(Locator.text('On behalf of alice: tests green')).toExist()
    }),
  )

  it.effect('a long history shows its newest forty rows, and the older ones on a press', () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 45 }, (_, index): Activity => ({
        id: `m${String(index)}`,
        item: twelve.item.id,
        at: index,
        actor: { id: 'rae', kind: 'human' },
        kind: 'updated',
        text: 'updated',
        changes: [{ field: 'estimate', before: String(index), after: String(index + 1) }],
      }))
      const s = yield* HtmlScene.make(ItemHistory, propsOf({ ...twelve, activity: many }, 'inline'))
      s.expect(row('m44')).toExist()
      s.expect(row('m0')).toBeAbsent()
      s.expect(id('backlog-history-older')).toHaveText('Show 5 older')
      s.click(id('backlog-history-older')).expect(row('m0')).toExist()
    }),
  )

  it.effect('the icon asks for the other layout, by its name', () =>
    Effect.gen(function* () {
      const reader = yield* HtmlScene.make(ItemHistory, propsOf(twelve, 'reader'))
      reader.expect(id('backlog-history-layout')).toHaveAttribute('aria-label', 'Open versions in place')
      reader.click(id('backlog-history-layout')).emitted(HistoryEvents.LayoutPicked({ layout: 'inline' }))
      const inline = yield* HtmlScene.make(ItemHistory, propsOf(twelve, 'inline'))
      inline.expect(id('backlog-history-layout')).toHaveAttribute('aria-label', 'Show versions beside the list')
      inline.click(id('backlog-history-layout')).emitted(HistoryEvents.LayoutPicked({ layout: 'reader' }))
    }),
  )
})

/** A board with the item's page open, as the setting and the panel's own URL say. */
const page = (options: { readonly setting?: HistoryLayout; readonly url?: HistoryLayout }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(BacklogNoDeps, {})

    return s
      .expectMount(LayoutKeys({}))
      .resolve(boardUrl.reading, { ...boardUrl.defaults, history: options.url ?? '' })
      .subscription(
        'board:0',
        BacklogMessage.Loaded({
          columns: [...board.columns],
          items: [...board.items],
          ...(options.setting === undefined ? {} : { historyLayout: options.setting }),
        }),
      )
      .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
      .click(id(`backlog-card-${twelve.item.id}`))
      .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: twelve }))
      .expectMount(PluginComposer.Completion({}))
  })

const history = `history-${twelve.item.id}`

/** The layout the board hands to the history on its page: a scene does not draw a child component's inside. */
const layoutOf = (s: { readonly view: Parameters<typeof Scene.children>[0] }) =>
  Schema.decodeUnknownSync(Schema.Struct({ layout: Schema.String }))(Scene.children(s.view).find(child => child.key === history)?.props).layout

describe('the history’s layout on the board', () => {
  it.effect('is the reader until the setting says inline, and a panel’s own pick wins over the setting', () =>
    Effect.gen(function* () {
      const untouched = yield* page({})
      assert.strictEqual(layoutOf(untouched), 'reader')
      const set = yield* page({ setting: 'inline' })
      assert.strictEqual(layoutOf(set), 'inline')
      const picked = yield* page({ setting: 'inline', url: 'reader' })
      assert.strictEqual(layoutOf(picked), 'reader')
    }),
  )

  it.effect('a pick is kept in the panel’s URL and for the next panel, and picking the setting’s own layout clears it', () =>
    Effect.gen(function* () {
      const s = yield* page({})
      s.childEmit(ItemHistory, history, HistoryEvents.LayoutPicked({ layout: 'inline' }))
        .expectHas(RememberHistoryPick.make({ pick: 'inline' }))
        .resolve(RememberHistoryPick, Component.noop)
        .resolve(boardUrl.writing, undefined)
      assert.strictEqual(layoutOf(s), 'inline')
      s.childEmit(ItemHistory, history, HistoryEvents.LayoutPicked({ layout: 'reader' }))
        .expectHas(RememberHistoryPick.make({ pick: '' }))
        .resolve(RememberHistoryPick, Component.noop)
        .resolve(boardUrl.writing, undefined)
      assert.strictEqual(layoutOf(s), 'reader')
    }),
  )

  it.effect('two panels keep their own layout: inline in one leaves the other on the reader, in the page and in the URL', () =>
    Effect.gen(function* () {
      const left = yield* page({})
      const right = yield* page({})
      left
        .childEmit(ItemHistory, history, HistoryEvents.LayoutPicked({ layout: 'inline' }))
        .resolve(RememberHistoryPick, Component.noop)
        .resolve(boardUrl.writing, undefined)
      assert.strictEqual(layoutOf(left), 'inline')
      assert.strictEqual(layoutOf(right), 'reader')
      const search = `?${boardUrl.nameOf({ instance: 'left', name: 'history' })}=inline`
      assert.strictEqual(boardUrl.decode({ instance: 'left', search }).history, 'inline')
      assert.strictEqual(boardUrl.decode({ instance: 'right', search }).history, '')
    }),
  )
})
