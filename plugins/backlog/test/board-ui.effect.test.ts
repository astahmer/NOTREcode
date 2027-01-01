// @vitest-environment happy-dom
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { scopedProjectAttribute } from '@notrecode/web-plugin/page-focus'
import { ProjectPicker, ProjectPickerEvents } from '@notrecode/threads/project-picker'
import { PluginComposer } from '@notrecode/web-plugin/composer'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect, Schema } from 'effect'
import { BoardViews } from '../src/board-view.ts'
import { Column, Item, type ItemDetail } from '../src/contracts.ts'
import {
  AnswerTriage,
  AskAccept,
  DeleteItems,
  BacklogMessage,
  LayoutKeys,
  BacklogNoDeps,
  boardUrl,
  CaptureItems,
  CommentItem,
  LoadItem,
  MoveItem,
  pickedSheet,
  ReconcileBoard,
  SelectTitle,
  StartItem,
  StartPicked,
  SuggestTitle,
  SuggestTriage,
  WriteItems,
} from '../src/ui/board.ts'
import { StartRoute, StartRouteEvents } from '../src/ui/start-route.ts'
import { itemThreadClick } from '../src/ui/thread-link.ts'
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
  project: null,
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
  tracker: null,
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

/** The board read of one scene, as the message the island's live read answers with. */
const loadedOf = (scene: string) => {
  const found = boardOf(scene)
  return loaded({ columns: found.columns, items: found.items })
}

const pendingScene = HtmlScene.make(BacklogNoDeps, {}).pipe(Effect.map(s => s.expectMount(LayoutKeys({}))))
const boardScene = pendingScene.pipe(Effect.map(s => s.resolve(boardUrl.reading, boardUrl.defaults)))

const board = Locator.attr('id', 'backlog')
const itemMenuOpened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'backlog-item-more' })

/** One card, by the item it draws. */
const cardAt = (id: string) => Locator.attr('id', `backlog-card-${id}`)

