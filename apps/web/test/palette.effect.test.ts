// @vitest-environment happy-dom
import { RevealListRow } from '@notrecode/web-plugin/keyboard-list'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import type { PaletteFallback, PaletteScope } from '@notrecode/runtime-contracts/ui'
import { Effect, Record } from 'effect'
import {
  FocusFirstField,
  FocusInput,
  LoadTools,
  PaletteEvents,
  PaletteMessage,
  PaletteNoDeps,
  type PaletteProps,
  paletteRows,
  ReadPicks,
  ReadRows,
  ReadScopes,
  RunTool,
} from '../src/web/views/palette-component.ts'
import { loadShellActions, type PaletteContext } from '../src/web/views/palette.ts'
import { loadPaletteTools, type PaletteTool } from '../src/web/views/palette-tools.ts'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { threadRowKind } from '@notrecode/threads/ui-metadata'

/**
 * The command palette's body as an Effect UI component (`plans/30-effect-ui.md`, phase 3): its query, rows, keys, search
 * hits and generated forms are its own, and the shell hears only the command the chosen row names -- the same id a WebMCP
 * call sends -- or that it closed. The shell actions and the form code are loaded first, as the page does right after
 * boot, so the rows are the page's real ones.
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

const notesAdd: PaletteTool = {
  operation: 'notes.add',
  kind: 'mutation',
  description: 'Adds a note. Runs only when the user asked.',
  readOnly: false,
  destructive: false,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  outputSchema: {},
}

const threadsScope: PaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'threads',
  id: 'threads.threads',
  title: 'Threads',
  prefix: 't',
  rank: 10,
  search: { operation: 'threads.search', input: { query: '{query}' }, list: 'hits', target: 'thread.id', label: ['{thread.title}'] },
  recent: { title: 'Recent threads', operation: 'threads.list', input: {}, list: 'threads', target: 'id', label: ['{title}'] },
  state: ['{facts.state}'],
  open: { command: 'page.thread.open', input: { threadId: '{target}' } },
}

const filesScope: PaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'tools-core',
  id: 'tools-core.files',
  title: 'Files',
  prefix: 'f',
  rank: 30,
  search: { operation: 'fs.mentions', input: { query: '{query}' }, list: 'paths' },
  open: { command: 'page.composer.type', input: { text: ' @file:{target} ', append: true } },
}

/** The scopes' read for a query: the threads tab and one thread row, working. */
const found = (query: string, rows: ReadonlyArray<{ readonly target: string; readonly label: string }> = []) =>
  PaletteMessage.ScopesFound({
    query,
    read: {
      scopes: [threadsScope],
      rows: { [threadsScope.id]: rows.map(row => ({ ...row, detail: 'Working · 10m', state: 'working' })) },
      error: '',
      failures: {},
    },
  })

/** The Threads scope as the plugin declares it: its rows' noun, glyph and plate tone. */
const identified: PaletteScope = { ...threadsScope, kind: 'Thread', icon: 'chat', tone: 'thread', rowKind: 'thread' }

const identifiedRows = (state: string) =>
  PaletteMessage.ScopesFound({
    query: '',
    read: {
      scopes: [identified],
      rows: { [identified.id]: [{ target: 'th-1', label: 'Lead roadmap', detail: 'dev/notrecode · 1m', state }] },
      error: '',
      failures: {},
    },
  })

/** A scope whose rows the page can create, as the backlog's own scope declares it: the row a failed read must not offer. */
const captureScope: PaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'backlog',
  id: 'backlog.items',
  title: 'Backlog',
  rank: 40,
  search: { operation: 'backlog.list', input: { search: '{query}' }, list: 'items', target: 'id', label: ['{title}'] },
  open: { command: 'page.panel.open', input: { kind: 'backlog.board', params: { item: '{target}' } } },
  capture: {
    operation: 'backlog.capture',
    input: {},
    label: ['Add “{query}” to backlog'],
    title: 'New backlog item',
    statuses: [{ value: 'inbox', label: 'Inbox' }],
    hint: 'Type a title, then pick a column.',
    made: { label: ['Added “{title}”'] },
  },
}

/** Two scopes with prefixes, nothing listed: the tabs and prefixes a plugin set contributes. */
const twoScopes = (query: string) => PaletteMessage.ScopesFound({ query, read: { scopes: [threadsScope, filesScope], rows: {}, error: '', failures: {} } })

/**
 * The fallbacks two plugins contribute (council 2026-12-14, Raycast's `Use "…" with…`): a draft in a new thread for any
 * dead query, and opening what the query spells as a path only when it looks like one.
 */
const contributedFallbacks: ReadonlyArray<PaletteFallback> = [
  {
    _tag: 'PaletteFallback',
    plugin: 'threads',
    id: 'threads.draft',
    rank: 10,
    when: 'noMatches',
    label: ['Draft new thread'],
    icon: 'plus',
    tone: 'thread',
    keywords: 'new thread draft compose write',
    command: 'page.thread.new',
    input: { draft: '{query}' },
  },
  {
    _tag: 'PaletteFallback',
    plugin: 'tools-core',
    id: 'tools-core.open-path',
    rank: 50,
    when: 'path',
    pattern: '[/\\\\~]|\\.[A-Za-z0-9]+$',
    label: ['Open {query}'],
    icon: 'file',
    tone: 'file',
    keywords: 'path file open',
    command: 'page.toolscore.files.open',
    input: { path: '{query}' },
  },
]

/** The files fallback, as tools-core declares it: it acts inside a thread. */
const threadFallback: PaletteFallback = {
  _tag: 'PaletteFallback',
  plugin: 'tools-core',
  id: 'tools-core.search-files',
  rank: 40,
  when: 'noMatches',
  label: ['Search files'],
  icon: 'search',
  tone: 'file',
  keywords: 'search files',
  needsThread: true,
  command: 'page.palette.open',
  input: { query: 'f:{query}' },
}

const nothingWithThreadFallback = () =>
  PaletteMessage.ScopesFound({
    query: '',
    read: { scopes: [threadsScope], rows: {}, error: '', failures: {}, fallbacks: [...contributedFallbacks, threadFallback] },
  })

const nothingScopesWithThreadFallback = (query: string) =>
  PaletteMessage.ScopesFound({
    query,
    read: { scopes: [threadsScope], rows: {}, error: '', failures: {}, fallbacks: [...contributedFallbacks, threadFallback] },
  })

