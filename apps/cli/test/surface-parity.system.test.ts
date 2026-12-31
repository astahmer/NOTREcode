import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, FileSystem, Option, Path, Queue, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { builtCli } from '@notrecode/cli-testing/served'

/**
 * PR3 (plans/17-verification-debt.md): what a channel offers is what a real client sees after a plugin lands. A fixture
 * plugin installed into a scratch home serves two exposed operations, and the same two ids must be reachable from the
 * CLI tree (`notre --help --all`, and the `target.operations` `notre guide commands` prints behind it), from the built-in
 * MCP server's flat `tools/list` and from the served owner's `tools.list`. Only the fixture's own ids are compared: a
 * profile's totals move with every plugin, built-in or installed.
 */

const group = 'surfaceparity'
/** The two ids the fixture exposes, in the order it declares them: the only ids this test asserts about. */
const fixture = [`${group}.alpha`, `${group}.beta`] as const

/**
 * A plugin source the CLI installs: two exposed queries under one group. `exposeTools` is the one declaration every
 * channel reads, so a channel that lists the group without the ids has drifted from the catalog.
 */
const fixtureFiles = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'surface',
    name: 'Surface fixture',
    description: 'Two exposed operations, one per channel in the surface-parity check.',
    version: '1.0.0',
    entry: 'src/surface.ts',
    capabilities: { operations: [...fixture] },
  }),
  'src/surface.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'
