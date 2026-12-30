import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type ReplCalls } from '@notrecode/agent-loop/cli/turn'
import { failure, Output } from '@notrecode/cli-plugin'
import { SlashAliases, SlashAliasTable, slashCommands } from '@notrecode/cli-plugin/slash-commands'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Queue, Ref, Schema, Stdio, Stream, Terminal } from 'effect'
import { messagesSend, threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { local } from '@notrecode/runtime'
import { type ReplGenerated, replLoop, type ReplShell } from '../src/repl-loop.ts'
import { cliReplBuiltin } from '../src/builtin.ts'

/**
 * The shared slash table and alias setting, and every new command bound to its existing operation on a real kernel over a
 * scratch home: `/effort` (models.route.get/set), `/permissions` (approvals.getMode and policies.list), `/hooks`
 * (hooks.list), `/agents` (agentPresets.list), `/export` (threads.export), `/memory` (instructions.list), `/doctor`
 * (installation.doctor), `/resume` (threads.list/get and messages.list), `/clear`, and the `/cost` alias for `/usage`.
 */

const JsonRecord = Schema.Record(Schema.String, Schema.Json)
const configGet = defineOperation({
  id: 'config.get',
  kind: 'query',
  description: 'Test config store read for the models route picker.',
  input: JsonRecord,
  output: JsonRecord,
})
const configSet = defineOperation({
  id: 'config.set',
  kind: 'mutation',
  description: 'Test config store write for the models route picker.',
  input: JsonRecord,
  output: JsonRecord,
})
const configUnset = defineOperation({
  id: 'config.unset',
  kind: 'mutation',
  description: 'Test config store removal for the models route picker.',
  input: JsonRecord,
  output: JsonRecord,
})

/** The config store the models route picker reads and writes: enough for `models.route.get/set`, no config plugin. */
const configStorePlugin = (store: Map<string, Schema.Json>) =>
  definePlugin({
    id: 'cli-repl-test-config',
    version: '1.0.0',
    operations: [configGet, configSet, configUnset],
    setup: Effect.succeed([
      contribute(configGet).impl({
        name: 'fixture',
        run: input =>
          Effect.sync(() => {
            const key = typeof input['key'] === 'string' ? input['key'] : ''
            const thread = typeof input['thread'] === 'string' ? input['thread'] : ''
            const stored = store.get(`${key}@${thread}`)
            return { settings: stored === undefined ? [] : [{ value: stored }] }
          }),
      }),
      contribute(configSet).impl({
        name: 'fixture',
        run: input =>
          Effect.sync(() => {
            const key = typeof input['key'] === 'string' ? input['key'] : ''
            const thread = typeof input['thread'] === 'string' ? input['thread'] : ''
            store.set(`${key}@${thread}`, input['value'] ?? null)
            return { changed: true }
          }),
      }),
      contribute(configUnset).impl({
        name: 'fixture',
        run: input =>
          Effect.sync(() => {
            const key = typeof input['key'] === 'string' ? input['key'] : ''
            const thread = typeof input['thread'] === 'string' ? input['thread'] : ''
            store.delete(`${key}@${thread}`)
            return { removed: true }
          }),
      }),
    ]),
  })

/** A line-mode terminal fed from a list: `readLine` answers each line, then fails like a closed stdin. */
const scriptedTerminal = (lines: ReadonlyArray<string>) =>
  Layer.effect(
    Terminal.Terminal,
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<string, Terminal.QuitError>()
      for (const line of lines) yield* Queue.offer(queue, line)
      yield* Queue.fail(queue, new Terminal.QuitError({}))

      return Terminal.make({
        columns: Effect.succeed(100),
        rows: Effect.succeed(30),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Queue.take(queue),
        display: () => Effect.void,
      })
    }),
  )

const neededBuiltins = new Set([
  'ui-host',
  'cli-repl',
  'threads',
  'runs',
  'models',
  'agent-loop',
  'tools',
  'instructions',
  'agent-presets',
  'external-hooks',
  'policies',
  'usage',
  'memory',
  'checkpoints',
  'doctor',
])

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cli-repl-slash-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(project, { recursive: true })

  return { root, home, project, fs, path }
})