/** A read that matched nothing, with the fallbacks the plugins on this page contribute. */
const nothing = (query: string) =>
  PaletteMessage.ScopesFound({ query, read: { scopes: [threadsScope], rows: {}, error: '', failures: {}, fallbacks: contributedFallbacks } })

const input = Locator.attr('id', 'palette-input')

/** The rows of a palette at rest, as its own view ranks them. */
const restingRows = () =>
  paletteRows(
    {
      prefilled: false,
      answered: true,
      query: '',
      active: '',
      scope: '',
      menu: false,
      scoped: { scopes: [], rows: {}, error: '', failures: {} },
      scopedQuery: '',
      tab: '',
      pageTitle: '',
      object: null,
      before: null,
      rowActions: null,
      loading: false,
      error: '',
      tools: [notesAdd],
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

/** A scene whose `tools.list` answered and whose query field took the focus: what a person sees after ⌘K. */
const opened = (seed: Partial<PaletteProps> = {}) =>
  Effect.gen(function* () {
    yield* loadShellActions
    yield* loadPaletteTools
    const s = yield* HtmlScene.make(PaletteNoDeps, props(seed))

    s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [notesAdd] }))
    s.resolve(ReadScopes, found(''))
    return s
  })

describe('the palette lists and runs', () => {
  it.effect('opens on the curated actions with its field focused, and asks tools.list once', () =>
    Effect.gen(function* () {
      yield* loadShellActions
      const s = yield* Story.make(PaletteNoDeps, props())
      s.expectHas(LoadTools)
        .expectHas(FocusInput)
        .resolve(FocusInput, PaletteMessage.Focused())
        .resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [notesAdd] }))
        .resolve(ReadScopes, found(''))
        .check(current => {
          const rows = paletteRows(current.model, context)
          assert.isAbove(rows.length, 0)
          assert.isTrue(
            rows.every(row => row.key.startsWith('action:')),
            'the resting palette lists actions only',
          )
        })
    }),
  )

  // A phone's row-actions sheet listed its actions under a focused query field, so the keyboard opened over the sheet
  // (dogfood 2026-12-05 d-phone #4): there the rows are the choices, and the field waits for a tap.
  it.effect('a phone sheet opens without focusing its query field', () =>
    Effect.gen(function* () {
      yield* loadShellActions
      const row = { kind: 'thread', id: 't1', label: 'Fix the tests' }
      const s = yield* Story.make(PaletteNoDeps, props({ object: row, objectOnly: true, sheet: true }))
      s.expectHas(LoadTools)
        .check(current =>
          assert.notInclude(
            current.pending.map(pending => pending.command.name),
            FocusInput.name,
          ),
        )
        .resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [notesAdd] }))
        .resolve(ReadScopes, found(''))
    }),
  )

  // A phone has no keyboard caps: its sheet carries Cancel and a tappable Actions for the highlighted row (S7).
  it.effect('a phone sheet carries its own bar: Cancel, and Actions for the highlighted row', () =>
    Effect.gen(function* () {
      const remove = pageRegistry.registerRowKind(threadRowKind)
      try {
        yield* loadShellActions
        yield* loadPaletteTools
        const s = yield* HtmlScene.make(PaletteNoDeps, props({ sheet: true }))
        s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [threadTool('threads.archive', 'Archive')] }))
          .resolve(ReadScopes, identifiedRows('idle'))
          .expect(Locator.attr('id', 'palette-cancel'))
          .toHaveText('Cancel')
          // The highlighted row is the recent thread, which stands for an object: its actions are a tap away.
          .expect(Locator.attr('id', 'palette-actions'))
          .toHaveText('Actions')
          .expect(Locator.attr('id', 'palette-footer'))
          .toExist()
      } finally {
        remove()
      }
    }),
  )

  it.effect('draws skeleton bars, and no Enter or Actions key, until this open’s scopes read answers', () =>
    Effect.gen(function* () {
      yield* loadShellActions
      const s = yield* HtmlScene.make(PaletteNoDeps, props())
      // Council r4: the resting list drew Commands alone for as long as the Recent objects took to arrive, which read as
      // "Recent is missing on desktop". The first frame is the loading strip and bars nothing can select.
      s.expect(Locator.attr('id', 'palette-skeletons')).toExist()
      s.expect(Locator.attr('data-value', 'action:thread.new')).toBeAbsent()
      s.expect(Locator.attr('id', 'palette-footer')).toHaveText('EscClose')
      s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [] }))
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.resolve(ReadScopes, found('', [{ target: 'th-1', label: 'Lead roadmap' }]))
      s.expect(Locator.attr('id', 'palette-skeletons')).toBeAbsent()
      s.expect(Locator.attr('data-value', 'action:thread.new')).toExist()
      s.expect(Locator.attr('id', 'palette-footer')).toHaveText(/Open/)
    }),
  )

  it.effect('a footer names only the ways out when the list has nothing to run', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(twoScopes(''))
      s.click(Locator.attr('id', 'palette-scope'))
      s.click(Locator.attr('data-value', 'scope-choice:tools-core.files')).resolve(HtmlCommand.Focus, { found: true })
      // An empty scope draws no row: Enter would run nothing, so the bar does not name it (council r4).
      s.expect(Locator.attr('id', 'palette-empty')).toExist()
      s.expect(Locator.attr('id', 'palette-footer')).toHaveText('EscClose')
    }),
  )

  it.effect('a phone sheet hides Actions when no row is selectable, rather than disabling it', () =>
    Effect.gen(function* () {
      yield* loadShellActions
      // A query nothing matches leaves the sheet with no row to act on (command rows would offer Actions).
      const query = 'zzz no match'
      const s = yield* HtmlScene.make(PaletteNoDeps, props({ sheet: true, query }))
      // A sheet runs no FocusInput, so the reads resolve without one.
      s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [] }))
      s.resolve(ReadScopes, PaletteMessage.ScopesFound({ query, read: { scopes: [], rows: {}, error: '', failures: {} } }))
      s.expect(Locator.attr('id', 'palette-cancel')).toHaveText('Cancel')
      s.expect(Locator.attr('id', 'palette-actions')).toBeAbsent()
      s.expect(Locator.attr('id', 'palette-footer')).toHaveText('Cancel')
    }),
  )

  it.effect('ArrowDown then Enter runs the second row as the shell action it stands for', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      const rows = restingRows()
      const second = rows[1]
      assert.isDefined(second)
      s.keydown(input, 'ArrowDown').resolve(RevealListRow, undefined)
      s.expect(Locator.attr('data-value', second?.key ?? '')).toHaveAttribute('aria-selected', 'true')
      s.keydown(input, 'Enter').emitted(PaletteEvents.Ran({ command: second?.command ?? { id: 'page.thread.new', input: {} } }))
    }),
  )

  it.effect('ArrowUp from the first row wraps to the last', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      const rows = restingRows()
      const last = rows[rows.length - 1]
      s.keydown(input, 'ArrowUp').resolve(RevealListRow, undefined)
      s.expect(Locator.attr('data-value', last?.key ?? '')).toHaveAttribute('aria-selected', 'true')
    }),
  )

  it.effect('a query reads the scopes once it rests, and Enter on a thread row opens it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.type(input, 'zzz release')
      s.expectExact(ReadScopes.make({ query: 'zzz release', threadId: 't1' }))
      // S6: a read in flight shows its strip over the list already read, never a sentence the keys could not act on.
      s.expect(Locator.attr('id', 'palette-loading')).toExist()
      s.expect(Locator.attr('id', 'palette-empty')).toBeAbsent()
      s.resolve(ReadScopes, found('zzz release', [{ target: 'th-9', label: 'Release notes' }]))
      s.expect(Locator.attr('data-value', 'scope:threads.threads:th-9')).toExist()
      // ⌘Enter opens a thread in a new tab from the thread list; Enter here opens it in place, so the row prints no key.
      s.expect(Locator.inside(Locator.attr('data-value', 'scope:threads.threads:th-9'), Locator.tag('kbd'))).toHaveCount(0)
      s.expect(Locator.inside(Locator.attr('data-value', 'scope:threads.threads:th-9'), Locator.attr('data-state'))).toHaveAttribute('data-state', 'working')
      s.keydown(input, 'Enter').emitted(PaletteEvents.Ran({ command: { id: 'page.thread.open', input: { threadId: 'th-9' } } }))
    }),
  )

  it.effect('opens on the recent threads; the scope chip lists one scope alone, and t: picks it with the rest typed', () =>
    Effect.gen(function* () {
      yield* loadShellActions
      const s = yield* HtmlScene.make(PaletteNoDeps, props())
      s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [] })).resolve(FocusInput, PaletteMessage.Focused())
      s.resolve(ReadScopes, found('', [{ target: 'th-1', label: 'Lead roadmap' }]))
      s.expect(Locator.attr('data-value', 'scope:threads.threads:th-1')).toExist()
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Everything')
      // The chip's menu is the one scope control (council 2026-12-14).
      s.click(Locator.attr('id', 'palette-scope'))
      s.expect(Locator.attr('id', 'palette-scope-menu')).toExist()
      s.expect(Locator.attr('data-value', 'scope-choice:threads.threads')).toHaveText('Threadst:')
      s.click(Locator.attr('data-value', 'scope-choice:threads.threads')).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Threads')
      s.expect(Locator.attr('id', 'palette-scope-menu')).toBeAbsent()
      s.expect(Locator.attr('data-value', 'action:thread.new')).toBeAbsent()
      // Backspace in the empty field goes back to Everything, as Raycast leaves a nested page.
      s.keydown(input, 'Backspace').resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Everything')
      s.type(input, 't')
      s.type(input, 't:')
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Threads')
      s.type(input, 'lead')
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Threads')
      s.expectExact(ReadScopes.make({ query: 'lead', threadId: 't1', tab: 'threads.threads' }))
      s.resolve(ReadScopes, found('lead', [{ target: 'th-1', label: 'Lead roadmap' }]))
      s.expect(Locator.attr('data-value', 'scope:threads.threads:th-1')).toExist()
    }),
  )

  it.effect('marks the characters a query matched, and prints a row’s key beside it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      const newThread = Locator.attr('data-value', 'action:thread.new')
      s.expect(Locator.inside(newThread, Locator.attr('aria-label', 'Shortcut G then N'))).toExist()
      s.expect(Locator.inside(newThread, Locator.tag('kbd'))).toHaveCount(2)
      // A query names whole words (palette-rows.ts ranks by them): "new" marks the three characters of the label's own word,
      // where a scattered "nth" no longer lists the row at all.
      s.type(input, 'new')
      s.resolve(ReadScopes, found('new'))
      s.expect(Locator.inside(newThread, Locator.tag('mark'))).toHaveCount(3)
    }),
  )

  it.effect('Tab asks the agent: a new thread with the query in its message box, as DSH’s Ask DSH; the button does the same', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.type(input, 'plan the palette')
      s.resolve(ReadScopes, found('plan the palette'))
      const asked = PaletteEvents.Ran({ command: { id: 'page.thread.new', input: { draft: 'plan the palette' } } })
      s.keydown(input, 'Tab').emitted(asked)
      s.click(Locator.attr('id', 'palette-ask')).emitted(asked)
    }),
  )

  it.effect('Change theme… opens its page instead of running, Enter runs a row there, and Backspace comes back', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      // Two ways in share one page (owner round 41): Change theme… and Appearance.
      s.click(Locator.attr('data-value', 'action:theme.choose:page:pick')).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Change theme…')
      s.expect(Locator.attr('data-value', 'action:thread.new')).toBeAbsent()
      s.type(input, 'dark')
      s.resolve(ReadScopes, found('dark'))
      s.keydown(input, 'Enter').emitted(PaletteEvents.Ran({ command: { id: 'page.theme.choose', input: { mode: 'dark' } } }))
      s.type(input, '')
      s.resolve(ReadScopes, found(''))
      s.keydown(input, 'Backspace').resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Everything')
      s.expect(Locator.attr('data-value', 'action:thread.new')).toExist()
    }),
  )

  it.effect('a query nothing matches lists the plugins’ fallbacks under one heading, the first selected, and Enter drafts', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.type(input, 'zzz')
      s.resolve(ReadScopes, nothing('zzz'))
      // One heading over the block, as Raycast's `Use "…" with…`: the rows say what they do, not what was typed again.
      s.expect(Locator.attr('id', 'palette-section-fallback')).toHaveText('Use "zzz" with…')
      s.expect(Locator.attr('data-value', 'fallback:threads:threads.draft')).toExist()
      s.expect(Locator.attr('data-value', 'fallback:threads:threads.draft')).toHaveAttribute('aria-selected', 'true')
      // A path row waits for a query that looks like a path.
      s.expect(Locator.attr('data-value', 'fallback:tools-core:tools-core.open-path')).toBeAbsent()
      // Enter drafts into a new thread's box and never sends.
      s.keydown(input, 'Enter').emitted(PaletteEvents.Ran({ command: { id: 'page.thread.new', input: { draft: 'zzz' } } }))
    }),
  )

  it.effect('a query that spells a path adds the plugin’s path fallback, last, and Enter opens it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.type(input, 'src/palette.ts')
      s.resolve(ReadScopes, nothing('src/palette.ts'))
      s.expect(Locator.attr('id', 'palette-section-fallback')).toHaveText('Use "src/palette.ts" with…')
      s.expect(Locator.attr('data-value', 'fallback:tools-core:tools-core.open-path')).toExist()
      s.keydown(input, 'ArrowDown').resolve(RevealListRow, undefined)
      s.keydown(input, 'Enter').emitted(PaletteEvents.Ran({ command: { id: 'page.toolscore.files.open', input: { path: 'src/palette.ts' } } }))
    }),
  )

  // Council r3 + lead: a fallback that acts inside a thread is not offered while none is focused, so no row leads to a
  // scope the palette itself hides (`tools-core.files` needs a thread).
  it.effect('a fallback that needs a thread waits for one, and appears with it', () =>
    Effect.gen(function* () {
      const threadless = yield* openedOn(nothingWithThreadFallback(), { context: { ...context, threadId: '' } })
      threadless.type(input, 'zzz')
      threadless.resolve(ReadScopes, nothingScopesWithThreadFallback('zzz'))
      threadless.expect(Locator.attr('data-value', 'fallback:threads:threads.draft')).toExist()
      threadless.expect(Locator.attr('data-value', 'fallback:tools-core:tools-core.search-files')).toBeAbsent()
    }),
  )

  it.effect('with a thread the same fallbacks are listed, the files one included', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(nothingWithThreadFallback())
      s.type(input, 'zzz')
      s.resolve(ReadScopes, nothingScopesWithThreadFallback('zzz'))
      s.expect(Locator.attr('data-value', 'fallback:threads:threads.draft')).toExist()
      s.expect(Locator.attr('data-value', 'fallback:tools-core:tools-core.search-files')).toExist()
    }),
  )

  it.effect('a pasted text does not wrap the no-match heading: the quoted query keeps both its ends', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      // The council r4 verdict: the middle goes, so the words at both ends still say what was pasted (the create row
      // clamps the same way, one helper for both).
      const pasted = `start-${'x'.repeat(48)}-finish`
      s.type(input, pasted)
      s.resolve(ReadScopes, nothing(pasted))
      s.expect(Locator.attr('id', 'palette-section-fallback')).toHaveText(`Use "${pasted.slice(0, 18)}…${pasted.slice(-18)}" with…`)
    }),
  )

  it.effect('Escape closes it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.keydown(input, 'Escape').emitted(PaletteEvents.Closed())
    }),
  )

  it.effect('a refusal the shell seeded shows as an alert until the person types', () =>
    Effect.gen(function* () {
      const s = yield* opened({ error: 'the run is already finished' })
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.expect(HtmlLocator.role('alert')).toHaveText('the run is already finished')
      s.type(input, 'new')
      s.expectExact(ReadScopes.make({ query: 'new', threadId: 't1' }))
      s.expect(Locator.attr('id', 'palette-error')).toHaveText('')
      s.resolve(ReadScopes, found('new'))
    }),
  )
})