const alpha = defineOperation({ id: '${fixture[0]}', kind: 'query', description: 'Answers the first fixture value.', input: Schema.Struct({}), output: Schema.String })
const beta = defineOperation({ id: '${fixture[1]}', kind: 'query', description: 'Answers the second fixture value.', input: Schema.Struct({}), output: Schema.String })
export default definePlugin({
  id: 'surface',
  version: '1.0.0',
  operations: [alpha, beta],
  setup: Effect.succeed([
    contribute(alpha).impl({ name: 'alpha', run: () => Effect.succeed('alpha') }),
    contribute(beta).impl({ name: 'beta', run: () => Effect.succeed('beta') }),
    exposeTools({
      name: 'surface',
      entries: [
        { _tag: 'Tool', operation: '${fixture[0]}' },
        { _tag: 'Tool', operation: '${fixture[1]}' },
      ],
    }),
  ]),
})
`,
}

const ToolsList = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })
const ToolCatalog = Schema.fromJsonString(Schema.Struct({ tools: Schema.Array(Schema.Struct({ operation: Schema.String })) }))
const GuideRow = Schema.Struct({
  path: Schema.String,
  target: Schema.Struct({ kind: Schema.String, operations: Schema.optionalKey(Schema.Array(Schema.String)) }),
})
const Guide = Schema.fromJsonString(Schema.Array(GuideRow))

const Response = Schema.fromJsonString(
  Schema.Struct({ id: Schema.optionalKey(Schema.Number), result: Schema.optionalKey(Schema.Json), error: Schema.optionalKey(Schema.Json) }),
)
const decodeResponse = Schema.decodeUnknownOption(Response)

/** Leave the active step in the log even if the outer deadline interrupts it before its own timeout. */
const phaseLogger = () => {
  let cliNanos = 0n
  const ms = (nanos: bigint) => nanos / 1_000_000n
  return <A, E, R>(name: string, work: Effect.Effect<A, E, R>, cli = false) =>
    Effect.gen(function* () {
      yield* Effect.logInfo(`surface parity starting ${name}, CLI total ${ms(cliNanos)} ms`)
      const start = yield* Clock.currentTimeNanos
      return yield* work.pipe(
        Effect.onExit(exit =>
          Effect.gen(function* () {
            const elapsed = (yield* Clock.currentTimeNanos) - start
            if (cli) cliNanos += elapsed
            yield* Effect.logInfo(`surface parity ${name} ${exit._tag} in ${ms(elapsed)} ms, CLI total ${ms(cliNanos)} ms`)
          }),
        ),
      )
    })
}

/**
 * `notre mcp serve` as a client named `client`: newline-delimited JSON-RPC on its stdin, its answers read off stdout.
 * `claude-code` is the client the tool-context test proves gets the flat list (it defers listings with its own tool
 * search), so this test reads the whole catalog rather than the core plus search/describe/call.
 */
const mcpSession = (
  options: { readonly node: string; readonly root: string; readonly env: Readonly<Record<string, string>>; readonly client: string },
  phase: ReturnType<typeof phaseLogger>,
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const requests = yield* Queue.unbounded<string>()
    const cli = yield* phase('MCP resolve CLI', builtCli)
    const child = yield* spawner
      .spawn(
        ChildProcess.make(options.node, [cli, 'mcp', 'serve'], {
          cwd: options.root,
          env: options.env,
          extendEnv: true,
          killSignal: 'SIGKILL',
          stdin: {
            stream: Stream.fromQueue(requests).pipe(
              Stream.map(line => `${line}\n`),
              Stream.encodeText,
            ),
            endOnDone: false,
          },
        }),
      )
      .pipe(work => phase('MCP spawn', work))
    const responses = yield* Queue.unbounded<typeof Response.Type>()
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(line => Option.match(decodeResponse(line), { onNone: () => Effect.void, onSome: response => Queue.offer(responses, response) })),
      Effect.forkScoped,
    )
    let next = 0
    const request = (method: string, params: typeof Schema.Json.Type) =>
      Effect.gen(function* () {
        const id = ++next
        yield* Queue.offer(requests, JSON.stringify({ jsonrpc: '2.0', id, method, params }))
        const response = yield* Queue.take(responses).pipe(
          Effect.repeat({ until: candidate => candidate.id === id }),
          Effect.timeout('60 seconds'),
          Effect.catchTag('TimeoutError', () => Effect.die(new Error(`notre mcp serve did not answer ${method} in 60 s`))),
        )
        if (response.error !== undefined) return yield* Effect.die(new Error(`${method}: ${JSON.stringify(response.error)}`))

        return response.result ?? null
      })
    yield* phase(
      'MCP initialize',
      request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: options.client, version: '1.0.0' } }),
    )
    yield* Queue.offer(requests, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))

    const listTools = Effect.flatMap(request('tools/list', {}), Schema.decodeUnknownEffect(ToolsList))
    return { listTools }
  })

/** One command with its own limit: each answers in seconds, so a minute is a stop, and the report names the command. */
const within = <A, E, R>(name: string, wait: Effect.Effect<A, E, R>) =>
  wait.pipe(Effect.timeoutOrElse({ duration: '60 seconds', orElse: () => Effect.die(new Error(`\`notre ${name}\` did not answer in 60 seconds`)) }))

/** The fixture ids one channel does not reach: empty is parity, and only these ids are compared. */
const unreached = (reachable: ReadonlySet<string>) => fixture.filter(id => !reachable.has(id))

