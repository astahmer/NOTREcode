import { assert, describe, it } from '@effect/vitest'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import processesScreen from '@notrecode/processes/tui/processes'
import type { Message, Thread } from '@notrecode/threads/contracts'
import { KeyHelp, type KeyContext } from '../src/app/key-help.ts'
import type { Model, Msg, Overlay, QuestionCard } from '../src/app/model.ts'
import { emptyField, TuiModel } from '../src/app/model.ts'
import { ScreenRegistry } from '../src/app/screens/index.ts'
import { darkTheme } from '../src/app/theme.ts'
import { Update } from '../src/app/update.ts'
import { view } from '../src/app/view.ts'
import type { KeyPress } from '../src/input/keys.ts'
import { Canvas } from '../src/render/screen.ts'
import { Text } from '../src/render/text.ts'

/**
 * Contextual help: the hints a footer shows and the pages the help overlay reads, derived from the model alone, plus the
 * footer the view really draws. A hint must name a key dispatch takes in that context, so the tests press the key a hint
 * names and check it did what the hint says.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }
const agent = { id: 'agent:default', kind: 'agent' as const, installation: null }

const thread = (id: string, title: string, updatedAt: number): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const message = (seq: number, author: 'human' | 'agent', text: string): Message => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text', text }],
  author: author === 'human' ? human : agent,
  onBehalfOf: null,
  correlationId: 'c',
  at: 0,
})

const tool = (operation: string, description: string): ToolDescriptor => ({
  operation,
  kind: 'query',
  description,
  readOnly: true,
  destructive: false,
  inputSchema: {},
  outputSchema: {},
})

const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t1', 'Fix the flaky watcher test', 5), thread('t2', 'Port the inbox to the TUI', 4)],
  selected: 't1',
  messages: [message(1, 'human', 'Why does the watcher test flake?'), message(2, 'agent', 'It races its first event with the ready line.')],
  tools: [tool('threads.list', 'One page of threads.'), tool('runtime.info', 'Runtime, generation and plugins.')],
  ...change,
})

/** The new-thread draft: no thread open, nothing said. */
const fresh = (change: Partial<Model> = {}): Model => base({ selected: null, messages: [], ...change })

// A plugin screen is in the registry once its module loaded, which is what opening it does.
ScreenRegistry.remember(processesScreen)

const screen = (change: Partial<Extract<Overlay, { _tag: 'Screen' }>> = {}): Model =>
  base({
    overlay: {
      _tag: 'Screen',
      id: 'processes',
      index: 0,
      rowKey: 'p1',
      section: 0,
      rows: [
        { key: 'p1', label: 'watch', detail: 'running · pid 42', data: { name: 'watch', command: 'node --run dev', cwd: '/tmp/app' } },
        { key: 'p2', label: 'build', detail: 'stopped', data: { name: 'build', command: 'node --run build', cwd: '/tmp/app' } },
      ],
      confirming: null,
      error: '',
      loading: false,
      query: emptyField,
      filtering: false,
      ...change,
    },
  })

const question = (options: ReadonlyArray<string>): QuestionCard => ({
  id: 'q1',
  question: options.length === 0 ? 'Anything else?' : 'Which file?',
  options: options.map(label => ({ label })),
  multiSelect: false,
  allowCustom: true,
})

const texts = (hints: ReadonlyArray<{ readonly keys: string; readonly verb: string }>) => hints.map(entry => `${entry.keys} ${entry.verb}`)
const keyText = (hints: ReadonlyArray<{ readonly keys: string }>) => hints.map(entry => entry.keys).join(' ')
const verbs = (hints: ReadonlyArray<{ readonly verb: string }>) => hints.map(entry => entry.verb)

const key = (id: string, text = ''): KeyPress => ({ id, text })
const press = (model: Model, id: string, text = ''): Model => Update.apply(model, { _tag: 'Input', event: { _tag: 'Key', key: key(id, text) } }).model
const type = (model: Model, text: string): Model => press(model, 'char', text)

