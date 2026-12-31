import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import { Effect, Fiber } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { Slash } from '../src/app/slash.ts'
import { Update } from '../src/app/update.ts'
import { bootedConnection } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * A plugin adds a TUI slash command the way it adds one to the web composer: a `ComposerCommand` whose `run` is one
 * operation (ownership-round-2 S3). The TUI lists it while the connection exposes that operation and the thread it needs
 * is open, and Enter runs the operation with `{threadId}` filled — no TUI table names it.
 */

const tool = (operation: string) => ({
  operation,
  kind: 'mutation' as const,
  description: 'Tidy the thread.',
  readOnly: false,
  destructive: false,
  inputSchema: { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] },
  outputSchema: {},
})

const [tidy] = ComposerCommands.read([
  {
    _tag: 'ComposerCommand',
    plugin: 'fixture',
    id: 'fixture.tidy',
    slash: 'tidy',
    title: 'Tidy',
    description: 'Tidy this thread',
    section: 'commands',
    run: { _tag: 'Operation', operation: 'fixture.tidy', input: { threadId: '{threadId}', deep: true } },
    needsThread: true,
  },
])

const model = (change: Partial<Model>): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  tools: [tool('fixture.tidy')],
  composer: { text: '/', caret: 1 },
  focus: 'composer',
  ...(tidy === undefined ? {} : { composerCommands: [tidy] }),
  ...change,
})

const char = (text: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text } } })
const key = (id: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id, text: '' } } })