/** What is known of a query while its scopes answer one by one: the Threads and Files tabs, `waiting` still being read. */
const partly = (
  query: string,
  waiting: ReadonlyArray<string>,
  rows: Record.ReadonlyRecord<string, ReadonlyArray<string>>,
  failures: Record.ReadonlyRecord<string, string> = {},
) =>
  PaletteMessage.ScopesFound({
    query,
    read: {
      scopes: [threadsScope, filesScope],
      rows: Record.map(rows, labels => labels.map(label => ({ target: label, label, detail: '', state: '' }))),
      error: '',
      failures,
      fallbacks: contributedFallbacks,
      waiting,
    },
  })

describe('the palette draws each scope as it answers', () => {
  const threads = threadsScope.id
  const files = filesScope.id
  const typed = (query: string) =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.type(input, query)
      s.next(ReadScopes, partly(query, [threads, files], {}))

      return s
    })

  it.effect('a scope that answered lists its rows while another is still being read, and the highlight stays on its row', () =>
    Effect.gen(function* () {
      const s = yield* typed('zzz')
      s.next(ReadScopes, partly('zzz', [threads], { [files]: ['a zzz file'] }))
      s.expect(Locator.attr('data-value', `scope:${files}:a zzz file`)).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('id', 'palette-loading')).toExist()
      // The late thread starts with the typed word, so it ranks above the file: the file moves down and stays chosen.
      s.resolve(ReadScopes, partly('zzz', [], { [files]: ['a zzz file'], [threads]: ['zzz'] })).resolve(RevealListRow, undefined)
      s.expect(Locator.attr('data-value', `scope:${threads}:zzz`)).toHaveAttribute('aria-selected', 'false')
      s.expect(Locator.attr('data-value', `scope:${files}:a zzz file`)).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('id', 'palette-loading')).toBeAbsent()
      s.keydown(input, 'Enter').emitted(PaletteEvents.Ran({ command: { id: 'page.composer.type', input: { text: ' @file:a zzz file ', append: true } } }))
    }),
  )

  it.effect('when the highlighted row is gone the first row takes over, and the list scrolls to it', () =>
    Effect.gen(function* () {
      const s = yield* typed('zzz')
      s.next(ReadScopes, partly('zzz', [threads], { [files]: ['zzz one', 'zzz two'] }))
      s.keydown(input, 'ArrowDown').resolve(RevealListRow, undefined)
      s.expect(Locator.attr('data-value', `scope:${files}:zzz two`)).toHaveAttribute('aria-selected', 'true')
      s.resolve(ReadScopes, partly('zzz', [], { [files]: ['zzz one'], [threads]: [] }))
      s.expectExact(RevealListRow.make({ id: `palette-row-scope:${files}:zzz one` }))
      s.resolve(RevealListRow, undefined)
      s.expect(Locator.attr('data-value', `scope:${files}:zzz one`)).toHaveAttribute('aria-selected', 'true')
    }),
  )

  it.effect('a command highlighted before any scope answered stays highlighted when a better match arrives', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.type(input, 'new thr')
      s.expect(Locator.attr('data-value', 'action:thread.new')).toHaveAttribute('aria-selected', 'true')
      // The thread carries both typed words whole, so it ranks above the command.
      s.resolve(ReadScopes, partly('new thr', [], { [threads]: ['new thr'], [files]: [] })).resolve(RevealListRow, undefined)
      s.expect(Locator.attr('data-value', `scope:${threads}:new thr`)).toHaveAttribute('aria-selected', 'false')
      s.expect(Locator.attr('data-value', 'action:thread.new')).toHaveAttribute('aria-selected', 'true')
      s.keydown(input, 'Enter').emitted(PaletteEvents.Ran({ command: { id: 'page.thread.new', input: {} } }))
    }),
  )

  const creating = (query: string, waiting: ReadonlyArray<string>, rows: Record.ReadonlyRecord<string, ReadonlyArray<string>>) =>
    PaletteMessage.ScopesFound({
      query,
      read: {
        scopes: [threadsScope, { ...captureScope, prefix: 'b' }],
        rows: Record.map(rows, labels => labels.map(label => ({ target: label, label, detail: '', state: '' }))),
        error: '',
        failures: {},
        waiting,
      },
    })
  const create = Locator.attr('data-value', `capture:${captureScope.id}`)

  it.effect('Everything offers to create only once every scope answered', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.type(input, 'zzz')
      s.next(ReadScopes, creating('zzz', [captureScope.id], { [threads]: ['a zzz thread'] }))
      s.expect(create).toBeAbsent()
      s.resolve(ReadScopes, creating('zzz', [], { [threads]: ['a zzz thread'], [captureScope.id]: [] }))
      s.expect(create).toExist()
    }),
  )

  it.effect('a tab read alone offers to create only once it answered', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(creating('', [], {}))
      s.type(input, 'b:zzz')
      s.expect(create).toBeAbsent()
      s.resolve(ReadScopes, creating('zzz', [], { [captureScope.id]: ['a zzz item'] }))
      s.expect(Locator.attr('data-value', `scope:${captureScope.id}:a zzz item`)).toHaveAttribute('aria-selected', 'true')
      s.expect(create).toExist()
    }),
  )

  it.effect('nothing is called unmatched before every scope answered', () =>
    Effect.gen(function* () {
      const s = yield* typed('zzz')
      s.next(ReadScopes, partly('zzz', [files], { [threads]: [] }))
      s.expect(Locator.attr('id', 'palette-loading')).toExist()
      s.expect(Locator.attr('id', 'palette-empty')).toBeAbsent()
      s.expect(Locator.attr('data-value', 'fallback:threads:threads.draft')).toBeAbsent()
      s.resolve(ReadScopes, partly('zzz', [], { [threads]: [], [files]: [] }))
      s.expect(Locator.attr('data-value', 'fallback:threads:threads.draft')).toExist()
    }),
  )

  it.effect('an answer to words no longer typed lists nothing and does not end the search', () =>
    Effect.gen(function* () {
      const s = yield* typed('zzz')
      s.type(input, 'zzzz')
      s.next(ReadScopes, partly('zzz', [], { [threads]: ['zzz'], [files]: [] }))
      s.expect(Locator.attr('data-value', `scope:${threads}:zzz`)).toBeAbsent()
      s.expect(Locator.attr('id', 'palette-loading')).toExist()
      s.resolve(ReadScopes, partly('zzzz', [], { [threads]: ['zzzz'], [files]: [] }))
      s.expect(Locator.attr('data-value', `scope:${threads}:zzzz`)).toExist()
    }),
  )

  it.effect('back from a tab read alone, Everything keeps its rows and reads the other scopes', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.type(input, 't:zzz')
      s.expectExact(ReadScopes.make({ query: 'zzz', threadId: 't1', tab: threads }))
      s.resolve(ReadScopes, partly('zzz', [], { [threads]: ['zzz'] }))
      s.click(Locator.attr('id', 'palette-scope'))
      s.click(Locator.attr('data-value', 'scope-choice:')).resolve(HtmlCommand.Focus, { found: true })
      s.expectExact(ReadScopes.make({ query: 'zzz', threadId: 't1' }))
      s.next(ReadScopes, partly('zzz', [threads, files], {}))
      s.expect(Locator.attr('data-value', `scope:${threads}:zzz`)).toExist()
      s.resolve(ReadScopes, partly('zzz', [], { [threads]: ['zzz'], [files]: ['b zzz'] }))
      s.expect(Locator.attr('data-value', `scope:${files}:b zzz`)).toExist()
    }),
  )

  it.effect('a scope that failed says so while the others are still being read', () =>
    Effect.gen(function* () {
      const s = yield* typed('zzz')
      s.next(ReadScopes, partly('zzz', [threads], { [files]: [] }, { Files: 'the kernel is not answering' }))
      s.expect(Locator.text('Could not read Files')).toExist()
      s.resolve(ReadScopes, partly('zzz', [], { [files]: [], [threads]: ['zzz'] }, { Files: 'the kernel is not answering' }))
      s.expect(Locator.attr('data-value', `scope:${threads}:zzz`)).toExist()
    }),
  )
})

