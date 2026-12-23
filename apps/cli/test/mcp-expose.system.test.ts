import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { scratch } from '@notrecode/cli-testing/scratch'
import { builtCli } from '@notrecode/cli-testing/served'

/**
 * MCP #7: `--expose` names an operation id or a `prefix.*`, and a pattern that matches nothing used to be silent — the
 * client got a smaller tool list and no way to learn why. The server now names each such pattern once on stderr, before
 * it serves, and stdout still carries nothing but JSON-RPC: the diagnostic never enters the protocol.
 *
 * A pattern whose ids `--exclude` then removes is not a typo — the id is loaded, the caller dropped it on purpose — so
 * this test passes `--expose runs.list --exclude runs.*` and expects no warning for it.
 */

const root = new URL('../../../', import.meta.url)

/** The one line a pattern matching no loaded tool prints, exactly as a person reads it. */
const warning = (pattern: string) => `warning: --expose ${pattern} matches no loaded tool; use notre ops list to check the id.`

const Message = Schema.fromJsonString(
  Schema.Struct({
    jsonrpc: Schema.Literal('2.0'),
    id: Schema.optionalKey(Schema.Number),
    result: Schema.optionalKey(Schema.Json),
    error: Schema.optionalKey(Schema.Json),
  }),
)

const ToolList = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })

const ListAnswer = Schema.fromJsonString(Schema.Struct({ result: ToolList }))

const nonEmptyLines = (text: string) => text.split('\n').filter(line => line.trim() !== '')

describe('notre mcp serve --expose', () => {
  it.live(
    'a pattern matching no loaded tool warns once on stderr; stdout stays JSON-RPC only',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const repository = yield* path.fromFileUrl(root)
        const node = globalThis.process.execPath
        const cli = yield* builtCli
        const requests = [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'expose-test', version: '1.0.0' } },
          },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        ]
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const child = yield* spawner.spawn(
          ChildProcess.make(
            node,
            [
              cli,
              'mcp',
              'serve',
              '--expose',
              'threads.nope',
              '--expose',
              'threads.nope',
              '--expose',
              'threads.list',
              '--expose',
              'threads.*',
              '--expose',
              'runs.list',
              '--exclude',
              'runs.*',
            ],
            {
              cwd: repository,
              env: { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project },
              extendEnv: true,
              killSignal: 'SIGKILL',
              // The three requests, then end of input: the server answers them and exits, so both pipes are read whole.
              stdin: {
                stream: Stream.fromIterable(requests.map(request => `${JSON.stringify(request)}\n`)).pipe(Stream.encodeText),
                endOnDone: true,
              },
            },
          ),
        )
        const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))], {
          concurrency: 'unbounded',
        })

        const lines = nonEmptyLines(stdout)
        const messages = lines.flatMap(line => Option.toArray(Schema.decodeUnknownOption(Message)(line)))
        assert.deepStrictEqual(
          messages.map(message => message.id),
          [1, 2],
          `stdout carried something other than the two JSON-RPC answers: ${JSON.stringify(lines)}`,
        )

        const listed = Option.getOrThrow(Schema.decodeUnknownOption(ListAnswer)(lines[1] ?? ''))
        const names = listed.result.tools.map(tool => tool.name)
        assert.include(names, 'threads.list', `the valid exact and prefix patterns are served: ${names.join(', ')}`)

        // One diagnostic per distinct unmatched pattern: the typo is named once, and no valid or excluded id is named.
        assert.deepStrictEqual(nonEmptyLines(stderr), [warning('threads.nope')])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Spawns the real CLI, which boots every capability before it answers `initialize`.
    30_000,
  )
})