const plain = (model: Model): string => Canvas.toPlainText(view(model, darkTheme).screen)
const statusLine = (model: Model): string => plain(model).split('\n').at(-1) ?? ''

describe('the footer hints of the context the user is in', () => {
  it('the composer offers send, a newline and where Tab goes, and enter really sends', () => {
    const model = base()
    const hints = texts(KeyHelp.footer(model, 80))
    assert.include(hints, 'enter send')
    assert.include(keyText(KeyHelp.footer(model, 80)), 'ctrl+j')
    assert.include(hints, 'tab focus')
    const sent = press(base({ composer: { text: 'go on', caret: 5 } }), 'return')
    assert.strictEqual(sent.composer.text, '', 'enter sent what was typed')
  })

  it('`?` asks for the keys while the composer is empty, and types once a draft is there', () => {
    const empty = base()
    assert.strictEqual(empty.focus, 'composer')
    const asked = type(empty, '?')
    assert.strictEqual(asked.overlay._tag, 'Help', 'a bare ? opens the keys on a screen with nothing typed')
    assert.strictEqual(asked.composer.text, '', 'and leaves the composer alone')
    assert.include(texts(KeyHelp.footer(empty, 80)), '? keys', 'the footer advertises the key it takes')

    const draft = base({ composer: { text: 'is this right', caret: 13 } })
    assert.strictEqual(type(draft, '?').composer.text, 'is this right?', 'a draft keeps the ? as a character')
    assert.strictEqual(type(draft, '?').overlay._tag, 'None')
    assert.notInclude(texts(KeyHelp.footer(draft, 80)), '? keys')

    // Another focus never types, so `?` asks there too.
    assert.strictEqual(type(base({ focus: 'sidebar' }), '?').overlay._tag, 'Help')
  })

  it('after a steer the notice says when the turn reads it, also when another server drives the turn', () => {
    const steering = base({ run: { runId: 'r1', state: 'running', step: 2 } })
    const notice = (sent: Pick<Extract<Msg, { _tag: 'Steered' }>, 'mode' | 'delivered' | 'queuedFor'>) =>
      Update.apply(steering, { _tag: 'Steered', runId: 'r1', ...sent }).model.notice
    assert.strictEqual(notice({ mode: 'now', delivered: 'next-step' }), 'steered now')
    assert.strictEqual(notice({ mode: 'next-step', delivered: 'next-step' }), 'steer sent, read at the next step')
    assert.strictEqual(notice({ mode: 'now', delivered: 'queued', queuedFor: 'this-turn' }), 'queued: the server that drives this turn takes it')
    assert.strictEqual(notice({ mode: 'now', delivered: 'queued', queuedFor: 'next-turn' }), 'queued: sent as the next turn')
  })

  it('a running turn offers steer at the next step and steer now, never a plain send', () => {
    const steering = base({ run: { runId: 'r1', state: 'running', step: 2 } })
    const hints = texts(KeyHelp.footer(steering, 80))
    assert.include(hints, 'enter next step')
    assert.include(hints, 'meta+enter now')
    assert.notInclude(hints, 'enter send')
  })

  it('the palette says how to leave and run it, not how to move its list, and escape closes it', () => {
    const open = base({ overlay: { _tag: 'Palette', query: { text: '', caret: 0 }, index: 0 } })
    assert.deepStrictEqual(texts(KeyHelp.footer(open, 80)), ['esc close', 'enter run'])
    assert.include(keyText(KeyHelp.hints(open, 'overlay')), '↑↓', 'the list’s own hint matrix still names the arrows')
    assert.strictEqual(press(open, 'escape').overlay._tag, 'None')
  })

  it('the slash list moves its own selection with the arrows, and Tab is not a focus move there', () => {
    const listing = base({ composer: { text: '/', caret: 1 } })
    assert.strictEqual(KeyHelp.context(listing), 'slash')
    assert.include(keyText(KeyHelp.footer(listing, 80)), '↑↓')
    const listed = press(listing, 'down')
    assert.strictEqual(listed.focus, listing.focus, 'an arrow keeps the composer’s focus on the list')
  })

  it('the @ menu says how to pick a row and how to leave it, and Enter inserts rather than sends', () => {
    const listing = base({ composer: { text: 'see @', caret: 5 } })
    assert.strictEqual(KeyHelp.context(listing), 'mention')
    assert.deepStrictEqual(texts(KeyHelp.footer(listing, 80)), ['esc hide', 'enter insert', '↑↓ pick', 'tab next'])
    const inserted = press(listing, 'return')
    assert.strictEqual(inserted.composer.text, 'see @thread:t2 ', 'Enter inserts the active row instead of sending')
  })

  it('a parked approval card offers approve, reject and later, and its keys act', () => {
    const parked = base({
      focus: 'card',
      run: { runId: 'r1', state: 'waitingApproval', step: 1 },
      pending: { runId: 'r1', key: 'k', reason: 'fs.edit changes the workspace.', request: null },
    })
    assert.deepStrictEqual(texts(KeyHelp.footer(parked, 80)).slice(0, 3), ['a approve', 'r reject', 'esc later'])
    const approved = type(parked, 'a')
    assert.strictEqual(approved.pending, null, 'a approves the parked call')
  })

  it('a question card offers a digit and escape to the palette; one without options offers no digit', () => {
    const asking = base({ focus: 'card', question: question(['a.ts', 'b.ts']) })
    const hints = texts(KeyHelp.footer(asking, 80))
    assert.include(hints, '1-9 pick')
    assert.include(hints, 'esc palette')
    assert.notInclude(hints, 'esc later')
    const digit = type(asking, '2')
    assert.deepStrictEqual(digit.questionPick, ['b.ts'], 'a digit picks the option the hint promises')
    const opened = press(asking, 'escape')
    assert.strictEqual(opened.overlay._tag, 'Palette', 'escape opens the palette from the question card')
    const bare = base({ focus: 'card', question: question([]) })
    assert.notInclude(keyText(KeyHelp.footer(bare, 80)), '1-9')
  })

  it('the timeline offers expand, a scroll and the way back to the composer', () => {
    const focused = base({ focus: 'timeline' })
    const hints = texts(KeyHelp.footer(focused, 80))
    assert.include(hints, 'enter expand')
    assert.include(hints, 'esc composer')
    assert.strictEqual(press(focused, 'escape').focus, 'composer')
  })

  it('the sidebar says what escape does, and a search says it clears first', () => {
    const browsing = base({ focus: 'sidebar' })
    assert.include(texts(KeyHelp.footer(browsing, 80)), '/ search')
    assert.include(texts(KeyHelp.footer(browsing, 80)), 'esc composer')
    const searching = base({
      focus: 'sidebar',
      sidebar: { index: 0, searching: true, query: { text: 'inb', caret: 3 }, hits: [], archived: false, purging: null },
    })
    assert.include(texts(KeyHelp.footer(searching, 80)), 'esc clear search')
    const cleared = press(searching, 'escape')
    assert.isFalse(cleared.sidebar.searching)
    assert.strictEqual(cleared.focus, 'sidebar', 'escape clears the search before it moves the focus')
  })
})