describe('the installed surface reaches every channel', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'a fixture plugin exposes two operations that the CLI tree, MCP tools/list and the owner tools.list all reach',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = path.resolve(import.meta.dirname, '..', '..', '..')
          const node = globalThis.process.execPath
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-surface-parity-' })
          const home = path.join(scratch, 'home')
          const project = path.join(scratch, 'project')
          const source = path.join(scratch, 'surface')
          yield* fs.makeDirectory(home, { recursive: true })
          yield* fs.makeDirectory(project, { recursive: true })
          for (const [name, text] of Object.entries(fixtureFiles)) {
            yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
            yield* fs.writeFileString(path.join(source, name), text)
          }
          const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project, NOTRECODE_OPEN: '0' }
          const phase = phaseLogger()
          const notre = (...args: ReadonlyArray<string>) => {
            const name = args.includes('--remote-url') ? 'remote tools.list' : args.map(arg => (arg === source ? '<fixture>' : arg)).join(' ')
            return phase(name, within(name, runCliIn({ home, project, args, env })), true)
          }

          // Installing is the step every channel follows; `plugins info` names the operations it now serves.
          const installed = yield* notre('plugins', 'install', source, '--grant', 'trusted')
          assert.isTrue(installed.success, installed.output)
          const info = yield* notre('plugins', 'info', 'surface')
          assert.isTrue(info.success, info.output)
          for (const id of fixture) assert.include(info.stdout, id)

          // The CLI: the root tree names the group, `guide commands` names the operation behind each command, and the
          // command runs. A profile's group list and command count are not asserted: they move with every plugin.
          const tree = yield* notre('--help', '--all')
          assert.isTrue(tree.success, tree.output)
          assert.match(tree.stdout, new RegExp(`^  ${group}\\b`, 'mu'), 'the root tree lists the new group')
          const groupHelp = yield* notre('help', group, '--all')
          assert.isTrue(groupHelp.success, groupHelp.output)
          for (const id of fixture) assert.include(groupHelp.stdout, id.split('.')[1] ?? '', 'the group lists both commands')
          const guide = yield* notre('guide', 'commands', group, '--json')
          assert.isTrue(guide.success, guide.output)
          const rows = Schema.decodeUnknownSync(Guide)(guide.stdout)
          const cli = new Set(rows.flatMap(row => row.target.operations ?? []))
          assert.deepStrictEqual(unreached(cli), [], 'the CLI lists the command behind every fixture operation')
          const ran = yield* notre('--json', group, 'alpha')
          assert.isTrue(ran.success, ran.output)
          assert.strictEqual(JSON.parse(ran.stdout), 'alpha', 'the generated command runs the installed operation')

          // MCP: a client that reads the flat list. `tools/list` names an operation exactly as the catalog does.
          const agent = yield* mcpSession({ node, root, env, client: 'claude-code' }, phase)
          const mcp = new Set((yield* phase('MCP tools/list', agent.listTools)).tools.map(tool => tool.name))
          assert.deepStrictEqual(unreached(mcp), [], 'MCP tools/list reaches both fixture operations')

          // The served owner: `notre serve` mints its own owner token for a loopback bind, and the CLI's remote call uses it.
          const server = yield* phase('server creation', startCli({ home, project, args: ['serve', '--port', '0'], env }))
          const url = yield* phase('server ready', within('serve --port 0', server.nextLine))
          const listed = yield* notre('--json', 'ops', 'run', 'tools.list', '{"scope":"exposed"}', '--remote-url', url)
          assert.isTrue(listed.success, listed.output)
          const owner = new Set(Schema.decodeUnknownSync(ToolCatalog)(listed.stdout).tools.map(tool => tool.operation))
          assert.deepStrictEqual(unreached(owner), [], 'the served owner tools.list reaches both fixture operations')

          yield* recordOutput({
            directory: 'apps/cli/artifacts',
            name: 'surface-parity',
            command:
              'notre plugins install <fixture>, then notre --help --all, notre guide commands surfaceparity --json, notre mcp serve (claude-code) and notre serve + ops run tools.list',
            text: [
              `notre --help --all → ${group} listed; the tree’s own group count and the catalog’s total are not asserted`,
              `notre guide commands ${group} --json → ${rows.map(row => `${row.path} = ${(row.target.operations ?? []).join(', ')}`).join('; ')}`,
              `notre mcp serve (claude-code) tools/list → ${mcp.size} tools, fixture ${unreached(mcp).length === 0 ? 'present' : 'missing'}`,
              `notre serve owner tools.list → ${owner.size} tools, fixture ${unreached(owner).length === 0 ? 'present' : 'missing'}`,
            ].join('\n'),
            replace: [
              [scratch, '<scratch>'],
              [url, '<url>'],
              [root, '<repo>'],
            ],
          })
        }),
      // One install, two runtime boots for the CLI table, one `notre mcp serve` and one `notre serve`: real processes on a
      // loaded machine, each answering in seconds.
      180_000,
    )
  })
})
