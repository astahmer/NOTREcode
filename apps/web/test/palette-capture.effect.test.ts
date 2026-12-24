// @vitest-environment happy-dom
import { HtmlCommand } from '@effect/ui/html'
import { RevealListRow } from '@notrecode/web-plugin/keyboard-list'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { PaletteScope } from '@notrecode/runtime-contracts/ui'
import type { TransportClient } from '@notrecode/transport/client'
import { Effect, Schema, Stream } from 'effect'
import { captureItems } from '../src/web/views/palette-capture.ts'
import {
  CaptureTo,
  LoadTools,
  PaletteEvents,
  PaletteMessage,
  PaletteNoDeps,
  type PaletteProps,
  paletteRows,
  ReadScopes,
  FocusInput,
} from '../src/web/views/palette-component.ts'
import { loadShellActions, type PaletteContext } from '../src/web/views/palette.ts'
import { loadPaletteTools } from '../src/web/views/palette-tools.ts'

/**
 * Quick add from the command palette (owner ask 2026-12-14: "an easy way to add an item into the backlog from the cmd+k
 * (kinda like the feed view!)"): a `PaletteScope.capture` declaration (the backlog's own, `plugins/backlog/src/ui-metadata.ts`)
 * gives its tab a create row for the typed text and a `New backlog item` quick add under Actions, both sending the same
 * `backlog.capture` the feed's composer sends. The palette stays open on what it made, one row per item to open it.
 */

const context: PaletteContext = {
  threadId: 't1',
  followedThreadId: 't1',
  runId: '',
  busy: false,
  runFailed: false,
  pendingApproval: null,
  composerOpen: true,
  canSend: false,
  canAttach: true,
  enabledPlugins: [],
  pluginsLoaded: false,
}

const props = (seed: Partial<PaletteProps> = {}): PaletteProps => ({
  query: '',
  tool: '',
  error: '',
  context,
  object: null,
  objectOnly: false,
  sheet: false,
  capture: null,
  ...seed,
})

/** The backlog's tab, as its plugin declares it: the palette knows no plugin, only this shape. */
const backlogScope: PaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'backlog',
  id: 'backlog.items',
  title: 'Backlog',
  prefix: 'b',
  rank: 40,
  search: { operation: 'backlog.list', input: { search: '{query}', limit: '{limit}' }, list: 'items', target: 'id', label: ['{title}'], detail: ['b:{id}'] },
  open: { command: 'page.panel.open', input: { kind: 'backlog.board', params: { item: '{target}' } } },
  capture: {
    operation: 'backlog.capture',
    input: {},
    label: ['Add “{query}” to backlog'],
    title: 'New backlog item',
    statuses: [
      { value: 'inbox', label: 'Inbox' },
      { value: 'todo', label: 'Todo' },
    ],
    hint: 'Type a title, then pick a column.',
    made: { label: ['Added “{title}”'], detail: ['b:{id}', '{status|words}'] },
  },
}

/** One item `backlog.capture` answers: what the confirmation row reads. */
const madeItem = { id: 'i-7', title: 'Fix login', status: 'inbox' }

const found = (query: string, rows: ReadonlyArray<{ readonly target: string; readonly label: string }> = []) =>
  PaletteMessage.ScopesFound({
    query,
    read: { scopes: [backlogScope], rows: { [backlogScope.id]: rows.map(row => ({ ...row, detail: `b:${row.target}`, state: '' })) }, error: '', failures: {} },
  })

const input = Locator.attr('id', 'palette-input')

/** The palette after ⌘K, with its tools and scopes read as the page reads them. */
const opened = (read: PaletteMessage = found(''), seed: Partial<PaletteProps> = {}) =>
  Effect.gen(function* () {
    yield* loadShellActions
    yield* loadPaletteTools
    const s = yield* HtmlScene.make(PaletteNoDeps, props(seed))
    s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [] }))
      .resolve(ReadScopes, read)
      .resolve(FocusInput, PaletteMessage.Focused())

    return s
  })