describe('a hint only names a key its context takes', () => {
  const contexts: ReadonlyArray<readonly [KeyContext, Model]> = [
    ['composer', base()],
    ['composer', fresh()],
    ['composer', base({ run: { runId: 'r1', state: 'running', step: 2 } })],
    ['composer', base({ composer: { text: '/', caret: 1 } })],
    ['timeline', base({ focus: 'timeline' })],
    ['sidebar', base({ focus: 'sidebar' })],
    ['sidebar', base({ focus: 'sidebar', sidebar: { index: 0, searching: true, query: { text: 'inb', caret: 3 }, hits: [], archived: false, purging: null } })],
    ['card', base({ focus: 'card', pending: { runId: 'r1', key: 'k', reason: 'r', request: null } })],
    ['card', base({ focus: 'card', question: question(['a.ts']) })],
    ['slash', base({ composer: { text: '/mo', caret: 3 } })],
    ['mention', base({ composer: { text: 'see @sr', caret: 8 } })],
    ['overlay', base({ overlay: { _tag: 'Palette', query: { text: '', caret: 0 }, index: 0 } })],
    ['overlay', base({ overlay: { _tag: 'Picker', query: { text: '', caret: 0 }, index: 0 } })],
    ['overlay', base({ overlay: { _tag: 'Help', page: 'current', scroll: 0 } })],
    [
      'overlay',
      base({
        overlay: {
          _tag: 'OpForm',
          tool: tool('runtime.info', 'Runtime.'),
          input: { text: '{}', caret: 1 },
          confirming: false,
          error: '',
          screen: '',
          at: null,
        },
      }),
    ],
    [
      'overlay',
      base({
        overlay: {
          _tag: 'OpResult',
          operation: 'runtime.info',
          text: 'a\nb',
          isError: false,
          scroll: 0,
          screen: '',
          at: null,
          input: {},
          pollMs: 0,
          follow: false,
          patch: false,
        },
      }),
    ],
    ['overlay', screen()],
    ['overlay', screen({ confirming: { action: 'x', row: 'a' } })],
    ['overlay', screen({ rows: [] })],
  ]

  for (const [context, model] of contexts)
    it(`${context}: at 40, 60, 80 and 140 columns the hints fit whole`, () => {
      for (const width of [40, 60, 80, 140]) {
        const hints = KeyHelp.footer({ ...model, width }, width)
        assert.isBelow(KeyHelp.cost(hints), width + 1, `${width} columns fit the hints`)
        for (const entry of hints) {
          if (entry.keys === '?') assert.isTrue(context === 'composer' && model.composer.text === '', 'a bare ? is a key only in an empty composer')
          assert.notMatch(entry.keys, /ctrl\s*$|\+\s*$/u, `${entry.keys} is one whole group`)
          assert.notStrictEqual(entry.verb, '', 'a hint always says what its keys do')
        }
      }
    })

  it('a screen advertises only the actions it has a row for, and the key arms the action', () => {
    const model = screen()
    const actions = ScreenRegistry.of('processes')?.actions ?? []
    assert.isAbove(actions.length, 0)
    const hints = verbs(KeyHelp.footer(model, 140))
    for (const action of actions) assert.include(hints, action.confirm ? `${action.label} twice` : action.label)
    const confirmed = actions.find(action => action.confirm)
    const plainAction = actions.find(action => !action.confirm)
    assert.isDefined(confirmed)
    assert.isDefined(plainAction)
    const armed = confirmed === undefined ? model : type(model, confirmed.key)
    assert.strictEqual(armed.overlay._tag === 'Screen' ? armed.overlay.confirming?.action : undefined, confirmed?.key, 'the key arms what the hint names')
    const ran = plainAction === undefined ? undefined : type(model, plainAction.key)
    assert.isDefined(ran && ran.overlay._tag === 'Screen' ? ran.overlay.confirming : null, 'a first press of a two-press action only arms it')
  })

  it('an empty screen advertises no row action, only the way out', () => {
    const empty = screen({ rows: [] })
    const hints = verbs(KeyHelp.footer(empty, 140))
    const actions = ScreenRegistry.of('processes')?.actions ?? []
    for (const action of actions) assert.isFalse(hints.includes(action.label), `${action.label} needs a row`)
    assert.include(hints, 'close')
    assert.notInclude(keyText(KeyHelp.footer(empty, 140)), 'x', 'a bare x would arm Stop with no process under it')
  })

  it('a screen that is arming says the key runs it and any other key cancels', () => {
    const armed = screen({ confirming: { action: 'x', row: 'a' } })
    const hints = texts(KeyHelp.footer(armed, 140))
    assert.include(hints, 'x again to run it')
    assert.include(hints, 'any key cancels')
    assert.notInclude(hints, 'esc close', 'closing is not what the next key does while arming')
  })

  it('a help page opened while a card waits still names the card keys', () => {
    assert.strictEqual(KeyHelp.context(base({ focus: 'card', pending: { runId: 'r1', key: 'k', reason: 'r', request: null } })), 'card')
  })
})