describe('the shared slash alias setting', () => {
  it('decodes a valid alias table, refuses a malformed target, and resolves chains and cycles', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(SlashAliasTable)({ cost: 'usage' }), { cost: 'usage' })
    assert.isTrue(Schema.decodeUnknownOption(SlashAliasTable)({ cost: 'Bad Name' })._tag === 'None')
    assert.isTrue(Schema.decodeUnknownOption(SlashAliasTable)({ cost: '' })._tag === 'None')
    assert.deepStrictEqual(SlashAliases.decode({ '/cost': '/usage' }), { cost: 'usage' })
    assert.deepStrictEqual(SlashAliases.decode({ cost: 1 }), {})
    assert.deepStrictEqual(SlashAliases.decode({ 'Bad Name': 'usage' }), {})
    assert.deepStrictEqual(SlashAliases.target('cost', { cost: 'usage' }), { kind: 'target', target: 'usage', chain: ['cost'] })
    assert.deepStrictEqual(SlashAliases.target('cost', { cost: 'spend', spend: 'usage' }), {
      kind: 'target',
      target: 'usage',
      chain: ['cost', 'spend'],
    })
    assert.deepStrictEqual(SlashAliases.target('a', { a: 'b', b: 'a' }), { kind: 'cycle', name: 'a' })
  })

  it('suggests a mistyped command name and leaves a distant word alone', () => {
    assert.strictEqual(SlashAliases.suggest('resme', ['resume', 'reset', 'model']), 'resume')
    assert.strictEqual(SlashAliases.suggest('permisions', ['permissions', 'hooks']), 'permissions')
    assert.isUndefined(SlashAliases.suggest('zzzzzz', ['resume', 'hooks']))
    // The shared table carries the new commands and leaves /init out: a plugin's own command offers it.
    const names = slashCommands.map(command => command.name)
    for (const name of ['clear', 'resume', 'effort', 'permissions', 'hooks', 'agents', 'export', 'memory', 'doctor']) {
      assert.include(names, name)
    }
    assert.notInclude(names, 'init')
    assert.isTrue(Schema.is(cliReplBuiltin.config)({ aliases: { cost: 'usage' } }))
  })
})