/** An opened palette whose first scopes read answered `read`. */
const openedOn = (read: PaletteMessage, seed: Partial<PaletteProps> = {}) =>
  Effect.gen(function* () {
    yield* loadShellActions
    const s = yield* HtmlScene.make(PaletteNoDeps, props(seed))

    s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [] })).resolve(FocusInput, PaletteMessage.Focused())
    s.resolve(ReadScopes, read)
    return s
  })

describe("the palette's row anatomy, from the identity each contributor declares", () => {
  it.effect('draws a row’s glyph plate in its scope’s tone, its noun at the right edge, and no mark for an idle row', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(identifiedRows('idle'))
      const row = Locator.attr('data-value', 'scope:threads.threads:th-1')
      s.expect(Locator.inside(row, Locator.attr('data-tone', 'thread'))).toExist()
      s.expect(Locator.inside(row, Locator.attr('data-kind', 'Thread'))).toHaveText('Thread')
      s.expect(Locator.inside(row, Locator.attr('data-state'))).toHaveCount(0)
      // The command rows beside it stay neutral: a verb has no identity.
      s.expect(Locator.inside(Locator.attr('data-value', 'action:thread.new'), Locator.attr('data-tone', 'neutral'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-value', 'action:thread.new'), Locator.attr('data-kind', 'Command'))).toHaveText('Command')
    }),
  )

  it.effect('marks only a row that is not idle: a working thread draws its ring, a waiting one its diamond', () =>
    Effect.gen(function* () {
      const working = yield* openedOn(identifiedRows('working'))
      working.expect(Locator.inside(Locator.attr('data-value', 'scope:threads.threads:th-1'), Locator.attr('data-state', 'working'))).toExist()
      const waiting = yield* openedOn(identifiedRows('waiting'))
      waiting.expect(Locator.inside(Locator.attr('data-value', 'scope:threads.threads:th-1'), Locator.attr('data-state', 'waiting'))).toExist()
    }),
  )

  it.effect("names each row's kind in the ordinary list, and omits the column on a scoped list that says it once", () =>
    Effect.gen(function* () {
      const s = yield* openedOn(identifiedRows('idle'))
      s.expect(Locator.attr('data-kind', 'Thread')).toHaveCount(1)
      s.click(Locator.attr('id', 'palette-scope'))
      s.click(Locator.attr('data-value', 'scope-choice:threads.threads')).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('data-value', 'scope:threads.threads:th-1')).toExist()
      // Council r4 / decision item 4: the scoped list's rows are all one kind, which the chip already names, so the
      // column goes rather than repeating "Thread" down the panel.
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Threads')
      s.expect(Locator.attr('data-kind', 'Thread')).toHaveCount(0)
    }),
  )
  it.effect('draws each command with its own neutral glyph, and a scope that names none keeps the generic one', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      // Council 2026-12-14: New thread is a pen, a theme row a palette; the ⌘ glyph is only the fallback.
      s.expect(Locator.inside(Locator.attr('data-value', 'action:thread.new'), Locator.attr('data-icon', 'pen'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-value', 'action:theme.choose:page:pick'), Locator.attr('data-icon', 'palette'))).toExist()
      const unnamed = yield* openedOn(
        PaletteMessage.ScopesFound({
          query: '',
          read: {
            scopes: [threadsScope],
            rows: { [threadsScope.id]: [{ target: 'th-1', label: 'Lead roadmap', detail: '', state: 'idle' }] },
            error: '',
            failures: {},
          },
        }),
      )
      unnamed.expect(Locator.inside(Locator.attr('data-value', 'scope:threads.threads:th-1'), Locator.attr('data-icon', 'command'))).toExist()
    }),
  )

  it.effect('keeps a slot for the chevron, so the kind column never shifts for a row that opens a page', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(FocusInput, PaletteMessage.Focused())
      s.expect(Locator.inside(Locator.attr('data-value', 'action:thread.new'), Locator.attr('data-chevron', 'none'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-value', 'action:theme.choose:page:pick'), Locator.attr('data-chevron', 'page'))).toExist()
    }),
  )

  it.effect('marks the word a query names, not letters scattered around it (council 2026-12-14)', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(
        PaletteMessage.ScopesFound({
          query: 'palette',
          read: {
            scopes: [identified],
            rows: { [identified.id]: [{ target: 'th-1', label: 'Plan the palette redesign', detail: 'dev/notrecode · 1m', state: 'idle' }] },
            error: '',
            failures: {},
          },
        }),
      )
      s.type(input, 'palette')
      // The theme page's rows are a query-driven read like any command's: this open asked for it, so settle it.
      s.resolve(ReadRows, PaletteMessage.RowsRead({ name: 'theme.choose', answer: [] }))
      // The thread ranks above the command row the highlight was on, so the list scrolls to keep that row in view.
      s.resolve(
        ReadScopes,
        PaletteMessage.ScopesFound({
          query: 'palette',
          read: {
            scopes: [identified],
            rows: { [identified.id]: [{ target: 'th-1', label: 'Plan the palette redesign', detail: 'dev/notrecode · 1m', state: 'idle' }] },
            error: '',
            failures: {},
          },
        }),
      ).resolve(RevealListRow, undefined)
      const row = Locator.attr('data-value', 'scope:threads.threads:th-1')
      // Seven marks, one per letter of the word, and no scatter beyond it.
      s.expect(Locator.inside(row, Locator.tag('mark'))).toHaveCount(7)
    }),
  )
})

