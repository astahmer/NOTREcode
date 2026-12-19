import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { PluginComposer } from '@notrecode/web-plugin/composer'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect, Schema } from 'effect'
import { Column, Item, type ItemDetail } from '../src/contracts.ts'
import {
  AnswerTriage,
  AskAccept,
  BacklogMessage,
  BacklogNoDeps,
  boardUrl,
  CaptureItems,
  CommentItem,
  LoadBoard,
  LoadItem,
  MoveItem,
  ReconcileBoard,
  SelectTitle,
  StartItem,
  SuggestTitle,
  SuggestTriage,
  WriteItems,
} from '../src/ui/board.ts'
import { StartRoute, StartRouteEvents } from '../src/ui/start-route.ts'
import scenes from '../ui/scenes.ts'

/**
 * The board panel (`ui/board.ts`) on Effect UI: an item is added with the trimmed title, a move to done asks first when
 * the item's review waits, Escape closes the item sheet and leaves the panel to its tab, and two boards keep their own
 * sheet.
 *
 * The board a case starts from is the plugin's own scene (`plugins/backlog/ui/scenes.ts`): the same fixtures the browser
 * showcase and the screenshots render, decoded through `backlog.list`'s own output Schema by the scene's fake kernel. A
 * case that then edits or moves a card keeps the item it made, because what it proves is the edit, not the fixture.
 */

const column = (id: string, name: string, category: Column['category']): Column => ({ id, name, category })

const todo = column('todo', 'Todo', 'todo')
const doing = column('doing', 'Doing', 'doing')
const done = column('done', 'Done', 'done')

const person = { id: 'web-dev', kind: 'human' }

const item = (fields: { id: string; title: string; status: string } & Partial<Item>): Item => ({
  body: '',
  priority: 'none',
  tags: [],
  assignee: null,
  parent: null,
  attention: 'none',
  attentionNote: null,
  links: [],
  claim: null,
  external: null,
  budgetMicros: null,
  estimate: null,
  dueOn: null,
  rank: 0,
  revision: 0,
  createdBy: person,
  createdAt: 1,
  updatedAt: 1,
  ...fields,
})

const detail = (shown: Item): ItemDetail => ({
  item: shown,
  comments: [{ id: 'c1', item: shown.id, author: person, body: 'Repro on Safari only', at: 1, externalId: null }],
  activity: [],
  receipts: [],
  spent: { calls: 0, tokens: 0, costMicros: 0 },
  children: [],
})

const loaded = (fields: { readonly columns?: ReadonlyArray<Column>; readonly items?: ReadonlyArray<Item> }) =>
  BacklogMessage.Loaded({ columns: [...(fields.columns ?? [todo])], items: [...(fields.items ?? [])] })

/** The success fixture of one operation in one scene, or a failed test: a case never runs on a scene that lacks it. */
const outputOf = (scene: string, operation: string) => {
  const found = scenes.scenes.find(each => each.id === scene)
  assert.isDefined(found, `scene ${scene} is declared`)
  const fixture = found.fixtures.find(each => each.operation === operation)
  assert.isDefined(fixture, `${operation} is answered in scene ${scene}`)
  assert.isTrue(fixture.reply.ok, `${operation} succeeds in scene ${scene}`)
  return fixture.reply.ok ? fixture.reply.output : undefined
}

/** The board a scene draws, decoded through `backlog.list`'s own output Schema, as the island's Loaded takes it. */
const boardOf = (scene: string) =>
  Schema.decodeUnknownSync(Schema.Struct({ columns: Schema.Array(Column), items: Schema.Array(Item) }))(outputOf(scene, 'backlog.list'))

/** The board read of one scene, as the message the island's `LoadBoard` answers with. */
const loadedOf = (scene: string) => {
  const found = boardOf(scene)
  return loaded({ columns: found.columns, items: found.items })
}

const board = Locator.attr('id', 'backlog')
const itemMenuOpened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'backlog-item-more' })

/** One card, by the item it draws. */
const cardAt = (id: string) => Locator.attr('id', `backlog-card-${id}`)

