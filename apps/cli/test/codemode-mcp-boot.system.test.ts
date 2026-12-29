import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { mcpPlugin } from '@notrecode/mcp/plugin'
import { mcpServersAdd } from '@notrecode/mcp/contracts/servers'
import { codemodeCodeDescription } from '@notrecode/runtime-contracts/codemode-turn'
import { layerEnvSecrets } from '@notrecode/runtime'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { scratch } from '@notrecode/cli-testing/scratch'
import { ConfigProvider, Effect, Layer, Path, Schema } from 'effect'

const ToolOutput = Schema.Struct({ text: Schema.String })
/** `codemode.run`'s output, as the MCP tool returns it in its text part. */
const ProgramOutput = Schema.Struct({ ok: Schema.Boolean, value: Schema.Unknown, error: Schema.Unknown })

/**
 * A normally booted `notre mcp serve` (every built-in plugin, no model): with `--only codemode.run` the client lists that one
 * tool, its description is the tested code-mode text, and a program calls the API and searches it; without `--only` the
 * code tool stays off the list and out of `tools.search`.
 */
describe('a code-mode MCP server on a normal boot', () => {
  it.live(
    'with --only codemode.run the code tool is the only one listed and a program runs; without it the code tool is not listed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const main = path.join(import.meta.dirname, '..', 'src', 'main.ts')
        const env = { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project }
        const kernel = yield* makeKernel([mcpPlugin({ connectTimeout: '20 seconds' })])
        const connect = (name: string, extra: ReadonlyArray<string>) =>
          kernel.invoke(mcpServersAdd, {
            server: { name, transport: { _tag: 'Stdio', command: 'node', args: [main, 'mcp', 'serve', ...extra], env } },
          })

        // 2a: `--only codemode.run` lists exactly that tool.
        const only = yield* connect('only', ['--only', 'codemode.run'])
        assert.strictEqual(only.state, 'connected', only.error ?? '')
        assert.deepStrictEqual([...only.operations], ['mcp.only.codemode.run'])
        const listed = (yield* kernel.operations).find(operation => operation.id === 'mcp.only.codemode.run')
        // The client adds its own note after the tested text (the tool name, the server and the approval rule).
        assert.isTrue(
          listed?.description?.startsWith(codemodeCodeDescription) === true,
          `the one listed tool carries the code-mode description: ${listed?.description ?? 'none'}`,
        )

        const program = (code: string) =>
          kernel.invokeEncoded('mcp.only.codemode.run', { code }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ToolOutput)),
            Effect.map(output => Schema.decodeUnknownSync(ProgramOutput)(JSON.parse(output.text))),
          )
        const counted = yield* program('return (await tools.threads.list({ limit: 1 })).threads.length')
        assert.isTrue(counted.ok, `program failed: ${JSON.stringify(counted.error)}`)
        assert.strictEqual(typeof counted.value, 'number', `the program returns a count: ${JSON.stringify(counted.value)}`)

        const found = yield* program('return await search("threads")')
        assert.isTrue(found.ok, `search failed: ${JSON.stringify(found.error)}`)
        // The top five for "threads" are threads.* operations; threads.list is not among them (ranking is tools.search's).
        assert.match(JSON.stringify(found.value), /"threads\.[a-z]+"/, 'search inside a program finds threads operations')

        // 2b: without `--only` the code tool is not listed, and `tools.search` does not offer it.
        const plain = yield* connect('plain', [])
        assert.strictEqual(plain.state, 'connected', plain.error ?? '')
        assert.include([...plain.operations], 'mcp.plain.tools.search')
        assert.notInclude([...plain.operations], 'mcp.plain.codemode.run')
        assert.notInclude([...plain.operations], 'mcp.plain.codemode.api')
        const offered = yield* kernel
          .invokeEncoded('mcp.plain.tools.search', { query: 'codemode' })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ToolOutput)))
        assert.notInclude(offered.text, 'codemode.run', 'tools.search does not offer the code tool')
        assert.notInclude(offered.text, 'codemode.api', 'tools.search does not offer the code API')
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            SqlitePlatform.node({ filename: ':memory:' }),
            NodeServices.layer,
            layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
          ),
        ),
      ),
    // Spawns the real CLI twice; each boots every built-in plugin before it answers `initialize`.
    90_000,
  )
})