const threadTool = (operation: string, title: string): PaletteTool => ({
  operation,
  kind: 'mutation',
  title,
  description: `${title}. Runs only when the user asked.`,
  readOnly: false,
  destructive: false,
  inputSchema: { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] },
  outputSchema: {},
})

describe("the palette's action bar and a row's actions page", () => {
  it.effect('⌘K on a thread row opens its kind’s curated actions with the row’s id, and Back returns to the row', () =>
    Effect.gen(function* () {
      const remove = pageRegistry.registerRowKind(threadRowKind)
      try {
        yield* loadShellActions
        yield* loadPaletteTools
        const s = yield* HtmlScene.make(PaletteNoDeps, props())
        s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [threadTool('threads.archive', 'Archive'), threadTool('threads.fork', 'Fork')] }))
          .resolve(FocusInput, PaletteMessage.Focused())
          .resolve(ReadScopes, identifiedRows('idle'))
        // The footer names what Enter does and, since this row stands for an object, its actions on ⌘K.
        s.expect(Locator.attr('id', 'palette-footer'))
          .toHaveText(/Open/)
          .expect(Locator.attr('id', 'palette-footer'))
          .toHaveText(/Actions/)
        s.keydown(input, 'k', { meta: true })
        s.expect(Locator.attr('id', 'palette-object')).toExist()
        s.expect(Locator.attr('id', 'palette-object')).toHaveText('‹Lead roadmapThread')
        s.expect(Locator.attr('data-value', 'object:threads.archive')).toExist()
        s.expect(Locator.attr('data-value', 'object:threads.fork')).toExist()
        // Escape is Back: the row it came from is highlighted again, under Everything.
        s.resolve(ReadScopes, identifiedRows('idle'))
        s.keydown(input, 'Escape').resolve(HtmlCommand.Focus, { found: true })
        s.resolve(ReadScopes, identifiedRows('idle'))
        s.expect(Locator.attr('id', 'palette-object')).toBeAbsent()
        s.expect(Locator.attr('data-value', 'scope:threads.threads:th-1')).toHaveAttribute('aria-selected', 'true')
        s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Everything')
      } finally {
        remove()
      }
    }),
  )

  it.effect("a thread's actions page offers Archive or Unarchive by its state, the archived one last under a hairline", () =>
    Effect.gen(function* () {
      const remove = pageRegistry.registerRowKind(threadRowKind)
      try {
        yield* loadShellActions
        yield* loadPaletteTools
        const tools = [threadTool('threads.archive', 'Archive'), threadTool('threads.unarchive', 'Unarchive'), threadTool('threads.fork', 'Fork')]
        // The scope's `archived` template filled: the row's object sits in the kind's archived state.
        const rows = (archived: boolean) =>
          PaletteMessage.ScopesFound({
            query: '',
            read: {
              scopes: [identified],
              rows: { [identified.id]: [{ target: 'th-1', label: 'Lead roadmap', detail: 'dev/notrecode · 1m', state: 'idle', archived }] },
              error: '',
              failures: {},
            },
          })
        const open = (archived: boolean) =>
          Effect.gen(function* () {
            const s = yield* HtmlScene.make(PaletteNoDeps, props())
            s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools })).resolve(FocusInput, PaletteMessage.Focused()).resolve(ReadScopes, rows(archived))
            s.keydown(input, 'k', { meta: true }).resolve(ReadScopes, rows(archived))

            return s
          })
        // An open thread offers Archive only, at the bottom of the page, in the danger ink, under a hairline.
        const active = yield* open(false)
        active
          .expect(Locator.attr('data-value', 'object:threads.unarchive'))
          .toBeAbsent()
          .expect(Locator.attr('data-value', 'object:threads.archive'))
          .toHaveAttribute('data-danger', 'true')
          .expect(Locator.attr('data-divider', 'true'))
          .toHaveCount(1)
        // An archived thread offers the way back, never a second Archive.
        const archived = yield* open(true)
        archived
          .expect(Locator.attr('data-value', 'object:threads.unarchive'))
          .toExist()
          .expect(Locator.attr('data-value', 'object:threads.archive'))
          .toBeAbsent()
      } finally {
        remove()
      }
    }),
  )

  it.effect('a failed read draws no "Use … with…" heading, and offers no fallback for the scope that failed', () =>
    Effect.gen(function* () {
      // The council typed a query while one scope's read failed: the block promised what the text could be used with,
      // and offered the failed scope's own create row, over a search that never ran (council r4).
      const s = yield* openedOn(
        PaletteMessage.ScopesFound({
          query: '',
          read: { scopes: [captureScope], rows: {}, error: '', failures: { Backlog: 'the kernel is not answering' } },
        }),
      )
      s.type(input, 'zzz')
      s.resolve(
        ReadScopes,
        PaletteMessage.ScopesFound({
          query: 'zzz',
          read: { scopes: [captureScope], rows: {}, error: '', failures: { Backlog: 'the kernel is not answering' }, fallbacks: contributedFallbacks },
        }),
      )
      s.expect(Locator.attr('id', 'palette-section-fallback')).toHaveText('Not searched')
      s.expect(Locator.attr('data-value', 'capture:backlog.items')).toBeAbsent()
      // The plugins that could be read still offer their row: a failed scope costs its own rows, never the others'.
      s.expect(Locator.attr('data-value', 'fallback:threads:threads.draft')).toExist()
    }),
  )

  it.effect('a scope whose read failed lists its own Retry, never a shorter list that reads as zero results', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(
        PaletteMessage.ScopesFound({
          query: '',
          read: { scopes: [threadsScope], rows: {}, error: '', failures: { Threads: 'the kernel is not answering' } },
        }),
      )
      s.expect(Locator.attr('id', 'palette-failures')).toExist()
      s.expect(Locator.text('Could not read Threads')).toExist()
      // One row, one Retry (council r3), and the arrow keys reach it.
      s.expect(Locator.attr('id', 'palette-retry')).toHaveText('Retry')
      s.expect(Locator.attr('id', 'palette-retry')).toHaveAttribute('tabindex', '0')
      s.click(Locator.attr('id', 'palette-retry'))
      s.expectExact(ReadScopes.make({ query: '', threadId: 't1' }))
      s.resolve(ReadScopes, PaletteMessage.ScopesFound({ query: '', read: { scopes: [threadsScope], rows: {}, error: '', failures: {} } }))
    }),
  )
})