/** The refs the pending Commands name, so a case proves which card an arrow key aimed the caret at. */
const refsAsked = (scene: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
  // SAFETY: a scene erases a pending Command's args to `unknown`, and the only one these cases issue is a ref.
  scene.pending.map(entry => (entry.command.args as { readonly ref: { readonly key: string } }).ref.key)

describe('the backlog board on Effect UI', () => {
  it.effect('scene: a failed first read shows why and a Retry that reloads the board', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, BacklogMessage.Failed({ message: 'BacklogStoreError: database is locked' }))
        .expect(Locator.attr('id', 'backlog-error'))
        .toHaveAttribute('role', 'alert')
        .expect(Locator.attr('id', 'backlog-retry'))
        .toExist()
        .click(Locator.attr('id', 'backlog-retry'))
        .expectExact(LoadBoard.make())
        .resolve(LoadBoard, loadedOf('backlog-empty'))
        .expect(Locator.attr('id', 'backlog-column-todo'))
        .toExist()
    }),
  )

  it.effect('opened on an item (the palette’s Backlog row): its sheet opens once, and a later read leaves a closed sheet closed', () =>
    Effect.gen(function* () {
      const found = boardOf('backlog-populated')
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, BacklogMessage.Loaded({ columns: [...found.columns], items: [...found.items], item: 'k3f9' }))
      s.expect(cardAt('k3f9')).toHaveAttribute('data-selected', 'true')
      const shown = found.items.find(each => each.id === 'k3f9')
      assert.isDefined(shown)
      s.resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .keydown(board, 'Escape')
      s.expect(cardAt('k3f9')).toHaveAttribute('data-selected', 'false')
      // The watch reads the board again: the param already showed its card, so the closed sheet stays closed.
      s.subscription('boardChanges', BacklogMessage.Refresh()).resolve(
        LoadBoard,
        BacklogMessage.Loaded({ columns: [...found.columns], items: [...found.items], item: 'k3f9' }),
      )
      s.expect(cardAt('k3f9')).toHaveAttribute('data-selected', 'false')
    }),
  )

  it.effect('scene: the empty board keeps its columns, each with a quiet "No items" line that adds an item there', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loadedOf('backlog-empty'))
        // Every column still draws, so the board a person meets is the five stages, not a blank page.
        .expect(Locator.attr('id', 'backlog-column-done'))
        .toHaveAttribute('aria-label', 'Done, 0 items')
        .expect(Locator.attr('id', 'backlog-empty-done'))
        .toHaveText('No items')
        .click(Locator.attr('id', 'backlog-empty-done'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-capture-layer'))
        .toExist()
    }),
  )

  it.effect('scene: the populated board draws each item in its own column, a blocked one asking for a person', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loadedOf('backlog-populated'))
        .expect(Locator.attr('id', 'backlog-column-doing'))
        .toHaveAttribute('aria-label', 'In progress, 2 items')
        .expect(Locator.attr('id', 'backlog-card-k3f9'))
        .toHaveAttribute('aria-label', 'b:k3f9 Open a scene by its URL in the viewer, doing. j and k move between items, x picks, s sets the status.')
        .expect(Locator.attr('id', 'backlog-card-m7p2'))
        .toHaveAttribute(
          'aria-label',
          'b:m7p2 Price the fixture before the capture runs, todo, needs blocked. j and k move between items, x picks, s sets the status.',
        )
        // A mirrored item carries the tracker's key, and the sheet opens on the item the board holds.
        .expect(Locator.text('NOTRE-142'))
        .toExist()
    }),
  )

  it.effect('scene: c opens the composer over the board; Enter captures the trimmed draft into Todo, a blank one sends nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loadedOf('backlog-empty'))
        .keydown(board, 'c')
        .resolve(HtmlCommand.Focus, { found: true })
        .expectMount(PluginComposer.Completion({}))
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: '  Ship it  ' })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        // The composer closes as it sends, and the focus goes back to New.
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'Ship it', status: 'todo' }))
        // The composer closes at once: the draft is on its way, and the board answers with the new card.
        .expect(Locator.attr('id', 'backlog-capture-layer'))
        .toBeAbsent()
        .resolve(CaptureItems, loaded({ items: [item({ id: 'k3f9', title: 'Ship it', status: 'todo' })] }))
        .expect(Locator.text('Ship it'))
        .toExist()
      const blank = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      blank
        .resolve(LoadBoard, loadedOf('backlog-empty'))
        .click(Locator.attr('id', 'backlog-new'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expectMount(PluginComposer.Completion({}))
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: '   ' })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        .expectNone()
        // Escape closes the composer, and nothing was sent.
        .keydown(Locator.attr('id', 'backlog-dump'), 'Escape')
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('id', 'backlog-capture-layer'))
        .toBeAbsent()
    }),
  )

  // Linear's create dialog names where the issue lands and closes from its own ×, not only from Escape.
  it.effect('the create dialog says where the item lands and closes from its ×', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loadedOf('backlog-empty'))
        .click(Locator.attr('id', 'backlog-new'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-capture-title'))
        .toHaveText('Backlog›New item')
        .click(Locator.attr('id', 'backlog-capture-close'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('id', 'backlog-capture-layer'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Shift+→ moves the focused card one column, and a move to done while its review waits asks first', () =>
    Effect.gen(function* () {
      const held = item({ id: 'x2ct', title: 'Fix login', status: 'todo', attention: 'review' })
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing, done], items: [held] }))
        .keydown(Locator.attr('id', 'backlog-card-x2ct'), 'ArrowRight', { shift: true })
        .expectExact(MoveItem.make({ id: 'x2ct', status: 'doing', acceptReview: false }))
        .resolve(MoveItem, loaded({ columns: [todo, doing, done], items: [{ ...held, status: 'doing' }] }))
        .keydown(Locator.attr('id', 'backlog-card-x2ct'), 'ArrowRight', { shift: true })
        // The review is still pending: a person is asked in the page dialog before it is accepted; the card has not moved.
        .expectExact(AskAccept.make({ id: 'x2ct', title: 'Fix login' }))
        .resolve(AskAccept, BacklogMessage.AcceptConfirmed())
        .expectExact(MoveItem.make({ id: 'x2ct', status: 'done', acceptReview: true }))
        .resolve(MoveItem, loaded({ columns: [todo, doing, done], items: [{ ...held, status: 'done' }] }))
        .expect(Locator.attr('id', 'backlog-card-x2ct'))
        .toExist()
    }),
  )

  it.effect('a card dragged to done while its review waits asks first, on a manually ordered board too', () =>
    Effect.gen(function* () {
      const held = item({ id: 'x2ct', title: 'Fix login', status: 'doing', attention: 'review' })
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing, done], items: [held] }))
      s.fire(Locator.attr('id', 'backlog-card-x2ct'), 'dragstart')
        .drop(Locator.attr('id', 'backlog-column-done'), { data: { 'application/x-notrecode-backlog': 'x2ct' } })
        .expectExact(AskAccept.make({ id: 'x2ct', title: 'Fix login' }))
        .resolve(AskAccept, BacklogMessage.AcceptConfirmed())
        .expectExact(MoveItem.make({ id: 'x2ct', status: 'done', acceptReview: true }))
        .resolve(MoveItem, loaded({ columns: [todo, doing, done], items: [{ ...held, status: 'done' }] }))
    }),
  )

  it.effect('scene: ↓ moves the caret to the next visible card of its column, ↑ back, and neither moves an item', () =>
    Effect.gen(function* () {
      const first = item({ id: 'a1', title: 'First', status: 'todo', attention: 'blocked' })
      const third = item({ id: 'c3', title: 'Third', status: 'todo', attention: 'blocked' })
      // A card with nothing to answer sits between them, and another column's card is no neighbour either.
      const hidden = item({ id: 'h4', title: 'Hidden', status: 'todo' })
      const elsewhere = item({ id: 'e5', title: 'Elsewhere', status: 'doing' })
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing], items: [first, hidden, third, elsewhere] }))
      // Every card drawn: ↓ asks for the next card's own ref, and sends no move.
      s.keydown(cardAt('a1'), 'ArrowDown').check(scene => assert.deepStrictEqual(refsAsked(scene), ['BacklogCard-h4']))
      s.resolve(HtmlCommand.Focus, { found: true }).expectNone()
      s.keydown(cardAt('h4'), 'ArrowDown').check(scene => assert.deepStrictEqual(refsAsked(scene), ['BacklogCard-c3']))
      s.resolve(HtmlCommand.Focus, { found: true }).expectNone()
      // The ends of the row are boundaries: no wrap to the other end, and no item moves.
      s.keydown(cardAt('a1'), 'ArrowUp').expectNone()
      s.keydown(cardAt('c3'), 'ArrowDown').expectNone()
      // A filtered-out card is skipped: with only the cards a person has to answer shown, c3 follows a1.
      s.click(Locator.attr('id', 'backlog-display-toggle'))
        .click(Locator.attr('id', 'backlog-attention'))
        .resolve(boardUrl.writing, undefined)
        .keydown(cardAt('a1'), 'ArrowDown')
        .check(scene => assert.deepStrictEqual(refsAsked(scene), ['BacklogCard-c3']))
        .resolve(HtmlCommand.Focus, { found: true })
        .expectNone()
    }),
  )

  it.effect('scene: the sheet draws the item and its comment, and Escape closes the sheet before the board', () =>
    Effect.gen(function* () {
      const shown = item({ id: 'x2ct', title: 'Fix login', status: 'todo' })
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ items: [shown] }))
        .click(Locator.attr('id', 'backlog-card-x2ct'))
        .expectExact(LoadItem.make({ id: 'x2ct' }))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-sheet'))
        .toExist()
        .expect(Locator.attr('id', 'backlog-spent'))
        .toHaveText('0 calls · 0 tokens · $0.0000 · 0 attempts')
        .expect(Locator.text('Repro on Safari only'))
        .toExist()
      // Escape closes the open sheet and nothing else: the board is a panel, closed with its tab, never by a stray key.
      const closed = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      closed
        .resolve(LoadBoard, loaded({ items: [shown] }))
        .click(Locator.attr('id', 'backlog-card-x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .keydown(board, 'Escape')
        .expectNone()
        .expect(Locator.attr('id', 'backlog-sheet'))
        .toBeAbsent()
        .keydown(board, 'Escape')
        .expectIgnored()
        .expect(board)
        .toExist()
    }),
  )

  // Owner 2026-12-15: "double-click on the title to rename it inline (like DSH / Linear)".
  it.effect('the item title renames in place: F2 (or a double-click) opens it as a field, Enter saves, Escape cancels, empty stays open', () =>
    Effect.gen(function* () {
      const shown = item({ id: 'x2ct', title: 'Fix login', status: 'todo' })
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ items: [shown] }))
        .click(cardAt('x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-sheet-title'))
        .toHaveText('Fix login')
        .keydown(Locator.attr('id', 'backlog-sheet-title'), 'F2')
        .expectMount(SelectTitle({}))
        .expect(Locator.attr('id', 'backlog-sheet-title-field'))
        .toHaveValue('Fix login')
        .type(Locator.attr('id', 'backlog-sheet-title-field'), '   ')
        .keydown(Locator.attr('id', 'backlog-sheet-title-field'), 'Enter')
        .expect(Locator.attr('id', 'backlog-sheet-title-empty'))
        .toHaveText('An item needs a title.')
        .type(Locator.attr('id', 'backlog-sheet-title-field'), 'Fix the\nOAuth login ')
        .keydown(Locator.attr('id', 'backlog-sheet-title-field'), 'Enter')
        .expectExact(WriteItems.make({ writes: [{ id: 'x2ct', change: { _tag: 'Title', title: 'Fix the OAuth login' } }], reorder: null }))
        .expect(Locator.attr('id', 'backlog-sheet-title-field'))
        .toBeAbsent()
        .resolve(WriteItems, loaded({ items: [{ ...shown, title: 'Fix the OAuth login' }] }))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail({ ...shown, title: 'Fix the OAuth login' }) }))
        .expect(Locator.attr('id', 'backlog-sheet-title'))
        .toHaveText('Fix the OAuth login')
      // Escape gives the title back unchanged and keeps the sheet open: it closes the field, not the item.
      const cancelled = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      cancelled
        .resolve(LoadBoard, loaded({ items: [shown] }))
        .click(cardAt('x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .keydown(Locator.attr('id', 'backlog-sheet-title'), 'F2')
        .expectMount(SelectTitle({}))
        .type(Locator.attr('id', 'backlog-sheet-title-field'), 'Something else')
        .keydown(Locator.attr('id', 'backlog-sheet-title-field'), 'Escape')
        .expectNone()
        .expect(Locator.attr('id', 'backlog-sheet'))
        .toExist()
        .expect(Locator.attr('id', 'backlog-sheet-title'))
        .toHaveText('Fix login')
    }),
  )

  it.effect("the header's More menu reconciles with the trackers", () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      scene
        .resolve(LoadBoard, loaded({ items: [] }))
        .childEmit(Menu, 'overflow', MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'backlog-more' }))
        .expect(Locator.attr('id', 'backlog-reconcile'))
        .toHaveText('Reconcile with trackers')
        .childEmit(Menu, 'overflow', MenuEvents.Picked({ value: 'reconcile' }))
        .expectExact(ReconcileBoard.make())
        .resolve(ReconcileBoard, loaded({ items: [] }))
    }),
  )

  it.effect("the item menu's Generate title fills the rename field with the routes' suggestion; with no route it is disabled and names the setting", () =>
    Effect.gen(function* () {
      const shown = item({ id: 'x2ct', title: 'the board header still says Kanban after the rename', status: 'todo' })
      const off = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      off
        .resolve(LoadBoard, BacklogMessage.Loaded({ columns: [todo], items: [shown], titling: false }))
        .click(cardAt('x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .childEmit(Menu, 'item-menu', itemMenuOpened)
        .expect(Locator.attr('id', 'backlog-item-generate-title'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(Locator.attr('id', 'backlog-item-generate-title'))
        .toHaveAttribute('data-tip', 'Pick a model under Settings › Plugins › Backlog › Title routes')
      const on = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      on.resolve(LoadBoard, BacklogMessage.Loaded({ columns: [todo], items: [shown], titling: true }))
        .click(cardAt('x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .childEmit(Menu, 'item-menu', itemMenuOpened)
        .childEmit(Menu, 'item-menu', MenuEvents.Picked({ value: 'generate-title' }))
        .expectExact(SuggestTitle.make({ id: 'x2ct' }))
        .resolve(SuggestTitle, BacklogMessage.TitleSuggested({ id: 'x2ct', title: 'Rename the board header' }))
        .expectMount(SelectTitle({}))
        .expect(Locator.attr('id', 'backlog-sheet-title-field'))
        .toHaveValue('Rename the board header')
        .keydown(Locator.attr('id', 'backlog-sheet-title-field'), 'Enter')
        .expectExact(WriteItems.make({ writes: [{ id: 'x2ct', change: { _tag: 'Title', title: 'Rename the board header' } }], reorder: null }))
        .resolve(WriteItems, loaded({ items: [{ ...shown, title: 'Rename the board header' }] }))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail({ ...shown, title: 'Rename the board header' }) }))
        .expect(Locator.attr('id', 'backlog-sheet-title'))
        .toHaveText('Rename the board header')
      // The menu's Rename opens the same field on the current title.
      const renamed = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      renamed
        .resolve(LoadBoard, loaded({ items: [shown] }))
        .click(cardAt('x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .childEmit(Menu, 'item-menu', itemMenuOpened)
        .childEmit(Menu, 'item-menu', MenuEvents.Picked({ value: 'rename' }))
        .expectMount(SelectTitle({}))
        .expect(Locator.attr('id', 'backlog-sheet-title-field'))
        .toHaveValue(shown.title)
    }),
  )

  // Owner round 28, item 13 (Linear: a click opens the issue page, Space peeks): neither moves the board.
  it.effect('a click opens the item page over the board, Space peeks it over the right, and Escape gives the board back', () =>
    Effect.gen(function* () {
      const shown = item({ id: 'x2ct', title: 'Fix login', status: 'todo' })
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ items: [shown] }))
        .click(cardAt('x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-sheet'))
        .toHaveAttribute('data-open', 'page')
        // The board stays drawn under the page, so its scroll and its caret are there when the page closes.
        .expect(Locator.attr('id', 'backlog-column-todo'))
        .toExist()
        .keydown(board, 'Escape')
        .expect(Locator.attr('id', 'backlog-sheet'))
        .toBeAbsent()
        .keydown(cardAt('x2ct'), ' ')
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-sheet'))
        .toHaveAttribute('data-open', 'peek')
        // Enter on the peeked card opens its page, as Linear's does.
        .keydown(cardAt('x2ct'), 'Enter')
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-sheet'))
        .toHaveAttribute('data-open', 'page')
    }),
  )

  // Writing-plugins rule 7: two board panels (two windows on one installation) are two views of one board.
  it.effect('two boards keep their own sheet: opening an item in one leaves the other closed', () =>
    Effect.gen(function* () {
      const shown = item({ id: 'x2ct', title: 'Fix login', status: 'todo' })
      const first = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      const second = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      first.resolve(LoadBoard, loaded({ items: [shown] }))
      second.resolve(LoadBoard, loaded({ items: [shown] }))
      first
        .click(Locator.attr('id', 'backlog-card-x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-sheet'))
        .toExist()
      second.expectNone().expect(Locator.attr('id', 'backlog-sheet')).toBeAbsent()
    }),
  )
})