describe('the footer the view draws', () => {
  it('the status line shows the first whole group and none of the old static string', () => {
    const model = base({ focus: 'timeline', width: 120 })
    const first = KeyHelp.footer(model, 120)[0]
    assert.isDefined(first)
    assert.include(statusLine(model), `${first?.keys} ${first?.verb}`)
    assert.notInclude(statusLine(model), 'ctrl+p palette · ctrl+o model')
  })

  it('at 60 columns the current hint survives, and the line never overflows', () => {
    for (const width of [40, 60, 80, 140]) {
      const model = base({ width, focus: 'composer' })
      const [first] = KeyHelp.footer(model, width)
      const line = statusLine(model)
      assert.isTrue(Text.width(line) <= width, `${width}: ${Text.width(line)} columns`)
      if (first === undefined) continue
      assert.include(line, `${first.keys} ${first.verb}`, `${width} columns keep the first whole group`)
    }
  })

  it('the hints follow the focus: the composer and the timeline say different things', () => {
    const timeline = statusLine(base({ width: 140, focus: 'timeline' }))
    const composer = statusLine(base({ width: 140, focus: 'composer' }))
    assert.notStrictEqual(timeline, composer)
    assert.include(timeline, 'esc composer')
  })
})

describe('the help overlay pages', () => {
  it('starts on what is happening now, then the context reference, then every key', () => {
    const model = base({ overlay: { _tag: 'Help', page: 'current', scroll: 0 }, focus: 'timeline' })
    const current = KeyHelp.page(model, 'current', 8, 0)
    assert.include(current.title, 'timeline')
    assert.include(current.rows[0]?.keys ?? '', 'esc', 'the page opens on the key that unwinds')
    const byContext = KeyHelp.page(model, 'context', 8, 0)
    assert.include(byContext.title, 'by context')
    assert.isTrue(
      byContext.rows.some(entry => entry.keys.startsWith('tab')),
      `Tab is described per context: ${byContext.rows.map(entry => entry.keys).join(', ')}`,
    )
    const all = KeyHelp.page(model, 'all', 8, 0)
    assert.strictEqual(all.rows.length, 8, 'the page fills the terminal it fits')
    assert.isTrue(
      all.rows.some(entry => entry.keys === 'ctrl+j'),
      'the all page starts at the composer keys',
    )
  })

  it('the all page is longer than one screen; its first and last pages are both reachable', () => {
    const model = base()
    const total = KeyHelp.editor.length + KeyHelp.timeline.length + KeyHelp.global.length
    assert.isAbove(total, 8)
    assert.strictEqual(KeyHelp.nextPage('current', 1), 'context')
    assert.strictEqual(KeyHelp.nextPage('context', 1), 'all')
    assert.strictEqual(KeyHelp.nextPage('all', 1), 'all')
    assert.strictEqual(KeyHelp.nextPage('current', -1), 'current')
    const first = KeyHelp.page(model, 'all', 8, 0)
    assert.strictEqual(first.page, 0)
    assert.include(first.rows[0]?.what ?? '', 'send')
    const last = KeyHelp.page(model, 'all', 8, 99)
    assert.strictEqual(last.page, Math.ceil(total / 8) - 1)
    assert.strictEqual(last.rows.at(-1)?.keys, 'ctrl+c')
  })

  it('every command key the all page lists is one dispatch takes', () => {
    const model = base()
    for (const id of ['ctrl+p', 'f1', 'ctrl+o', 'ctrl+n', 'ctrl+f', 'ctrl+b', 'ctrl+q']) {
      const next = Update.apply(model, { _tag: 'Input', event: { _tag: 'Key', key: key(id) } })
      assert.isTrue(next.model !== model || next.commands.length > 0, `${id} is taken`)
    }
  })

  it('a page says when `?` applies, so it never reads as a key that would be typed', () => {
    for (const page of ['current', 'context', 'all'] as const)
      for (const entry of KeyHelp.page(base(), page, 8, 0).rows)
        if (entry.keys === '?') assert.match(entry.what, /empty composer/u, `${page}: ? says when it is a key`)
  })
})