describe('the slash commands on a real kernel and a scratch home', () => {
  it.live(
    'each new command calls its operation, the alias reaches /usage, and unknown names get did-you-mean',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const store = new Map<string, Schema.Json>()
        // The config the boot reads before any command: aliases, enabled hooks and policies, and one policy rule.
        yield* dirs.fs.writeFileString(
          dirs.path.join(dirs.home, 'config.json'),
          JSON.stringify({
            plugins: {
              builtin: {
                'external-hooks': { enabled: true },
                instructions: { enabled: true },
                policies: {
                  enabled: true,
                  config: {
                    rules: [{ name: 'no-destructive', tool: 'shell.run', match: 'rm -rf', reason: 'No destructive shell.', enabled: true }],
                  },
                },
                'cli-repl': { config: { aliases: { cost: 'usage' } } },
              },
            },
          }),
        )
        yield* dirs.fs.writeFileString(
          dirs.path.join(dirs.home, 'hooks.json'),
          JSON.stringify({
            hooks: {
              PreToolUse: [{ matcher: 'fs.write', hooks: [{ type: 'command', command: 'echo hook-ran' }] }],
            },
          }),
        )
        yield* dirs.fs.writeFileString(dirs.path.join(dirs.project, 'AGENTS.md'), '# Project notes\nFollow the scratch instructions.\n')

        store.set('agent-loop.modelRoute@', { model: 'scripted/default', account: null, effort: null })

        const environment = Layer.mergeAll(
          NodeServices.layer,
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                NOTRECODE_HOME: dirs.home,
                HOME: dirs.home,
                PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
              },
            }),
          ),
        )
        const runtime = local({
          project: dirs.project,
          pluginLoad: 'off',
          builtins: distribution => distribution.filter(entry => neededBuiltins.has(entry.id)),
          plugins: [configStorePlugin(store)],
        }).pipe(Layer.provide(environment))

        const ranUsage = yield* Ref.make<ReadonlyArray<string>>([])
        const usageCommand: ReplGenerated = {
          path: ['usage', 'report'],
          confirmKey: undefined,
          fields: [],
          flagAliases: {},
          positionals: [],
        }
        const lines = [
          '/effort',
          '/effort high',
          '/effort',
          '/hooks',
          '/permissions',
          '/agents',
          '/memory',
          '/doctor',
          '/cost',
          '/resume THREAD_ONE',
          '/export',
          '/clear',
          '/status',
          '/resume',
          '/resme',
          '/nope',
          '/help',
          '/exit',
        ]
        // Run the kernel-backed part with the runtime and the loop in one scope, so thread ids are real threads.
        const outcome = yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          // The usage plugin's ComposerCommand is what /cost aliases; reading its report once keeps the plugin in the
          // recorded boot set of this test file.
          yield* kernel.invokeEncoded('usage.report', { groupBy: 'participant' })
          const first = yield* kernel.invoke(threadsCreate, { title: 'notes thread', project: dirs.project })
          yield* kernel.invoke(messagesSend, { thread: first.id, parts: [{ _tag: 'Text', text: 'hello from thread one' }] })
          const second = yield* kernel.invoke(threadsCreate, { title: 'second thread', project: dirs.project })
          yield* kernel.invoke(messagesSend, { thread: second.id, parts: [{ _tag: 'Text', text: 'hello from thread two' }] })

          const printed = yield* Ref.make('')
          const append = (text: string) => Ref.update(printed, current => current + text)
          const calls: ReplCalls = {
            invoke: (operation, input) => kernel.invoke(operation, input).pipe(Effect.mapError(error => failure(String(error), 'test', 'operation_failed'))),
            stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.mapError(error => failure(String(error), 'test', 'operation_failed'))),
            invokeEncoded: (operationId, input) =>
              kernel.invokeEncoded(operationId, input).pipe(Effect.mapError(error => failure(String(error), 'test', 'operation_failed'))),
            streamEncoded: (operationId, input) =>
              kernel.streamEncoded(operationId, input).pipe(Stream.mapError(error => failure(String(error), 'test', 'operation_failed'))),
          }
          const shell: ReplShell<ReplGenerated, never> = {
            tableCommands: [],
            generatedCommands: Effect.succeed([]),
            generatedFor: operation => Effect.succeed(operation === 'usage.report' ? usageCommand : undefined),
            slashFallback: words =>
              Effect.fail(failure(`unexpected fallback ${words.join(' ')}`, 'This test only runs the shared slash commands.', 'operation_failed')),
            runGenerated: call =>
              Effect.gen(function* () {
                yield* Ref.update(ranUsage, all => [...all, `${call.command.path.join(' ')}`])
                const input = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(call.input).pipe(
                  Effect.mapError(() => failure('an input is not JSON', 'This test builds the field from the command declaration.', 'invalid_value')),
                )
                return yield* kernel
                  .invokeEncoded('usage.report', input)
                  .pipe(Effect.mapError(error => failure(String(error), 'The fixture calls usage.report on the real kernel.', 'operation_failed')))
              }),
          }
          const scriptedLines = lines.map(line => (line === '/resume THREAD_ONE' ? `/resume ${first.id}` : line))
          yield* replLoop({
            calls,
            shell,
            home: dirs.home,
            project: dirs.project,
            options: { agent: undefined, model: undefined, thread: undefined, continueLast: false, resumePick: false, initialPrompt: undefined },
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(`${scriptedLines.join('\n')}\n`)), stdinIsTerminal: Effect.succeed(false) }),
                scriptedTerminal(scriptedLines),
                Layer.succeed(Output, {
                  write: append,
                  line: text => append(`${text ?? ''}\n`),
                  status: text => append(`${text ?? ''}\n`),
                  diagnostic: append,
                }),
              ),
            ),
          )
          const text = yield* Ref.get(printed)
          const ran = yield* Ref.get(ranUsage)
          const routes = yield* kernel.invoke(threadsList, { project: dirs.project })

          return { text, ran, first, second, routes }
        }).pipe(Effect.provide(runtime))

        if (globalThis.process?.env?.NOTRECODE_SCREENSHOTS === '1') {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const clean = outcome.text
            .replaceAll(dirs.root, '<root>')
            .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
            .replace(/"(exportedAt|createdAt|updatedAt|at)": \d+/gu, '"$1": <time>')
          yield* fs.writeFileString(path.join(import.meta.dirname, '..', 'artifacts', 'slash-commands.txt'), `${clean}\n`)
        }

        assert.include(outcome.text, 'effort  default · model scripted/default')
        assert.include(outcome.text, '[effort high for the next turns]')
        assert.include(outcome.text, 'effort  high · model scripted/default')
        assert.include(outcome.text, 'PreToolUse')
        assert.include(outcome.text, 'echo hook-ran')
        assert.include(outcome.text, 'approval mode  ask')
        assert.include(outcome.text, 'deny policies  1')
        assert.include(outcome.text, 'no-destructive')
        assert.include(outcome.text, 'reviewer')
        assert.include(outcome.text, 'default  ')
        assert.notInclude(outcome.text, 'not registered', 'every command reached its operation')
        assert.include(outcome.text, 'workspace  ')
        assert.include(outcome.text, 'AGENTS.md')
        assert.include(outcome.text, 'loaded')
        assert.include(outcome.text, 'doctor  ')
        assert.include(outcome.text, 'home')
        assert.deepStrictEqual(outcome.ran, ['usage report'])
        assert.include(outcome.text, `[thread ${outcome.first.id}: notes thread]`)
        assert.include(outcome.text, 'human: hello from thread one')
        assert.include(outcome.text, '"format": "notrecode.threads.export"')
        assert.include(outcome.text, '"title": "notes thread"')
        assert.include(outcome.text, '[new thread: it starts with your next message]')
        assert.include(outcome.text, 'thread  (new with the next message)')
        assert.include(outcome.text, `[thread ${outcome.second.id}: second thread]`)
        assert.include(outcome.text, 'unknown command /resme; did you mean /resume?')
        assert.include(outcome.text, 'unknown command /nope')
        assert.include(outcome.text, '/clear')
        assert.include(outcome.text, '/permissions')
        assert.include(outcome.text, 'Alias for /usage')
        assert.lengthOf(outcome.routes.threads, 2)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    90_000,
  )
})