describe('slash commands plugins contribute', () => {
  it('lists a contributed command while its operation is exposed and its thread is open', () => {
    const names = (change: Partial<Model>) => Slash.rows(model(change)).map(row => row.name)
    assert.include(names({ selected: 't-1' }), 'tidy')
    assert.notInclude(names({ selected: null }), 'tidy', 'it acts on the open thread')
    assert.notInclude(names({ selected: 't-1', tools: [] }), 'tidy', 'a connection that does not expose fixture.tidy offers no dead row')
  })

  it('Enter runs its operation with the open thread filled in', () => {
    let next = model({ selected: 't-1', composer: { text: '', caret: 0 } })
    for (const character of '/tidy') next = Update.apply(next, char(character)).model
    const ran = Update.apply(next, key('return'))
    assert.deepStrictEqual(
      ran.commands.map(command => (command._tag === 'Invoke' ? { operation: command.operation, input: JSON.parse(command.input) } : command._tag)),
      [{ operation: 'fixture.tidy', input: { threadId: 't-1', deep: true } }],
    )
  })

  it('a field still to fill opens the form on the declared input, and the answer’s thread is where the terminal moves', () => {
    const [rewind] = ComposerCommands.read([
      {
        _tag: 'ComposerCommand',
        plugin: 'fixture',
        id: 'fixture.rewind',
        slash: 'rewind',
        title: 'Rewind',
        section: 'thread',
        run: { _tag: 'Page', command: 'page.panel.open', input: { kind: 'checkpoints' } },
        terminal: { _tag: 'Operation', operation: 'fixture.rewind', input: { files: true } },
        opens: 'conversation.threadId',
        needsThread: true,
      },
    ])
    if (rewind === undefined) return assert.fail('rewind is read')
    const needsId = {
      ...tool('fixture.rewind'),
      inputSchema: { type: 'object', properties: { checkpointId: { type: 'string' }, files: { type: 'boolean' } }, required: ['checkpointId'] },
    }
    let next = model({ selected: 't-1', tools: [needsId], composerCommands: [rewind], composer: { text: '', caret: 0 } })
    for (const character of '/rewind') next = Update.apply(next, char(character)).model
    const form = Update.apply(next, key('return')).model
    assert.strictEqual(form.overlay._tag, 'OpForm', 'the checkpoint id is still to fill: the form opens')
    if (form.overlay._tag !== 'OpForm') return
    assert.deepStrictEqual(JSON.parse(form.overlay.input.text), { checkpointId: '', files: true })
    const sent = Update.apply(form, key('return'))
    const invoke = sent.commands.find(command => command._tag === 'Invoke')
    assert.strictEqual(invoke?._tag === 'Invoke' ? invoke.command?.slash : undefined, 'rewind', 'the form runs for the command, opens and all')
    const moved = Update.apply(sent.model, {
      _tag: 'Invoked',
      operation: 'fixture.rewind',
      text: 'rewound',
      isError: false,
      screen: '',
      at: null,
      opened: 't-2',
    })
    assert.strictEqual(moved.model.selected, 't-2')
  })

  it.live(
    'a real installation’s /clean /fork /handoff /inbox /usage: plugin commands, behind a screen of the same name',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome({})
        // Every built-in a default installation boots. Outside a project checkpoints contributes no `/rewind`: the fixture test
        // above and apps/cli/test/composer-commands-terminal.test.ts (a project) cover it.
        const connection = yield* bootedConnection({ home, project: null, scripted: [{ text: ['noted'] }] })
        yield* Effect.addFinalizer(() => connection.close)
        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready runtime')
        yield* term.type('/')
        const loaded = yield* frameMatching(frames, seen => seen.model.composerCommands.length > 0 && seen.model.tools !== null, 'the plugins’ / commands')
        const byName = new Map(loaded.model.composerCommands.map(command => [command.slash, command.operation]))
        assert.deepStrictEqual(
          ['clean', 'fork', 'handoff', 'inbox', 'usage'].map(name => byName.get(name)),
          ['shell.endThreadJobs', 'threads.fork', 'threads.handoff', 'inbox.list', 'usage.report'],
        )
        const first = (name: string) =>
          Slash.rows({ ...loaded.model, selected: 't-1', composer: { text: `/${name}`, caret: name.length + 1 } }).find(row => row.name === name)?.action
        const clean = first('clean')
        assert.deepStrictEqual(clean?._tag === 'Contributed' ? [clean.command.operation, clean.tool.operation] : clean, ['shell.endThreadJobs', 'shell.endThreadJobs'])
        let typed: Model = { ...loaded.model, selected: 't-1', composer: { text: '', caret: 0 }, slash: { index: 0, dismissed: false } }
        for (const character of '/clean') typed = Update.apply(typed, char(character)).model
        const ran = Update.apply(typed, key('return'))
        assert.deepStrictEqual(
          ran.commands.map(command => (command._tag === 'Invoke' ? { operation: command.operation, input: JSON.parse(command.input) } : command._tag)),
          [{ operation: 'shell.endThreadJobs', input: { threadId: 't-1' } }],
        )
        const fork = first('fork')
        assert.deepStrictEqual(fork?._tag === 'Contributed' ? [fork.command.operation, fork.tool.operation] : fork, ['threads.fork', 'threads.fork'])
        assert.deepStrictEqual(first('handoff'), { _tag: 'Screen', id: 'handoff' }, 'the Handoff screen of the same name comes first')
        assert.deepStrictEqual(first('usage'), { _tag: 'Screen', id: 'usage' }, 'the Usage screen of the same name comes first')
        assert.deepStrictEqual(first('inbox'), { _tag: 'Screen', id: 'inbox' }, 'the Inbox screen of the same name comes first')
        yield* Fiber.interrupt(tui)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    30_000,
  )

  it('/fork 12 and /fork --at-seq 12 run the same fork, and the menu shows the short form', () => {
    const [fork] = ComposerCommands.read([
      {
        _tag: 'ComposerCommand',
        plugin: 'threads',
        id: 'threads.fork',
        slash: 'fork',
        title: 'Fork',
        section: 'thread',
        run: { _tag: 'Page', command: 'page.palette.tool', input: { operation: 'threads.fork' } },
        terminal: { _tag: 'Operation', operation: 'threads.fork', input: { threadId: '{threadId}' } },
        opens: 'id',
        needsThread: true,
      },
    ])
    if (fork === undefined) return assert.fail('fork is read')
    const forkTool = {
      ...tool('threads.fork'),
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, atSeq: { type: 'integer' } }, required: ['threadId'] },
      cli: { flags: { threadId: 'thread' }, positional: [{ field: 'threadId', env: 'NOTRE_THREAD_ID' }, 'atSeq'] },
    }
    const start = model({ selected: 't-1', tools: [forkTool], composerCommands: [fork], composer: { text: '', caret: 0 } })
    assert.strictEqual(Slash.rows({ ...start, composer: { text: '/fork', caret: 5 } }).find(row => row.name === 'fork')?.label, '/fork [at-seq]')
    const sent = (line: string) => {
      let next = start
      for (const character of line) next = Update.apply(next, char(character)).model
      const invoke = Update.apply(next, key('return')).commands.find(command => command._tag === 'Invoke')
      return invoke?._tag === 'Invoke' ? JSON.parse(invoke.input) : undefined
    }
    assert.deepStrictEqual(sent('/fork 12'), { threadId: 't-1', atSeq: 12 })
    assert.deepStrictEqual(sent('/fork --at-seq 12'), { threadId: 't-1', atSeq: 12 })
  })
})