describe("the palette's one scope control, from the scopes plugins contribute", () => {
  it.effect('the chip names the list, and its menu offers every scope with its own prefix', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(twoScopes(''))
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Everything')
      s.click(Locator.attr('id', 'palette-scope'))
      s.expect(Locator.attr('data-value', 'scope-choice:threads.threads')).toHaveText('Threadst:')
      s.expect(Locator.attr('data-value', 'scope-choice:tools-core.files')).toHaveText('Filesf:')
      s.expect(Locator.attr('data-value', 'scope-choice:>')).toHaveText('Commands>')
      s.click(Locator.attr('data-value', 'scope-choice:>')).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Commands')
    }),
  )

  it.effect('Alt+↓ walks the scopes from the keys alone, and a typed prefix picks its scope without the menu', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(twoScopes(''))
      s.keydown(input, 'ArrowDown', { alt: true }).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Threads')
      s.keydown(input, 'ArrowDown', { alt: true }).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Files')
      s.keydown(input, 'ArrowUp', { alt: true }).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Threads')
      s.type(input, 'f:')
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Files')
      s.expect(input).toHaveValue('')
      s.resolve(ReadScopes, twoScopes(''))
    }),
  )

  it.effect('a prefix seeded before the first read picks its scope once the scopes are known', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(found('t:'), { query: 't:' })
      s.expect(Locator.attr('id', 'palette-scope')).toHaveText('Threads')
      s.expect(input).toHaveValue('')
      s.resolve(ReadScopes, found(''))
    }),
  )
})