/** The refs the pending Commands name, so a case proves which card an arrow key aimed the caret at. */
const refsAsked = (scene: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
  // SAFETY: a scene erases a pending Command's args to `unknown`, and the only one these cases issue is a ref.
  scene.pending.map(entry => (entry.command.args as { readonly ref: { readonly key: string } }).ref.key)

describe('the backlog board on Effect UI', () => {
  it('opens a local Markdown thread link in the item without navigating the browser', () => {
    const sheet = document.createElement('aside')
    sheet.id = 'backlog-sheet'
    const link = document.createElement('a')
    link.target = '_blank'
    const label = document.createElement('strong')
    link.append(label)
    sheet.append(link)
    const opened: Array<string> = []
    let handled = false
    sheet.addEventListener(
      'click',
      event => {
        const threadId = itemThreadClick(event)
        if (threadId !== undefined) opened.push(threadId)
        handled = event.defaultPrevented
        // Keep native navigation out of the test for the links left to the browser.
        event.preventDefault()
      },
      { capture: true },
    )
    const click = (href: string, init: MouseEventInit = {}) => {
      link.href = href
      label.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }))
      return handled
    }
    const path = '/?view=thread&thread=t1'
    assert.isTrue(click(path))
    assert.isFalse(click(path, { ctrlKey: true }))
    assert.isFalse(click(path, { metaKey: true }))
    assert.isFalse(click('https://other.example' + path))
    assert.isFalse(click('/?view=thread&thread='))
    assert.isFalse(click('/?view=other&thread=t1'))
    assert.deepEqual(opened, ['t1'])
  })

  it.effect('scene: the frame waits from the start; a failed first read leaves only why and a Retry that waits again', () =>
    Effect.gen(function* () {
      const waiting = Locator.attr('data-panel-loading')
      const s = yield* boardScene
      s.expect(Locator.attr('id', 'backlog-search')).toExist()
      s.expect(waiting).toHaveAttribute('aria-label', 'Reading the board')
      s.subscription('board:0', BacklogMessage.ReadFailed({ message: 'BacklogStoreError: database is locked' }))
      s.expect(waiting).toBeAbsent()
      s.expect(HtmlLocator.role('alert')).toHaveCount(1)
      s.expect(HtmlLocator.role('alert')).toHaveText(/^Couldn’t read the board\. Your items are kept\.\s*BacklogStoreError: database is locked\./u)
      s.click(HtmlLocator.role('button', { name: 'Retry' }))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(waiting)
        .toExist()
        .subscription('board:1', loadedOf('backlog-empty'))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .expect(Locator.attr('id', 'backlog-column-todo'))
        .toExist()
    }),
  )

  it.effect('opened on an item (the palette’s Backlog row): its sheet opens once, and a later read leaves a closed sheet closed', () =>
    Effect.gen(function* () {
      const found = boardOf('backlog-populated')
      const s = yield* boardScene
      s.subscription('board:0', BacklogMessage.Loaded({ columns: [...found.columns], items: [...found.items], item: 'k3f9' })).expectMount(
        PluginComposer.Completion({ editor: 'backlog-dump' }),
      )
      s.expect(cardAt('k3f9')).toHaveAttribute('data-selected', 'true')
      const shown = found.items.find(each => each.id === 'k3f9')
      assert.isDefined(shown)
      s.resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .keydown(board, 'Escape')
      s.expect(cardAt('k3f9')).toHaveAttribute('data-selected', 'false')
      // The watch reads the board again: the param already showed its card, so the closed sheet stays closed.
      s.subscription('board:0', BacklogMessage.Loaded({ columns: [...found.columns], items: [...found.items], item: 'k3f9' }))
      s.expect(cardAt('k3f9')).toHaveAttribute('data-selected', 'false')
    }),
  )

  it.effect('scene: the empty board keeps its columns, each with a quiet "No items" line that adds an item there', () =>
    Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loadedOf('backlog-empty'))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        // Every column still draws, so the board a person meets is the five stages, not a blank page.
        .expect(Locator.attr('id', 'backlog-column-done'))
        .toHaveAttribute('aria-label', 'Done, 0 items')
        .expect(Locator.attr('id', 'backlog-empty-done'))
        .toHaveText('No items')
        .click(Locator.attr('id', 'backlog-empty-done'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('id', 'backlog-capture'))
        .toExist()
    }),
  )

  it.effect('scene: the populated board draws each item in its own column, a blocked one asking for a person', () =>
    Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loadedOf('backlog-populated'))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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

  it.effect('scene: c focuses the docked composer; Enter captures the trimmed draft into Todo, a blank one sends nothing', () =>
    Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loadedOf('backlog-empty'))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(board, 'c')
        .resolve(HtmlCommand.Focus, { found: true })
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: '  Ship it  ' })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        // Return focus to the empty editor.
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'Ship it', status: 'todo', project: '' }))
        // The editor stays mounted while saving.
        .expect(Locator.attr('id', 'backlog-capture'))
        .toExist()
        .resolve(CaptureItems, loaded({ items: [item({ id: 'k3f9', title: 'Ship it', status: 'todo' })] }))
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: 'Next' })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'Next', status: 'todo', project: '' }))
        .resolve(CaptureItems, loaded({ items: [item({ id: 'k3f9', title: 'Ship it', status: 'todo' })] }))
        .expect(Locator.text('Ship it'))
        .toExist()
      const blank = yield* boardScene
      blank
        .subscription('board:0', loadedOf('backlog-empty'))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .click(Locator.attr('id', 'backlog-new'))
        .resolve(HtmlCommand.Focus, { found: true })
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: '   ' })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        .expectNone()
        // Escape closes the composer, and nothing was sent.
        .keydown(Locator.attr('id', 'backlog-dump'), 'Escape')
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('id', 'backlog-capture'))
        .toExist()
    }),
  )

  it.effect('the dock keeps a draft across Escape and a refusal leaves both drafts reachable', () =>
    Effect.gen(function* () {
      const s = yield* boardScene
      const field = Locator.attr('id', 'backlog-dump')
      s.subscription('board:0', loadedOf('backlog-empty'))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .expect(field)
        .toExist()
        .fireElement(PluginComposer.Editor, field, 'draft-input', { value: 'First' })
        .keydown(field, 'Escape')
        .resolve(HtmlCommand.Focus, { found: true })
        .click(Locator.attr('id', 'backlog-new'))
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(field, 'Enter')
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'First', status: 'todo', project: '' }))
        .keepPending(CaptureItems)
        .fireElement(PluginComposer.Editor, field, 'draft-input', { value: 'Second' })
        .resolve(CaptureItems, BacklogMessage.CaptureRefused({ text: 'First', message: 'Refused' }))
        .keydown(field, 'Enter')
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'Second', status: 'todo', project: '' }))
        .resolve(CaptureItems, loadedOf('backlog-empty'))
        .click(Locator.attr('id', 'backlog-restore'))
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(field, 'Enter')
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'First', status: 'todo', project: '' }))
        .resolve(CaptureItems, loadedOf('backlog-empty'))
    }),
  )

  describe('one project at a time', () => {
    const app = item({ id: 'a1', title: 'App item', status: 'todo', project: '/work/app' })
    const lib = item({ id: 'b2', title: 'Lib item', status: 'todo', project: '/work/lib' })
    const loose = item({ id: 'c3', title: 'Loose item', status: 'todo' })
    const board = { columns: [todo], items: [app, lib, loose] }
    const draft = PluginComposer.Completion({ editor: 'backlog-dump' })
    const chip = Locator.attr('data-item-project', '/work/app')
    const toProject = (project: string) => boardUrl.save(BoardViews.toParams({ ...BoardViews.defaultView, project }))

    it.effect('the header filters by a project, writes it to the link and the panel, and the next capture belongs to it', () =>
      Effect.gen(function* () {
        const field = Locator.attr('id', 'backlog-dump')
        const s = yield* boardScene
        s.subscription('board:0', loaded(board))
          .expectMount(draft)
          .expect(chip)
          .toExist()
          .childEmit(SelectField, 'backlog-project', SelectFieldEvents.Changed({ value: '/work/app' }))
          .expectExact(toProject('/work/app'))
          .emitted(IslandEvents.PanelMoved({ params: { project: '/work/app' } }))
          .resolve(boardUrl.writing, undefined)
          .expect(cardAt('a1'))
          .toExist()
          .expect(cardAt('b2'))
          .toBeAbsent()
          .expect(cardAt('c3'))
          .toBeAbsent()
          // The header names the project: its cards do not repeat it.
          .expect(chip)
          .toBeAbsent()
          .fireElement(PluginComposer.Editor, field, 'draft-input', { value: 'Next' })
          .keydown(field, 'Enter')
          .resolve(HtmlCommand.Focus, { found: true })
          .expectExact(CaptureItems.make({ text: 'Next', status: 'todo', project: '/work/app' }))
          .resolve(CaptureItems, loaded(board))
          .childEmit(SelectField, 'backlog-project', SelectFieldEvents.Changed({ value: BoardViews.noProject }))
          .emitted(IslandEvents.PanelMoved({ params: { project: '' } }))
          .resolve(boardUrl.writing, undefined)
          .expect(cardAt('c3'))
          .toExist()
          .expect(cardAt('a1'))
          .toBeAbsent()
      }),
    )

    it.effect('a board where no item has a project draws no filter', () =>
      Effect.gen(function* () {
        const s = yield* boardScene
        s.subscription('board:0', loaded({ items: [loose] }))
          .expectMount(draft)
          .expect(cardAt('c3'))
          .toExist()
          .expect(Locator.attr('id', 'backlog-project'))
          .toBeAbsent()
      }),
    )

    it.effect("a board opened in the page's project filters by it once: what the person picks next stays through later reads", () =>
      Effect.gen(function* () {
        const opened = BacklogMessage.Loaded({ ...board, project: '/work/app', live: true })
        const s = yield* boardScene
        s.subscription('board:0', opened)
          .expectMount(draft)
          .expectExact(toProject('/work/app'))
          .resolve(boardUrl.writing, undefined)
          .expect(cardAt('b2'))
          .toBeAbsent()
          .childEmit(SelectField, 'backlog-project', SelectFieldEvents.Changed({ value: '' }))
          .emitted(IslandEvents.PanelMoved({ params: { project: '' } }))
          .resolve(boardUrl.writing, undefined)
          .subscription('board:0', opened)
          .expect(cardAt('b2'))
          .toExist()
      }),
    )

    it.effect("a link's project stays over the panel's own, unless someone opened the board on that one just now", () =>
      Effect.gen(function* () {
        const link = { ...boardUrl.defaults, project: '/work/lib' }
        const restored = (yield* pendingScene).resolve(boardUrl.reading, link)
        restored
          .subscription('board:0', BacklogMessage.Loaded({ ...board, project: '/work/app', live: true }))
          .expectMount(draft)
          .expect(cardAt('b2'))
          .toExist()
          .expect(cardAt('a1'))
          .toBeAbsent()
        const asked = (yield* pendingScene).resolve(boardUrl.reading, link)
        asked
          .subscription('board:0', BacklogMessage.Loaded({ ...board, project: '/work/app', asked: true, live: true }))
          .expectMount(draft)
          .expectExact(toProject('/work/app'))
          .resolve(boardUrl.writing, undefined)
          .expect(cardAt('a1'))
          .toExist()
          .expect(cardAt('b2'))
          .toBeAbsent()
      }),
    )

    it.effect("the item page's Project row moves the item to a folder, and out of its project", () =>
      Effect.gen(function* () {
        const s = yield* boardScene
        s.subscription('board:0', loaded(board))
          .expectMount(draft)
          .click(cardAt('a1'))
          .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(app) }))
          .expectMount(PluginComposer.Completion({}))
          .childEmit(ProjectPicker, 'item-project', ProjectPickerEvents.Chose({ project: '/work/lib' }))
          .expectExact(WriteItems.make({ writes: [{ id: 'a1', change: { _tag: 'Project', project: '/work/lib' } }], reorder: null }))
          .resolve(WriteItems, loaded(board))
          .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(app) }))
          .childEmit(ProjectPicker, 'item-project', ProjectPickerEvents.Chose({ project: '' }))
          .expectExact(WriteItems.make({ writes: [{ id: 'a1', change: { _tag: 'Project', project: null } }], reorder: null }))
          .resolve(WriteItems, loaded(board))
          .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(app) }))
      }),
    )
  })

  it.effect("the composer's project chip starts on the project the board is in, and captures that project until it is cleared", () => {
    const page = globalThis.document.documentElement
    page.setAttribute(scopedProjectAttribute, '/work/app')
    return Effect.ensuring(
      Effect.gen(function* () {
        const field = Locator.attr('id', 'backlog-dump')
        const s = yield* boardScene
        s.subscription('board:0', loadedOf('backlog-empty'))
          .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
          .expect(Locator.attr('data-capture-project'))
          .toExist()
          .fireElement(PluginComposer.Editor, field, 'draft-input', { value: 'Scoped' })
          .keydown(field, 'Enter')
          .resolve(HtmlCommand.Focus, { found: true })
          .expectExact(CaptureItems.make({ text: 'Scoped', status: 'todo', project: '/work/app' }))
          .resolve(CaptureItems, loadedOf('backlog-empty'))
          // The picker's own clear row picks no project, and the next capture belongs to none.
          .childEmit(ProjectPicker, 'capture-project', ProjectPickerEvents.Chose({ project: '' }))
          .fireElement(PluginComposer.Editor, field, 'draft-input', { value: 'Loose' })
          .keydown(field, 'Enter')
          .resolve(HtmlCommand.Focus, { found: true })
          .expectExact(CaptureItems.make({ text: 'Loose', status: 'todo', project: '' }))
          .resolve(CaptureItems, loadedOf('backlog-empty'))
      }),
      Effect.sync(() => page.removeAttribute(scopedProjectAttribute)),
    )
  })

  it.effect('scene: Shift+→ moves the focused card one column, and a move to done while its review waits asks first', () =>
    Effect.gen(function* () {
      const held = item({ id: 'x2ct', title: 'Fix login', status: 'todo', attention: 'review' })
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing, done], items: [held] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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

  it.effect('scene: a refused move keeps its reason through the next live read, and no read runs while a move is on its way', () =>
    Effect.gen(function* () {
      const held = item({ id: 'x2ct', title: 'Fix login', status: 'todo' })
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing], items: [held] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(cardAt('x2ct'), 'ArrowRight', { shift: true })
      s.expectExact(MoveItem.make({ id: 'x2ct', status: 'doing', acceptReview: false }))
      assert.notInclude([...s.subscriptions], 'board:0', 'an answer from before the move would put the card back')
      s.resolve(MoveItem, BacklogMessage.Failed({ message: 'the item changed meanwhile' }))
        .subscription('board:0', BacklogMessage.Loaded({ columns: [todo, doing], items: [held], live: true }))
        .expect(Locator.attr('id', 'backlog-error'))
        .toHaveText('the item changed meanwhile')
    }),
  )

  it.effect('a card dragged to done while its review waits asks first, on a manually ordered board too', () =>
    Effect.gen(function* () {
      const held = item({ id: 'x2ct', title: 'Fix login', status: 'doing', attention: 'review' })
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing, done], items: [held] })).expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing], items: [first, hidden, third, elsewhere] })).expectMount(
        PluginComposer.Completion({ editor: 'backlog-dump' }),
      )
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ items: [shown] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const closed = yield* boardScene
      closed
        .subscription('board:0', loaded({ items: [shown] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ items: [shown] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const cancelled = yield* boardScene
      cancelled
        .subscription('board:0', loaded({ items: [shown] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const scene = yield* boardScene
      scene
        .subscription('board:0', loaded({ items: [] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .childEmit(Menu, 'overflow', MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'backlog-more' }))
        .expect(Locator.attr('id', 'backlog-reconcile'))
        .toHaveText('Reconcile with trackers')
        .childEmit(Menu, 'overflow', MenuEvents.Picked({ value: 'reconcile' }))
        .expectExact(ReconcileBoard.make())
        .resolve(ReconcileBoard, loaded({ items: [] }))
    }),
  )

  it.effect('the More menu offers Show me around, which runs the walkthrough page command on the board, and nothing runs it on load', () =>
    Effect.gen(function* () {
      const scene = yield* boardScene
      scene
        .subscription('board:0', loaded({ items: [] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .expectNone()
        .childEmit(Menu, 'overflow', MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'backlog-more' }))
        .expect(Locator.attr('data-menu-item', 'walkthrough'))
        .toHaveText('Show me around')
        .childEmit(Menu, 'overflow', MenuEvents.Picked({ value: 'walkthrough' }))
        .emitted(IslandEvents.RunCommand({ command: 'walkthrough.start', input: { id: 'backlog.board' } }))
    }),
  )

  it.effect('the layout switch is one group that holds the Board, List and Feed segments', () =>
    Effect.gen(function* () {
      const scene = yield* boardScene
      scene
        .subscription('board:0', loaded({ items: [] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .expect(Locator.attr('data-backlog-layout-switch'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-backlog-layout-switch'), Locator.attr('data-backlog-layout', 'board')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-backlog-layout-switch'), Locator.attr('data-backlog-layout', 'list')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-backlog-layout-switch'), Locator.attr('data-backlog-layout', 'feed')))
        .toExist()
    }),
  )

  it.effect("the item menu's Generate title fills the rename field with the routes' suggestion; with no route it is disabled and names the setting", () =>
    Effect.gen(function* () {
      const shown = item({ id: 'x2ct', title: 'the board header still says Kanban after the rename', status: 'todo' })
      const off = yield* boardScene
      off
        .subscription('board:0', BacklogMessage.Loaded({ columns: [todo], items: [shown], titling: false }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .click(cardAt('x2ct'))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .expectMount(PluginComposer.Completion({}))
        .childEmit(Menu, 'item-menu', itemMenuOpened)
        .expect(Locator.attr('id', 'backlog-item-generate-title'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(Locator.attr('id', 'backlog-item-generate-title'))
        .toHaveAttribute('data-tip', 'Pick a model under Settings › Plugins › Backlog › Title routes')
      const on = yield* boardScene
      on.subscription('board:0', BacklogMessage.Loaded({ columns: [todo], items: [shown], titling: true }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const renamed = yield* boardScene
      renamed
        .subscription('board:0', loaded({ items: [shown] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ items: [shown] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const first = yield* boardScene
      const second = yield* boardScene
      first.subscription('board:0', loaded({ items: [shown] })).expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
      second.subscription('board:0', loaded({ items: [shown] })).expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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

  it.effect('delete keeps the pick on cancellation and keeps only failures after confirmation', () =>
    Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing, done], items: three }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(board, 'j')
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(cardAt('a1'), 'x')
        .keydown(cardAt('a1'), 'j', { shift: true })
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '2 picked')
        .click(Locator.attr('id', 'backlog-delete'))
        .resolve(DeleteItems, BacklogMessage.DeleteCancelled())
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '2 picked')
        .click(Locator.attr('id', 'backlog-delete'))
        .resolve(DeleteItems, BacklogMessage.Deleted({ removed: ['a1'], failed: ['b2'], report: 'b2 failed' }))
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '1 picked')
        .expect(cardAt('b2'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('j moves the caret, x and Shift+j pick, and p then 1 sets urgent on every picked item', () =>
    Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing, done], items: three }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing], items: three }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(cardAt('b2'), 'l')
        .resolve(HtmlCommand.Focus, { found: true })
        .type(Locator.attr('id', 'backlog-menu-field'), 'web')
        .click(Locator.attr('id', 'backlog-menu-apply'))
        .expectExact(WriteItems.make({ writes: [{ id: 'b2', change: { _tag: 'Labels', tags: ['web'] } }], reorder: null }))
        .resolve(WriteItems, loaded({ columns: [todo, doing], items: three }))
      const closed = yield* boardScene
      closed
        .subscription('board:0', loaded({ columns: [todo, doing], items: three }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing], items: three }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', BacklogMessage.Loaded({ columns: [inbox, todo], items: [], capture: 'inbox' }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('id', 'backlog-capture'))
        .toExist()
        .expect(Locator.attr('id', 'backlog-dump'))
        .toHaveAttribute('placeholder', 'Title, then a description')
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: 'Fix the login\nIt loops' })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'Fix the login\nIt loops', status: 'inbox', project: '' }))
        .resolve(CaptureItems, loaded({ columns: [inbox, todo], items: [item({ id: 'k3f9', title: 'Fix the login', status: 'inbox' })] }))
        .emitted(IslandEvents.ParamsChanged({ params: { capture: '' } }))
      // Closed without sending, it lets go at once; a board opened without the param never emits it.
      const closed = yield* boardScene
      closed
        .subscription('board:0', BacklogMessage.Loaded({ columns: [inbox, todo], items: [], capture: 'inbox' }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Escape')
        .emitted(IslandEvents.ParamsChanged({ params: { capture: '' } }))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('id', 'backlog-capture'))
        .toExist()
    }),
  )

  it.effect('a link opens the board on the layout and search it names', () =>
    Effect.gen(function* () {
      const s = yield* pendingScene
      s.resolve(boardUrl.reading, { ...boardUrl.defaults, layout: 'list', q: 'Second' })
        .subscription('board:0', loaded({ columns: [todo, doing], items: [...three] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .expect(Locator.attr('data-backlog-layout', 'list'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('id', 'backlog-search'))
        .toHaveValue('Second')
    }),
  )

  it.effect('a layout picked before the opening URL read answers stays picked, and a link read late into the feed asks triage', () =>
    Effect.gen(function* () {
      const picked = yield* pendingScene
      picked
        .keepPending(boardUrl.reading)
        .subscription('board:0', loaded({ columns: [todo, doing], items: three }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .click(Locator.attr('data-backlog-layout', 'feed'))
        .resolve(boardUrl.writing, undefined)
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
        .resolve(boardUrl.reading, boardUrl.defaults)
        .expect(Locator.attr('data-backlog-layout', 'feed'))
        .toHaveAttribute('aria-pressed', 'true')
      const linked = yield* pendingScene
      linked
        .keepPending(boardUrl.reading)
        .subscription('board:0', loaded({ columns: [todo, doing], items: three }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .resolve(boardUrl.reading, { ...boardUrl.defaults, layout: 'feed' })
        .expectExact(SuggestTriage.make())
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
        .expect(Locator.attr('data-backlog-layout', 'feed'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('holding Cmd shows layout numbers and Ctrl+Alt leaves saved layouts to the shell', () =>
    Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loadedOf('backlog-empty'))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(board, '2', { ctrl: true, alt: true })
        .expectIgnored()
        .mounted(LayoutKeys, BacklogMessage.LayoutHints({ held: true }))
        .expect(Locator.text('2'))
        .toExist()
        .keydown(board, '2', { meta: true })
        .resolve(boardUrl.writing, undefined)
        .expect(Locator.attr('data-backlog-layout', 'list'))
        .toHaveAttribute('aria-pressed', 'true')
        .keydown(board, '1', { ctrl: true })
        .resolve(boardUrl.writing, undefined)
        .expect(Locator.attr('data-backlog-layout', 'board'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('Cmd+B switches to the list, Space peeks the caret item and Space again closes it', () =>
    Effect.gen(function* () {
      const shown = item({ id: 'b2', title: 'Second', status: 'todo', estimate: 3, dueOn: '2026-12-24' })
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing], items: [three[0], shown, three[2]].flatMap(each => (each === undefined ? [] : [each])) }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing], items: three }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .click(Locator.attr('data-backlog-layout', 'feed'))
        .resolve(boardUrl.writing, undefined)
        .expectExact(SuggestTriage.make())
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
        // The feed's box is the thread composer (owner round 28, item 12): its @ and / list mount beside the field.
        .expect(Locator.attr('id', 'backlog-dump'))
        .toHaveAttribute('data-part', 'composer-editor')
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: dump })
        // What the draft makes, before it is sent: two items, read by the capture's own grammar.
        .expect(Locator.attr('id', 'backlog-parsed'))
        .toHaveText(/2 items/u)
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter', { shift: true })
        .expectIgnored()
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: dump, status: '', project: '' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
        .fireElement(PluginComposer.Editor, Locator.attr('id', 'backlog-dump'), 'draft-input', { value: 'bug: retry flakes !2' })
        .keydown(Locator.attr('id', 'backlog-dump'), 'Enter')
        // Return focus to the empty editor.
        .resolve(HtmlCommand.Focus, { found: true })
        .expectExact(CaptureItems.make({ text: 'bug: retry flakes !2', status: 'doing', project: '' }))
        .resolve(CaptureItems, loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
    }),
  )

  it.effect('a card carries its id, assignee, priority, label, estimate, due day and sub-item progress; its … picks it', () =>
    Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [inbox, todo, done], items: [bug] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .click(Locator.attr('data-backlog-layout', 'feed'))
        .resolve(boardUrl.writing, undefined)
        .expectExact(SuggestTriage.make())
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [{ id: 'b9', outcome: 'accepted', reason: 'a high bug' }] }))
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
      const dismissing = yield* boardScene
      dismissing
        .subscription('board:0', loaded({ columns: [inbox, todo, done], items: [bug] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .click(Locator.attr('data-backlog-layout', 'feed'))
        .resolve(boardUrl.writing, undefined)
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [{ id: 'b9', outcome: 'duplicate', reason: 'possible duplicate of b:k3f9' }] }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing], items: [shown] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
      const first = yield* boardScene
      const second = yield* boardScene
      first
        .subscription('board:0', loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
      second
        .subscription('board:0', loaded({ columns: [todo, doing, done], items: [parent, ...children] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
      first.click(Locator.attr('id', 'backlog-fold-done')).expect(cardAt('c1')).toBeAbsent()
      second.expect(Locator.attr('id', 'backlog-fold-done')).toHaveAttribute('aria-expanded', 'true').expect(cardAt('c1')).toExist()
    }),
  )

  // Owner 2026-12-15: Start agent ran on codex with an account nobody picked; it now asks what runs before anything does.
  it.effect('Start agent asks for the model, account and effort first, and starts only on the route picked', () =>
    Effect.gen(function* () {
      const shown = item({ id: 'x2ct', title: 'Fix login', status: 'todo' })
      const route = { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' as const }
      const s = yield* boardScene
      s.subscription('board:0', loaded({ items: [shown] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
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
        .resolve(StartItem, BacklogMessage.ThreadCreated({ id: 'x2ct', threadId: 't1', open: false }))
        .expect(Locator.text('Open thread'))
        .toExist()
        .click(Locator.attr('id', 'backlog-open-thread'))
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }))
        .subscription('board:1', loaded({ items: [shown] }))
        .resolve(LoadItem, BacklogMessage.LoadedDetail({ detail: detail(shown) }))
        .click(Locator.attr('id', 'backlog-start'))
        .childEmit(StartRoute, 'start-route-x2ct', StartRouteEvents.Chose({ route }))
        .resolve(StartItem, BacklogMessage.ThreadCreated({ id: 'x2ct', threadId: 't2', open: true }))
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't2' } }))
    }),
  )

  // Owner ask ask00055: the picks bar starts one thread for each picked item, or one thread for all of them.
  it.effect('the picks bar starts one thread for each item on the one route, says how many will start, and a second press starts nothing', () => {
    const route = { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' as const }
    const first = item({ id: 'a1', title: 'First', status: 'todo' })
    const second = item({ id: 'b2', title: 'Second', status: 'todo' })
    return Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo], items: [first, second] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(board, 'j')
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(cardAt('a1'), 'x')
        .keydown(cardAt('a1'), 'j', { shift: true })
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '2 picked')
        // Start, the default choice: one thread for each item. What the sheet says before anything runs, and what it
        // does about the project, are the sheet's own cases (`start-route.effect.test.ts`).
        .click(Locator.attr('id', 'backlog-start-picked'))
        .childEmit(StartRoute, 'start-route-picked', StartRouteEvents.Chose({ route }))
        .expectExact(StartPicked.make({ ids: ['a1', 'b2'], mode: 'each', project: '', route }))
        // While the first start is on its way, the bar's Start is off: a second press starts nothing twice.
        .expect(Locator.attr('id', 'backlog-start-picked'))
        .toBeDisabled()
        .resolve(StartPicked, BacklogMessage.PickedStarted({ started: ['a1', 'b2'], failed: [] }))
        // What started is the page's notice (`StartPicked`): the board's status line stays empty, so nothing moves.
        .expect(Locator.attr('id', 'backlog-report'))
        .toHaveText('')
        .expect(Locator.attr('id', 'backlog-picks'))
        .toBeAbsent()
    })
  })

  // VISION 8.27: a right click on a selection starts it, through the bar's own sheet.
  it.effect('a right click on a picked card keeps the picks and offers both starts for all of them, through the sheet the bar opens', () => {
    const route = { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' as const }
    const items = ['a1', 'b2', 'c3'].map(id => item({ id, title: `Item ${id}`, status: 'todo' }))
    return Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo], items }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(cardAt('a1'), 'x')
        .keydown(cardAt('b2'), 'x')
        .expect(Locator.attr('data-menu-item', 'start-each'))
        .toBeAbsent()
        .fire(cardAt('b2'), 'contextmenu', { x: 40, y: 60 })
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '2 picked')
        .expect(Locator.attr('data-menu-item', 'start-each'))
        .toHaveText(/Start each\s*2 threads/u)
        .expect(Locator.attr('data-menu-item', 'start-one'))
        .toHaveText(/Start as one\s*1 thread/u)
        .expect(Locator.text('2 items picked'))
        .toExist()
        .childEmit(Menu, 'card-menu', MenuEvents.Picked({ value: 'start-one' }))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-menu-item', 'start-each'))
        .toBeAbsent()
        .childEmit(StartRoute, 'start-route-picked', StartRouteEvents.Chose({ route }))
        .expectExact(StartPicked.make({ ids: ['a1', 'b2'], mode: 'one', project: '', route }))
        // While that start is on its way, the menu's starts are off as the bar's are.
        .keepPending(StartPicked)
        .fire(cardAt('a1'), 'contextmenu', { x: 40, y: 60 })
        .expect(Locator.attr('data-menu-item', 'start-each'))
        .toHaveAttribute('aria-disabled', 'true')
        .resolve(StartPicked, BacklogMessage.PickedStarted({ started: [], failed: ['a1', 'b2'] }))
    })
  })

  it.effect('a right click on another card picks it alone, a held finger adds it, and the menu takes a card out of the pick', () => {
    const items = ['a1', 'b2'].map(id => item({ id, title: `Item ${id}`, status: 'todo' }))
    return Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo], items }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(cardAt('a1'), 'x')
        .fire(cardAt('b2'), 'contextmenu', { x: 40, y: 60 })
        .expect(cardAt('a1'))
        .toHaveAttribute('aria-pressed', 'false')
        .expect(Locator.attr('data-menu-item', 'start-each'))
        .toHaveText(/^Start\s*1 thread$/u)
        .expect(Locator.attr('data-menu-item', 'start-one'))
        .toBeAbsent()
        // Android's own long press names the finger instead, at its point; the next one is already picked.
        .fire(cardAt('b2'), 'contextmenu', { x: 40, y: 60, pointerType: 'touch' })
        // The page turns a held finger into a `contextmenu` with no point (`shell/row-press.ts`).
        .fire(cardAt('a1'), 'contextmenu', { x: 0, y: 0 })
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '2 picked')
        .childEmit(Menu, 'card-menu', MenuEvents.Picked({ value: 'unpick' }))
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '1 picked')
        .expect(cardAt('b2'))
        .toHaveAttribute('aria-pressed', 'true')
        // Escape belongs to the open menu: the pick it was opened for stays.
        .fire(cardAt('b2'), 'contextmenu', { x: 40, y: 60 })
        .childEmit(Menu, 'card-menu', MenuEvents.RequestedClose({ reason: 'escape-key' }))
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '1 picked')
    })
  })

  it.effect('each item shows the threads started on it: one press opens the newest, +n lists them all, and one shared by a pick says so', () => {
    const attempt = (target: string, at: number) => ({ type: 'thread' as const, target, relation: 'attempt' as const, at })
    const items = [
      item({ id: 'a1', title: 'Started twice', status: 'doing', links: [attempt('t-old', 10), attempt('t-shared', 20)] }),
      item({ id: 'b2', title: 'Started with it', status: 'doing', links: [attempt('t-shared', 20)] }),
      item({ id: 'c3', title: 'Only mentioned', status: 'todo', links: [{ type: 'thread', target: 't-talk', relation: 'discussed-in', at: 5 }] }),
    ]
    const chip = (id: string) => Locator.attr('id', `backlog-thread-${id}`)
    return Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo, doing], items }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .expect(chip('c3'))
        .toBeAbsent()
        .expect(chip('b2'))
        .toHaveText('Thread · 2 items')
        .expect(chip('b2'))
        .toHaveAttribute('aria-label', 'Open the thread started on b:b2, shared by 2 items')
        .expect(Locator.attr('id', 'backlog-threads-b2'))
        .toBeAbsent()
        .click(chip('a1'))
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't-shared' } }))
        .expect(Locator.attr('id', 'backlog-threads-a1'))
        .toHaveText('+1')
        .click(Locator.attr('id', 'backlog-threads-a1'))
        // The list is the threads alone: it opened from them, and picked nothing.
        .expect(Locator.attr('data-menu-item', 'start-each'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'backlog-picks'))
        .toBeAbsent()
        .expect(Locator.attr('data-menu-item', 'thread:t-shared'))
        .toHaveText(/^Open newest thread\s*2 items · /u)
        .expect(Locator.attr('data-menu-item', 'thread:t-old'))
        .toHaveText(/^Open earlier thread/u)
        .childEmit(Menu, 'card-menu', MenuEvents.Picked({ value: 'thread:t-old' }))
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't-old' } }))
        .click(Locator.attr('data-backlog-layout', 'list'))
        .resolve(boardUrl.writing, undefined)
        .expect(chip('a1'))
        .toExist()
        .click(Locator.attr('data-backlog-layout', 'feed'))
        .resolve(boardUrl.writing, undefined)
        .resolve(SuggestTriage, BacklogMessage.Suggested({ entries: [] }))
        .expect(chip('a1'))
        .toExist()
    })
  })

  // The reviewer's find: the sheet read the picks once when it opened, so a pick of another project joined a thread in
  // the first one's project, and an emptied pick fell back to the caret's item.
  it.effect('the sheet follows the picks: a second project makes it ask, and with the last pick gone Start starts nothing', () => {
    const route = { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' as const }
    const first = item({ id: 'a1', title: 'First', status: 'todo', project: '/work/app' })
    const second = item({ id: 'b2', title: 'Second', status: 'todo', project: '/work/lib' })
    return Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo], items: [first, second] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(board, 'j')
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(cardAt('a1'), 'x')
        // One thread for all of them, opened on the one project the picks share.
        .click(Locator.attr('id', 'backlog-start-picked-one'))
        // A pick in another project joins: the sheet asks for the project instead of starting it in the first one.
        .keydown(cardAt('a1'), 'j')
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(cardAt('b2'), 'x')
        .childEmit(StartRoute, 'start-route-picked', StartRouteEvents.Chose({ route }))
        .expectExact(StartPicked.make({ ids: ['a1', 'b2'], mode: 'one', project: '', route }))
        .resolve(StartPicked, BacklogMessage.PickedStarted({ started: ['a1', 'b2'], failed: [] }))
    })
  })

  // The reviewer's find: the sheet passed the picks' shared project as a project the person named, so the one thread
  // demanded a JJ workspace in a folder that is not a repository, where starting one of the items alone runs in place.
  it.effect('the one thread for picks that share a project names no project of its own', () => {
    const route = { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' as const }
    const first = item({ id: 'a1', title: 'First', status: 'todo', project: '/work/app' })
    const second = item({ id: 'b2', title: 'Second', status: 'todo', project: '/work/app' })
    return Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo], items: [first, second] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(board, 'j')
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(cardAt('a1'), 'x')
        .keydown(cardAt('a1'), 'j', { shift: true })
        .resolve(HtmlCommand.Focus, { found: true })
        // One thread for all of them, and nobody named a project: each item already names it, so the start names none.
        .click(Locator.attr('id', 'backlog-start-picked-one'))
        .childEmit(StartRoute, 'start-route-picked', StartRouteEvents.Chose({ route }))
        .expectExact(StartPicked.make({ ids: ['a1', 'b2'], mode: 'one', project: '', route }))
        .resolve(StartPicked, BacklogMessage.PickedStarted({ started: ['a1', 'b2'], failed: [] }))
    })
  })

  // The sheet is a reading of the picks, and no pick closes it: Start then starts nothing, never the caret's item.
  it.effect('with the last pick gone the sheet is closed, so Start starts nothing', () =>
    Effect.sync(() => {
      const first = item({ id: 'a1', title: 'First', status: 'todo' })
      const sheetOf = (picked: ReadonlyArray<string>) =>
        pickedSheet({ startPicked: true, startMode: 'each', startProject: '', startProjectPicked: false, picked: [...picked], items: [first] })
      assert.deepStrictEqual(sheetOf(['a1'])?.picked, ['a1'], 'one pick keeps the sheet open on it')
      assert.isNull(sheetOf([]), 'the last pick gone closes it, and no sheet starts the caret’s item instead')
    }),
  )

  it.effect('one thread for all of them runs in the project the sheet asked for, and names the item that did not start', () => {
    const route = { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' as const }
    const first = item({ id: 'a1', title: 'First', status: 'todo', project: '/work/app' })
    const second = item({ id: 'b2', title: 'Second', status: 'todo', project: '/work/lib' })
    return Effect.gen(function* () {
      const s = yield* boardScene
      s.subscription('board:0', loaded({ columns: [todo], items: [first, second] }))
        .expectMount(PluginComposer.Completion({ editor: 'backlog-dump' }))
        .keydown(board, 'j')
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(cardAt('a1'), 'x')
        .keydown(cardAt('a1'), 'j', { shift: true })
        .resolve(HtmlCommand.Focus, { found: true })
        .click(Locator.attr('id', 'backlog-start-picked-one'))
        // The items disagree, so the sheet asks the project; the one named there is the one the thread runs in.
        .childEmit(StartRoute, 'start-route-picked', StartRouteEvents.ProjectChose({ project: '/work/app' }))
        .expectNone()
        .childEmit(StartRoute, 'start-route-picked', StartRouteEvents.Chose({ route }))
        .expectExact(StartPicked.make({ ids: ['a1', 'b2'], mode: 'one', project: '/work/app', route }))
        .resolve(StartPicked, BacklogMessage.PickedStarted({ started: ['a1'], failed: ['b2'] }))
        .expect(Locator.attr('id', 'backlog-report'))
        .toHaveText('')
        // The item that did not start stays picked, so it can start on its own.
        .expect(Locator.attr('id', 'backlog-picks'))
        .toHaveAttribute('aria-label', '1 picked')
    })
  })
})
