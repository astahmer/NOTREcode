import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { Effect, FileSystem, Fiber, Option, Path, Schema } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { Slash, type SlashRow } from '../src/app/slash.ts'
import { Update } from '../src/app/update.ts'
import { bootedConnection } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

const PackFile = Schema.Struct({
  plugins: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      enabled: Schema.optionalKey(Schema.Boolean),
      config: Schema.optionalKey(Schema.Json),
    }),
  ),
  settings: Schema.Struct({ 'cli.defaultInterface': Schema.String }),
})
const CliReplConfig = Schema.Struct({ aliases: Schema.Record(Schema.String, Schema.String) })

const tool = (operation: string, inputSchema: ToolDescriptor['inputSchema'] = {}): ToolDescriptor => ({
  operation,
  kind: 'query',
  description: `Reads ${operation}.`,
  readOnly: true,
  destructive: false,
  inputSchema,
  outputSchema: {},
})

const [tree] = ComposerCommands.read([
  {
    _tag: 'ComposerCommand',
    plugin: 'fixture',
    id: 'fixture.tree',
    slash: 'tree',
    title: 'Tree',
    section: 'thread',
    run: { _tag: 'Operation', operation: 'fixture.tree', input: { threadId: '{threadId}' } },
    needsThread: true,
  },
])

const tools: ReadonlyArray<ToolDescriptor> = [
  tool('fixture.tree', { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] }),
  tool('threads.export', { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] }),
  tool('hooks.list'),
  tool('mcp.servers.list'),
  tool('workspaces.startThread', { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] }),
  tool('accounts.disable', { type: 'object', properties: { account: { type: 'string' } }, required: ['account'] }),
  tool('serve.status'),
  tool('threads.rename', { type: 'object', properties: { thread: { type: 'string' }, title: { type: 'string' } }, required: ['thread', 'title'] }),
]

const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  selected: 't-1',
  tools,
  composerCommands: tree === undefined ? [] : [tree],
  aliases: {
    clear: 'new',
    resume: 'threads',
    delete: 'purge',
    export: 'threads.export',
    hooks: 'hooks.list',
    mcp: 'mcp.servers.list',
    worktree: 'workspaces.startThread',
    logout: 'accounts.disable',
    daemon: 'serve.status',
    rename: 'threads.rename',
    'tree-alias': 'tree',
    model: 'hooks.list',
    ghost: 'no.such.row',
  },
  ...change,
})

const operationOf = (row: SlashRow | undefined): string | undefined => (row?.action._tag === 'Operation' ? row.action.tool.operation : undefined)
const contributedOperationOf = (row: SlashRow | undefined): string | undefined =>
  row?.action._tag === 'Contributed' ? row.action.command.operation : undefined

const char = (text: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text } } })
const key = (id: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id, text: '' } } })

describe('tui.slashAliases', () => {
  it('lists each alias with its target row and action, never shadows an existing name, and drops unknown targets', () => {
    const rows = new Map(Slash.rows(base()).map(row => [row.name, row]))
    for (const name of ['delete', 'mcp', 'worktree', 'logout', 'daemon', 'rename', 'tree-alias']) {
      assert.isDefined(rows.get(name), `/${name} is listed`)
    }
    assert.deepStrictEqual(rows.get('delete')?.action, rows.get('purge')?.action)
    assert.strictEqual(operationOf(rows.get('mcp')), 'mcp.servers.list')
    assert.strictEqual(operationOf(rows.get('daemon')), 'serve.status')
    assert.deepStrictEqual(rows.get('resume')?.action, { _tag: 'Command', name: 'resume' }, 'a built-in row wins over an alias of its name')
    assert.strictEqual(contributedOperationOf(rows.get('tree-alias')), 'fixture.tree')
    assert.deepStrictEqual(rows.get('model')?.action, { _tag: 'Command', name: 'model' }, 'an alias never hides the command of its own name')
    assert.isUndefined(rows.get('ghost'))
    assert.include(rows.get('delete')?.detail ?? '', 'Alias for /purge')
  })

  it('runs the target row: /mcp and /daemon invoke their operations, /delete runs /purge', () => {
    const send = (line: string) => {
      let next = base({ composer: { text: '', caret: 0 } })
      for (const character of line) next = Update.apply(next, char(character)).model
      return Update.apply(next, key('return'))
    }
    const invoked = (line: string) => {
      const invoke = send(line).commands.find(command => command._tag === 'Invoke')
      return invoke?._tag === 'Invoke' ? invoke.operation : undefined
    }
    assert.strictEqual(invoked('/mcp'), 'mcp.servers.list')
    assert.strictEqual(invoked('/daemon'), 'serve.status')
    assert.deepStrictEqual(send('/delete').commands, send('/purge').commands)
  })

  it.live(
    'the NOTREcodex pack binds every declared Codex name to a row the TUI offers',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pack = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PackFile))(
          yield* fs.readFileString(path.join(import.meta.dirname, '..', '..', '..', 'packs', 'notrecodex', 'notrecode.pack.json')),
        )
        const cliRepl = pack.plugins.find(plugin => plugin.id === 'cli-repl')
        const slashAliases =
          cliRepl?.config === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(CliReplConfig)(cliRepl.config))?.aliases
        assert.isDefined(slashAliases, 'the pack declares its slash aliases on cli-repl')
        const config = {
          plugins: {
            builtin: Object.fromEntries(
              pack.plugins.map(plugin => [
                plugin.id,
                plugin.enabled === false ? { enabled: false } : { enabled: true, ...(plugin.config === undefined ? {} : { config: plugin.config }) },
              ]),
            ),
          },
          cli: { defaultInterface: pack.settings['cli.defaultInterface'] },
        }
        const home = yield* scratchHome(config)
        const connection = yield* bootedConnection({ home, project: null, config: true })
        yield* Effect.addFinalizer(() => connection.close)
        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready runtime')
        yield* term.type('/')
        const loaded = yield* frameMatching(frames, seen => seen.model.tools !== null && Object.keys(seen.model.aliases).length > 0, 'the aliases and tools')
        const aliases = loaded.model.aliases
        assert.deepInclude(aliases, {
          mcp: 'mcp.servers.list',
          daemon: 'serve.status',
          recap: 'catchUp.recap',
          worktree: 'workspaces.startThread',
        })
        assert.deepStrictEqual(aliases, slashAliases, 'every alias the pack declares reaches the TUI')
        const rows = new Map(Slash.rows({ ...loaded.model, selected: 't-1', composer: { text: '/', caret: 1 } }).map(row => [row.name, row]))
        for (const name of Object.keys(aliases)) assert.isDefined(rows.get(name), `/${name} is offered in the TUI`)
        assert.strictEqual(operationOf(rows.get('mcp')), 'mcp.servers.list')
        assert.strictEqual(operationOf(rows.get('daemon')), 'serve.status')
        assert.strictEqual(operationOf(rows.get('recap')), 'catchUp.recap')
        assert.strictEqual(
          contributedOperationOf(rows.get('feedback')),
          'installation.feedback',
          '/feedback is the doctor composer command',
        )
        yield* Fiber.interrupt(tui)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    30_000,
  )
})