/** Linear's keyboard, selection, grouping and drag (plugins/backlog/README.md L1–L9). */
describe('the board as Linear does it', () => {
  const three = [
    item({ id: 'a1', title: 'First', status: 'todo', priority: 'low' }),
    item({ id: 'b2', title: 'Second', status: 'todo', estimate: 3 }),
    item({ id: 'c3', title: 'Third', status: 'doing' }),
  ]

  it.effect('j moves the caret, x and Shift+j pick, and p then 1 sets urgent on every picked item', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing, done], items: three }))
        .keydown(board, 'j')
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(cardAt('a1'), 'x')
        .keydown(cardAt('a1'), 'j', { shift: true })
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '2 picked')
        .keydown(cardAt('b2'), 'p')
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', 'Priority for 2 items')
        .keydown(cardAt('b2'), '1')
        .expectExact(
          WriteItems.make({
            writes: [
              { id: 'a1', change: { _tag: 'Priority', priority: 'urgent' } },
              { id: 'b2', change: { _tag: 'Priority', priority: 'urgent' } },
            ],
            reorder: null,
          }),
        )
        .resolve(WriteItems, loaded({ columns: [todo, doing, done], items: three }))
        // The pick survives the write, so the next shortcut acts on the same items.
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '2 picked')
    }),
  )

  it.effect('l toggles a typed label on the caret item, and Escape closes a menu before anything else', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing], items: three }))
        .keydown(cardAt('b2'), 'l')
        .resolve(HtmlCommand.Focus, { found: true })
        .type(Locator.attr('id', 'backlog-menu-field'), 'web')
        .click(Locator.attr('id', 'backlog-menu-apply'))
        .expectExact(WriteItems.make({ writes: [{ id: 'b2', change: { _tag: 'Labels', tags: ['web'] } }], reorder: null }))
        .resolve(WriteItems, loaded({ columns: [todo, doing], items: three }))
      const closed = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      closed
        .resolve(LoadBoard, loaded({ columns: [todo, doing], items: three }))
        .keydown(cardAt('b2'), 's')
        .expect(Locator.attr('id', 'backlog-menu-doing'))
        .toExist()
        .keydown(board, 'Escape')
        .expect(Locator.attr('id', 'backlog-picks'))
        .toBeAbsent()
    }),
  )

  it.effect("grouped by priority, a drop on a card sets the group's priority and places it above that card", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing], items: three }))
        .click(Locator.attr('id', 'backlog-display-toggle'))
        .childEmit(SelectField, 'backlog-group', SelectFieldEvents.Changed({ value: 'priority' }))
        .resolve(boardUrl.writing, undefined)
        .expect(Locator.attr('id', 'backlog-column-low'))
        .toHaveAttribute('aria-label', 'Low, 1 items')
      s.fire(cardAt('b2'), 'dragstart')
        .drop(cardAt('a1'), { data: { 'application/x-notrecode-backlog': 'b2' }, y: 2, height: 40 })
        .expectExact(WriteItems.make({ writes: [{ id: 'b2', change: { _tag: 'Priority', priority: 'low' } }], reorder: { ids: ['b2'], after: null } }))
        .resolve(WriteItems, loaded({ columns: [todo, doing], items: three }))
    }),
  )

  // Owner 2026-12-15: the palette's Add to backlog opened a generic create form; it opens this composer instead.
  it.effect('opened to add (capture param), the composer is up on its column; once its items land the panel lets go of the param', () =>
    Effect.gen(function* () {
      const inbox = column('inbox', 'Inbox', 'backlog')
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, BacklogMessage.Loaded({ columns: [inbox, todo], items: [], capture: 'inbox' }))
        .resolve(HtmlCommand.Focus, { found: true })
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-capture-popover'))
        .toExist()
        .expect(Locator.attr('id', 'backlog-dump'))
        .toHaveAttribute('placeholder', 'Title, then a description')
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: 'Fix the login\nIt loops' })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'Fix the login\nIt loops', status: 'inbox' }))
        .resolve(CaptureItems, loaded({ columns: [inbox, todo], items: [item({ id: 'k3f9', title: 'Fix the login', status: 'inbox' })] }))
        .emitted(IslandEvents.ParamsChanged({ params: { capture: '' } }))
      // Closed without sending, it lets go at once; a board opened without the param never emits it.
      const closed = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      closed
        .resolve(LoadBoard, BacklogMessage.Loaded({ columns: [inbox, todo], items: [], capture: 'inbox' }))
        .resolve(HtmlCommand.Focus, { found: true })
        .expectMount(PluginComposer.Completion({}))
        .keydown(Locator.attr('id', 'backlog-dump'), 'Escape')
        .emitted(IslandEvents.ParamsChanged({ params: { capture: '' } }))
        .expect(Locator.attr('id', 'backlog-capture-popover'))
        .toBeAbsent()
    }),
  )

  it.effect('a link opens the board on the layout and search it names', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {})
      s.resolve(boardUrl.reading, { ...boardUrl.defaults, layout: 'list', q: 'Second' })
        .resolve(LoadBoard, loaded({ columns: [todo, doing], items: [...three] }))
        .expect(Locator.attr('data-backlog-layout', 'list'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('id', 'backlog-search'))
        .toHaveValue('Second')
    }),
  )

  it.effect('a layout picked before the opening URL read answers stays picked, and a link read late into the feed asks triage', () =>
    Effect.gen(function* () {
      const picked = yield* HtmlScene.make(BacklogNoDeps, {})
      picked
        .resolve(LoadBoard, loaded({ columns: [todo, doing], items: three }))
        .keepPending(boardUrl.reading)
        .click(Locator.attr('data-backlog-layout', 'feed'))
        .resolve(boardUrl.writing, undefined)
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
        .expectMount(PluginComposer.Completion({}))
        .resolve(boardUrl.reading, boardUrl.defaults)
        .expect(Locator.attr('data-backlog-layout', 'feed'))
        .toHaveAttribute('aria-pressed', 'true')
      const linked = yield* HtmlScene.make(BacklogNoDeps, {})
      linked
        .resolve(LoadBoard, loaded({ columns: [todo, doing], items: three }))
        .resolve(boardUrl.reading, { ...boardUrl.defaults, layout: 'feed' })
        .expectExact(SuggestTriage.make())
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('data-backlog-layout', 'feed'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('Cmd+B switches to the list, Space peeks the caret item and Space again closes it', () =>
    Effect.gen(function* () {
      const shown = item({ id: 'b2', title: 'Second', status: 'todo', estimate: 3, dueOn: '2026-12-24' })
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing], items: [three[0], shown, three[2]].flatMap(each => (each === undefined ? [] : [each])) }))
        .keydown(board, 'b', { meta: true })
        .resolve(boardUrl.writing, undefined)
        .expect(Locator.attr('data-backlog-layout', 'list'))
        .toHaveAttribute('aria-pressed', 'true')
        .keydown(cardAt('b2'), ' ')
        .expectExact(LoadItem.make({ id: 'b2' }))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.text('3 pt'))
        .toExist()
        .expect(Locator.text('2026-12-24'))
        .toExist()
        .keydown(cardAt('b2'), ' ')
        .expect(Locator.attr('id', 'backlog-sheet'))
        .toBeAbsent()
    }),
  )

  it.effect("the feed's composer sends a brain dump on Enter, keeps Shift+Enter for new lines, and a blank dump sends nothing", () =>
    Effect.gen(function* () {
      const dump = '- bug: login fails !1\n- idea: dark board'
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing], items: three }))
        .click(Locator.attr('data-backlog-layout', 'feed'))
        .resolve(boardUrl.writing, undefined)
        .expectExact(SuggestTriage.make())
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
        // The feed's box is the thread composer (owner round 28, item 12): its @ and / list mount beside the field.
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-dump'))
        .toHaveAttribute('data-part', 'composer-editor')
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: dump })
        // What the draft makes, before it is sent: two items, read by the capture's own grammar.
        .expect(Locator.attr('id', 'backlog-parsed'))
        .toHaveText(/2 items/u)
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter', { shift: true })
        .expectIgnored()
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        .expectExact(CaptureItems.make({ text: dump, status: '' }))
        .resolve(CaptureItems, loaded({ columns: [todo, doing], items: three }))
        .expectExact(SuggestTriage.make())
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
        .expect(Locator.attr('id', 'backlog-dump'))
        .toHaveValue('')
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        .expectNone()
    }),
  )
})