describe("the palette's generated forms", () => {
  it.effect('a tool row asks the shell for page.palette.tool, whose form is what opens; a required field left empty is refused next to it', () =>
    Effect.gen(function* () {
      const listed = yield* opened()
      listed.resolve(FocusInput, PaletteMessage.Focused())
      // Operation forms live under `>` (owner round 28 #14): Everything only points there.
      listed.type(input, '>notes add')
      listed.resolve(ReadScopes, found('notes add'))
      listed
        .click(Locator.attr('data-value', 'tool:notes.add'))
        .emitted(PaletteEvents.Ran({ command: { id: 'page.palette.tool', input: { operation: 'notes.add' } } }))
      // The shell runs that command, seeds the palette on the operation, and the form opens on the seed.
      const s = yield* opened({ tool: 'notes.add' })
      s.expect(Locator.attr('data-operation', 'notes.add')).toExist()
      s.mounted(FocusFirstField)
      s.submit(Locator.attr('id', 'tool-form'))
      s.expect(HtmlLocator.role('alert')).toHaveText('Fill in Text.')
      s.type(Locator.attr('id', 'tool-field-text'), 'hello')
      s.submit(Locator.attr('id', 'tool-form'))
      s.expectExact(RunTool.make({ operation: 'notes.add', input: { text: 'hello' } }))
      s.expect(Locator.attr('id', 'tool-run')).toBeDisabled()
      s.resolve(RunTool, PaletteMessage.ToolAnswered({ result: { operation: 'notes.add', lines: [{ status: false, text: 'n1' }], columns: [], rows: [] } }))
      // The answer hands the focus back to Run, which was disabled while it ran.
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'tool-result')).toHaveText('n1')
      s.click(Locator.attr('id', 'tool-back'))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'palette-list')).toExist()
    }),
  )

  it.effect('a command seeds the form of one operation, and a transport refusal names the command that can run it', () =>
    Effect.gen(function* () {
      const s = yield* opened({ tool: 'notes.add' })
      s.expect(Locator.attr('data-operation', 'notes.add')).toExist()
      s.mounted(FocusFirstField)
      s.type(Locator.attr('id', 'tool-field-text'), 'hello')
      s.submit(Locator.attr('id', 'tool-form'))
      s.expectExact(RunTool.make({ operation: 'notes.add', input: { text: 'hello' } }))
      const { failureOf } = yield* loadPaletteTools
      const refusal = failureOf(new OperationDenied({ operationId: 'notes.add', by: 'transport', reason: 'not exposed' }))
      s.resolve(RunTool, PaletteMessage.ToolFailed({ message: refusal }))
      // The answer hands the focus back to Run, which was disabled while it ran.
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(HtmlLocator.role('alert')).toHaveText(
        "notes.add — this browser session may not run it. Run `notre tool notes.add '<json>'` on the host, supplying the tool input.",
      )
      s.expect(Locator.attr('id', 'palette-error')).toHaveText('')
    }),
  )

  // Owner round 22 (r22-img3, r22-img4): Raycast's arguments and VS Code's quick input. A form of three fields or fewer
  // asks one at a time, Enter moving on and Escape coming back; an id is picked from the list that names it, the focused
  // thread first; a description draws its code as code; and the call's answer shows under it.
  it.effect('a short form asks one field at a time: a picked thread, then the text; Enter moves on, Escape comes back', () =>
    Effect.gen(function* () {
      const complete: PaletteTool = {
        operation: 'goals.complete',
        kind: 'mutation',
        title: 'Complete a goal',
        description: 'Marks the goal complete. Runs only when the user asked.',
        readOnly: false,
        destructive: false,
        inputSchema: {
          type: 'object',
          required: ['evidence'],
          properties: {
            threadId: { type: 'string', description: 'Defaults to the calling thread.' },
            evidence: { type: 'string', description: 'Concrete `evidence` that every requirement is met.' },
          },
        },
        outputSchema: {},
        complete: { threadId: { list: 'threads.list', rows: 'threads', label: 'title' } },
      }
      yield* loadShellActions
      yield* loadPaletteTools
      const s = yield* HtmlScene.make(PaletteNoDeps, props({ tool: 'goals.complete' }))
      s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [notesAdd, complete] }))
      s.resolve(ReadScopes, found(''))
      s.resolve(
        ReadPicks,
        PaletteMessage.PicksRead({
          field: 'threadId',
          options: [
            { value: 't1', label: 'Fix the login' },
            { value: 't2', label: 'Ship the docs' },
          ],
        }),
      )
      const field = (name: string) => Locator.attr('data-tool-field', name)
      // Each step mounts its own field, which takes the focus.
      s.mounted(FocusFirstField)
      s.expect(Locator.attr('id', 'tool-step')).toHaveText('1/2')
      s.expect(field('threadId')).toExist()
      s.expect(field('evidence')).toBeAbsent()
      s.expect(field('threadId')).toHaveText(/^Thread/u)
      s.submit(Locator.attr('id', 'tool-form'))
      s.mounted(FocusFirstField)
      s.expect(Locator.attr('id', 'tool-step')).toHaveText('2/2')
      s.expect(field('evidence')).toHaveText(/Concrete evidence that every requirement is met\./u)
      s.expect(Locator.text('`evidence`')).toBeAbsent()
      s.keydown(Locator.attr('id', 'tool-form'), 'Escape')
      s.mounted(FocusFirstField)
      s.expect(Locator.attr('id', 'tool-step')).toHaveText('1/2')
      s.submit(Locator.attr('id', 'tool-form'))
      s.mounted(FocusFirstField)
      s.type(Locator.attr('id', 'tool-field-evidence'), 'all checks green')
      s.submit(Locator.attr('id', 'tool-form'))
      s.expectExact(RunTool.make({ operation: 'goals.complete', input: { threadId: 't1', evidence: 'all checks green' } }))
      s.resolve(
        RunTool,
        PaletteMessage.ToolAnswered({ result: { operation: 'goals.complete', lines: [{ status: false, text: 'goal done' }], columns: [], rows: [] } }),
      )
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'tool-result')).toHaveText('goal done')
    }),
  )
})