describe('quick add from the palette', () => {
  it.effect('typing a title in the Backlog tab lists the create row, and Enter captures it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.type(input, 'b:fix login')
      s.expectExact(ReadScopes.make({ query: 'fix login', threadId: 't1', tab: 'backlog.items' }))
      s.resolve(ReadScopes, found('fix login'))
      s.expect(Locator.attr('data-value', 'capture:backlog.items')).toExist()
      // A scoped list says its kind once, in the chip, so the row prints no kind word (decision item 4).
      s.expect(Locator.attr('data-value', 'capture:backlog.items')).toHaveText('Add “fix login” to backlog')
      s.keydown(input, 'Enter').emitted(
        PaletteEvents.Ran({
          command: { id: 'page.palette.capture', input: { scope: 'backlog.items', operation: 'backlog.capture', input: { text: 'fix login' } } },
        }),
      )
    }),
  )

  it.effect('a query no row answers offers the create at the end of Everything, and one a row answers exactly does not', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.type(input, 'zzz release')
      s.resolve(ReadScopes, found('zzz release'))
      s.expect(Locator.attr('data-value', 'capture:backlog.items')).toExist()
      s.type(input, 'fix login')
      s.resolve(ReadScopes, found('fix login', [{ target: 'i-1', label: 'fix login' }]))
      s.expect(Locator.attr('data-value', 'capture:backlog.items')).toBeAbsent()
      s.expect(Locator.attr('data-value', 'scope:backlog.items:i-1')).toExist()
    }),
  )

  it.effect('New backlog item sits under Actions, opens the quick add in the palette, and a column row adds the title there', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-value', 'capture:backlog.items:page')).toHaveText(/New backlog item/u)
      s.click(Locator.attr('data-value', 'capture:backlog.items:page')).resolve(HtmlCommand.Focus, { found: true })
      s.resolve(ReadScopes, found(''))
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('New backlog item')
      s.expect(input).toHaveAttribute('placeholder', 'Type a title, then pick a column.')
      s.type(input, 'fix login')
      s.resolve(ReadScopes, found('fix login'))
      s.expect(Locator.attr('data-value', 'capture:backlog.items:inbox')).toHaveText(/Inbox/u)
      s.keydown(input, 'Enter').emitted(
        PaletteEvents.Ran({
          command: {
            id: 'page.palette.capture',
            input: { scope: 'backlog.items', operation: 'backlog.capture', input: { text: 'fix login', status: 'inbox' } },
          },
        }),
      )
    }),
  )

  it.effect('New backlog item is reachable by the keyboard alone: the arrows onto it, Enter opens the quick add', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.type(input, 'new backlog')
      s.resolve(ReadScopes, found('new backlog'))
      const rows = paletteRows(
        {
          prefilled: false,
          answered: true,
          query: 'new backlog',
          active: '',
          scope: '',
          scoped: { scopes: [backlogScope], rows: {}, error: '', failures: {} },
          menu: false,
          object: null,
          before: null,
          rowActions: null,
          scopedQuery: 'new backlog',
          tab: '',
          pageTitle: '',
          loading: false,
          error: '',
          tools: [],
          actionsReady: true,
          asked: [],
          queried: {},
          form: null,
          picks: {},
          result: null,
          running: false,
          captured: null,
        },
        context,
      )
      const index = rows.findIndex(row => row.key === 'capture:backlog.items:page')
      assert.isAtLeast(index, 0, 'the action is listed for the words of its own title')
      for (let press = 0; press < index; press += 1) s.keydown(input, 'ArrowDown').resolve(RevealListRow, undefined)
      s.expect(Locator.attr('data-value', 'capture:backlog.items:page')).toHaveAttribute('aria-selected', 'true')
      s.keydown(input, 'Enter').resolve(HtmlCommand.Focus, { found: true })
      s.resolve(ReadScopes, found(''))
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('New backlog item')
    }),
  )

  it.effect('the palette runs the create and keeps its rows: each made item opens on Enter', () =>
    Effect.gen(function* () {
      const s = yield* opened(found('fix login'), {
        query: 'fix login',
        capture: { scope: 'backlog.items', operation: 'backlog.capture', input: { text: 'fix login' } },
      })
      s.expectHas(CaptureTo)
      s.resolve(CaptureTo, PaletteMessage.Captured({ scope: 'backlog.items', items: [madeItem] }))
      s.expectHas(ReadScopes)
      s.resolve(ReadScopes, found(''))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('data-value', 'capture:backlog.items:made:i-7')).toHaveText(/Added “Fix login”/u)
      s.expect(input).toHaveValue('')
      s.keydown(input, 'Enter').emitted(PaletteEvents.Ran({ command: { id: 'page.panel.open', input: { kind: 'backlog.board', params: { item: 'i-7' } } } }))
    }),
  )

  it.effect('a refused create keeps the typed title, so it can be fixed and sent again', () =>
    Effect.gen(function* () {
      const s = yield* opened(found('fix login'), {
        query: 'fix login',
        capture: { scope: 'backlog.items', operation: 'backlog.capture', input: { text: 'fix login' } },
      })
      s.resolve(CaptureTo, PaletteMessage.Failed({ message: 'the board is read-only' }))
      s.expect(Locator.attr('id', 'palette-error')).toHaveText('the board is read-only')
      s.expect(input).toHaveValue('fix login')
    }),
  )
})

describe('the capture call', () => {
  const captured = defineOperation({
    id: 'fixture.capture',
    kind: 'mutation',
    description: 'Capture a title.',
    input: Schema.Struct({ text: Schema.String, status: Schema.optionalKey(Schema.String) }),
    output: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
  })
  const seen: Array<{ readonly text: string; readonly status: string | undefined }> = []
  const plugin = definePlugin({
    id: 'fixture-capture',
    version: '1.0.0',
    operations: [captured],
    setup: Effect.succeed([
      contribute(captured).impl({
        name: 'fixture',
        strength: 'default',
        run: input => {
          seen.push({ text: input.text, status: input.status })
          return Effect.succeed([{ id: 'i-7', title: input.text }])
        },
      }),
    ]),
  })

  /** The page's `KernelClient`, over a real kernel: the call decodes and runs the operation as the server would. */
  const client = (kernel: KernelShape): TransportClient => ({
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) => kernel.invoke(operation, input),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
    stream: (operation, input) => kernel.stream(operation, input),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

  it.effect('runs the operation the scope declared with the typed title and the picked column, as the feed does', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([plugin])
      const items = yield* captureItems({ client: client(kernel), operation: captured.id, input: { text: 'fix login', status: 'todo' } })
      assert.deepStrictEqual(seen, [{ text: 'fix login', status: 'todo' }])
      assert.deepStrictEqual(items, [{ id: 'i-7', title: 'fix login' }])
    }),
  )

  it.effect('reads the items at the declaration’s list, so an operation wrapping its answer still confirms', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([plugin])
      const items = yield* captureItems({ client: client(kernel), operation: captured.id, input: { text: 'list' }, list: 'missing' })
      assert.deepStrictEqual(items, [])
    }),
  )
})