/** Owner round 26 (plugins/backlog/README.md): Linear's columns and cards, dshfiles' feed. */
describe('the board as Linear draws it, and the feed as dshfiles does', () => {
  const inbox = column('inbox', 'Inbox', 'backlog')
  const parent = item({
    id: 'p1',
    title: 'Ship the board',
    status: 'todo',
    priority: 'urgent',
    estimate: 3,
    dueOn: '2026-12-24',
    tags: ['web'],
    assignee: { id: 'agent:explorer', kind: 'agent' },
  })
  const children = [item({ id: 'c1', title: 'Columns', status: 'done', parent: 'p1' }), item({ id: 'c2', title: 'Cards', status: 'doing', parent: 'p1' })]

  it.effect("a column's header counts its items, folds to a strip and back, and its + opens the composer on that column", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .expect(Locator.attr('id', 'backlog-column-todo'))
        .toHaveAttribute('aria-label', 'Todo, 1 items')
        .click(Locator.attr('id', 'backlog-fold-done'))
        .expect(Locator.attr('id', 'backlog-fold-done'))
        .toHaveAttribute('aria-expanded', 'false')
        // Folded, the column keeps its count but draws no card.
        .expect(cardAt('c1'))
        .toBeAbsent()
        .click(Locator.attr('id', 'backlog-fold-done'))
        .expect(cardAt('c1'))
        .toExist()
        .click(Locator.attr('id', 'backlog-add-doing'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expectMount(PluginComposer.Completion({}))
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: 'bug: retry flakes !2' })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        // The composer closes as it sends, and the focus goes back to New.
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'bug: retry flakes !2', status: 'doing' }))
        .resolve(CaptureItems, loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
    }),
  )

  it.effect('a card carries its id, assignee, priority, label, estimate, due day and sub-item progress; its … picks it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .expect(Locator.attr('aria-label', 'Priority urgent'))
        .toExist()
        .expect(Locator.attr('aria-label', '3 points'))
        .toExist()
        .expect(Locator.attr('aria-label', 'Due 2026-12-24'))
        .toHaveText('Dec 24')
        .expect(Locator.attr('aria-label', '1 of 2 sub-items done'))
        .toHaveText('1/2')
        .expect(Locator.attr('data-tip', 'agent:explorer'))
        .toHaveText('e')
        .click(Locator.attr('id', 'backlog-props-p1'))
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '1 picked')
        .click(Locator.attr('id', 'backlog-set-priority'))
        .click(Locator.attr('id', 'backlog-menu-high'))
        .expectExact(WriteItems.make({ writes: [{ id: 'p1', change: { _tag: 'Priority', priority: 'high' } }], reorder: null }))
        .resolve(WriteItems, loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
    }),
  )

  it.effect("the sheet's sub-items heading carries a progress bar with how many are done", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .click(Locator.attr('id', 'backlog-card-p1'))
        .expectExact(LoadItem.make({ id: 'p1' }))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: { ...detail(parent), children: ['c1', 'c2'] } }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.inside(Locator.attr('id', 'backlog-sheet'), HtmlLocator.role('progressbar', { name: '1 of 2 sub-items done' })))
        .toHaveAttribute('aria-valuenow', '1')
        .expect(Locator.inside(Locator.attr('id', 'backlog-sheet'), HtmlLocator.role('progressbar', { name: '1 of 2 sub-items done' })))
        .toHaveAttribute('aria-valuemax', '2')
    }),
  )

  it.effect('the feed shows what triage would do inline: Accept applies it, Dismiss turns it down', () =>
    Effect.gen(function* () {
      const bug = item({ id: 'b9', title: 'login fails on **Safari**', status: 'inbox', priority: 'high', tags: ['bug'], body: 'Repro: open `/login`' })
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [inbox, todo, done], items: [bug] }))
        .click(Locator.attr('data-backlog-layout', 'feed'))
        .resolve(boardUrl.writing, undefined)
        .expectExact(SuggestTriage.make())
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [{ id: 'b9', outcome: 'accepted', reason: 'a high bug' }] }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-suggestion-b9'))
        .toHaveText(/Move to Todo · a high bug/u)
        // The title and its preview are Markdown: emphasis and code are elements, not asterisks and backticks.
        .expect(Locator.tag('strong'))
        .toHaveText('Safari')
        .expect(Locator.tag('code'))
        .toHaveText('/login')
        .click(Locator.attr('id', 'backlog-accept-b9'))
        .expectExact(AnswerTriage.make({ id: 'b9', mode: 'apply' }))
        .expect(Locator.attr('id', 'backlog-suggestion-b9'))
        .toBeAbsent()
        .resolve(AnswerTriage, loaded({ columns: [inbox, todo, done], items: [{ ...bug, status: 'todo' }] }))
        .expectExact(SuggestTriage.make())
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
      const dismissing = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      dismissing
        .resolve(LoadBoard, loaded({ columns: [inbox, todo, done], items: [bug] }))
        .click(Locator.attr('data-backlog-layout', 'feed'))
        .resolve(boardUrl.writing, undefined)
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [{ id: 'b9', outcome: 'duplicate', reason: 'possible duplicate of b:k3f9' }] }))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-suggestion-b9'))
        .toHaveText(/Flag as a possible duplicate of b:k3f9/u)
        .click(Locator.attr('id', 'backlog-dismiss-b9'))
        .expectExact(AnswerTriage.make({ id: 'b9', mode: 'dismiss' }))
        .resolve(AnswerTriage, loaded({ columns: [inbox, todo, done], items: [bug] }))
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
    }),
  )

  it.effect('filters that keep nothing say so, and Clear filters brings the board back', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .type(Locator.attr('id', 'backlog-search'), 'nothing matches this')
        .resolve(boardUrl.writing, undefined)
        .expect(Locator.text('No items match'))
        .toExist()
        .click(Locator.attr('id', 'backlog-clear-filters'))
        .resolve(boardUrl.writing, undefined)
        .expect(cardAt('p1'))
        .toExist()
        .expect(Locator.attr('id', 'backlog-search'))
        .toHaveValue('')
    }),
  )

  it.effect("Enter on the board's own buttons is theirs: the board answers it on a card only, and Enter sends a comment", () =>
    Effect.gen(function* () {
      const shown = item({ id: 'x2ct', title: 'Fix login', status: 'todo' })
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ columns: [todo, doing], items: [shown] }))
        // A key the board does not answer keeps its default, so Enter activates the focused New button.
        .keydown(Locator.attr('id', 'backlog-new'), 'Enter')
        .expectIgnored()
        .expectDefaultPrevented(false)
        .click(Locator.attr('id', 'backlog-card-x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        // The comment box is the thread composer too, with its own list.
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('id', 'backlog-comment'))
        .toHaveAttribute('data-part', 'composer-editor')
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-comment'), 'draft-input', { value: 'Repro on Safari only' })
        .keydown(Locator.attr('id', 'backlog-comment'), 'Enter', { shift: true })
        .expectIgnored()
        .keydown(Locator.attr('id', 'backlog-comment'), 'Enter')
        .expectExact(CommentItem.make({ id: 'x2ct', body: 'Repro on Safari only' }))
        .resolve(CommentItem, loaded({ columns: [todo, doing], items: [shown] }))
        // The open peek follows the reload, so the comment it just sent is drawn.
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
    }),
  )

  // Writing-plugins rule 7: a folded column is the panel's own, so a second board keeps it open.
  it.effect('two boards fold their columns apart: folding Done in one leaves the other open', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      const second = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      first.resolve(LoadBoard, loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
      second.resolve(LoadBoard, loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
      first.click(Locator.attr('id', 'backlog-fold-done')).expect(cardAt('c1')).toBeAbsent()
      second.expect(Locator.attr('id', 'backlog-fold-done')).toHaveAttribute('aria-expanded', 'true').expect(cardAt('c1')).toExist()
    }),
  )

  // Owner 2026-12-15: Start agent ran on codex with an account nobody picked; it now asks what runs before anything does.
  it.effect('Start agent asks for the model, account and effort first, and starts only on the route picked', () =>
    Effect.gen(function* () {
      const shown = item({ id: 'x2ct', title: 'Fix login', status: 'todo' })
      const route = { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' as const }
      const s = yield* HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))
      s.resolve(LoadBoard, loaded({ items: [shown] }))
        .click(cardAt('x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .click(Locator.attr('id', 'backlog-start'))
        .expectNone()
        .expect(Locator.attr('id', 'backlog-start'))
        .toBeDisabled()
      s.childEmit(StartRoute, 'start-route-x2ct', StartRouteEvents.Cancelled()).expectNone().expect(Locator.attr('id', 'backlog-start')).toBeDisabled(false)
      s.click(Locator.attr('id', 'backlog-start')).expectNone()
      s.childEmit(StartRoute, 'start-route-x2ct', StartRouteEvents.Chose({ route }))
        .expectExact(StartItem.make({ id: 'x2ct', route }))
        .resolve(StartItem, loaded({ items: [shown] }))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
    }),
  )
})
