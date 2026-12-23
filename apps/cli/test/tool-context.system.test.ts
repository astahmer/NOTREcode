import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Queue, Schema, Stream } from 'effect'
import { runChild } from '@notrecode/kernel-test/child'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { builtCli } from '@notrecode/cli-testing/served'

/**
 * The tool context each channel costs with the real harness catalog (plugins/mcp/README.md (tool surface)): `notre mcp serve` with the
 * `full` profile lists a small core plus tools.search / tools.describe / tools.call to a client without tool search, and
 * every tool to Claude Code; the web page registers the same small surface on `document.modelContext`. A tool neither
 * lists stays reachable: search finds it, describe gives its schema, tools.call runs it, end to end.
 */

const repository = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '..', '..', '..'))

/** Estimated tokens of tool definitions as a model reads them: 4 characters per token (o200k measured 4.1, plans/26). */
const tokensOf = (tools: ReadonlyArray<typeof ListedTool.Type>) =>
  Math.ceil(JSON.stringify(tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))).length / 4)

const ListedTool = Schema.Struct({ name: Schema.String, description: Schema.optionalKey(Schema.String), inputSchema: Schema.optionalKey(Schema.Json) })
const ToolsList = Schema.Struct({ tools: Schema.Array(ListedTool) })
const CallResult = Schema.Struct({
  content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
  isError: Schema.optionalKey(Schema.Boolean),
})
const Response = Schema.fromJsonString(
  Schema.Struct({ id: Schema.optionalKey(Schema.Number), result: Schema.optionalKey(Schema.Json), error: Schema.optionalKey(Schema.Json) }),
)
const decodeResponse = Schema.decodeUnknownOption(Response)

/** `notre mcp serve` over stdio as an MCP client named `client`: newline-delimited JSON-RPC, one request at a time. */
const mcpSession = (options: { readonly node: string; readonly root: string; readonly env: Readonly<Record<string, string>>; readonly client: string }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const requests = yield* Queue.unbounded<string>()
    const cli = yield* builtCli
    const child = yield* spawner.spawn(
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
    yield* request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: options.client, version: '1.0.0' } })
    yield* Queue.offer(requests, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))

    const listTools = Effect.flatMap(request('tools/list', {}), Schema.decodeUnknownEffect(ToolsList))
    const callTool = (name: string, args: typeof Schema.Json.Type) =>
      Effect.gen(function* () {
        const result = yield* Effect.flatMap(request('tools/call', { name, arguments: args }), Schema.decodeUnknownEffect(CallResult))

        return { isError: result.isError === true, text: result.content.map(block => block.text ?? '').join('') }
      })
    return { listTools, callTool }
  })

const run = (options: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}) =>
  Effect.map(runChild({ command: options.command, args: options.args, cwd: options.cwd, env: options.env, killSignal: 'SIGKILL' }), ran => ({
    ...ran,
    success: ran.exitCode === 0,
    output: `${ran.stdout}${ran.stderr}`,
  }))

const Ready = Schema.fromJsonString(Schema.Struct({ url: Schema.String, wsUrl: Schema.String }))

const firstLine = <E, R>(stream: Stream.Stream<Uint8Array, E, R>, matches: (line: string) => boolean, what: string) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter(matches),
    Stream.runHead,
    Effect.timeout('60 seconds'),
    Effect.catchTag('TimeoutError', () => Effect.die(new Error(`${what} in 60 s`))),
    Effect.flatMap(line => (Option.isSome(line) ? Effect.succeed(line.value) : Effect.die(new Error(`${what}: the process exited`)))),
  )

const PageTools = Schema.fromJsonString(
  Schema.Struct({
    tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.optionalKey(Schema.String), inputSchema: Schema.optionalKey(Schema.Json) })),
  }),
)

describe('tool context per channel', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'MCP: a client without tool search gets the core plus search/describe/call, Claude Code every tool; a hidden tool runs through tools.call',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const root = yield* repository
          const node = globalThis.process.execPath
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-tool-context-' })
          yield* fs.makeDirectory(`${scratch}/home`, { recursive: true })
          yield* fs.makeDirectory(`${scratch}/project`, { recursive: true })
          const env = { NOTRECODE_HOME: `${scratch}/home`, NOTRECODE_PROJECT: `${scratch}/project`, NOTRECODE_PROFILE: 'full', NOTRECODE_OPEN: '0' }
          const transcript: Array<string> = []

          const agent = yield* mcpSession({ node, root, env, client: 'some-agent' })
          const listed = (yield* agent.listTools).tools
          const names = listed.map(tool => tool.name)
          transcript.push(`client some-agent: tools/list → ${names.length} tools, ~${tokensOf(listed)} tokens\n${names.join('\n')}`)
          assert.isAtMost(names.length, 15, names.join(', '))
          assert.isAtMost(tokensOf(listed), 5_000)
          assert.includeMembers(names, ['tools.search', 'tools.describe', 'tools.call', 'threads.create', 'messages.send'])
          assert.notInclude(names, 'runs.list')

          const surface = yield* agent.callTool('tools.call', { operation: 'tools.surface', input: { channel: 'mcp' } })
          assert.isFalse(surface.isError, surface.text)
          const measured = Schema.decodeUnknownSync(
            Schema.fromJsonString(
              Schema.Struct({ mode: Schema.String, deferred: Schema.Number, estimatedTokens: Schema.Number, flatEstimatedTokens: Schema.Number }),
            ),
          )(surface.text)
          transcript.push(`tools.surface mcp → ${JSON.stringify(measured)}`)
          assert.strictEqual(measured.mode, 'progressive')
          assert.isAbove(measured.flatEstimatedTokens, 40_000, 'the flat list of the full profile would cost every client this much')

          const found = yield* agent.callTool('tools.search', { query: 'durable runs list states' })
          transcript.push(`tools.search "durable runs list states" →\n${found.text}`)
          assert.include(found.text, 'runs.list', 'search reaches a tool tools/list does not show')
          const described = yield* agent.callTool('tools.describe', { operations: ['runs.list'] })
          assert.include(described.text, 'inputSchema')
          const ran = yield* agent.callTool('tools.call', { operation: 'runs.list', input: {} })
          transcript.push(`tools.call runs.list → ${ran.isError ? 'error' : 'ok'}: ${ran.text.slice(0, 120)}`)
          assert.isFalse(ran.isError, ran.text)

          const claude = yield* mcpSession({ node, root, env, client: 'claude-code' })
          const everything = (yield* claude.listTools).tools
          transcript.push(
            `client claude-code: tools/list → ${everything.length} tools, ~${tokensOf(everything)} tokens (it defers them with its own tool search)`,
          )
          assert.isAtLeast(everything.length, 200)
          assert.include(
            everything.map(tool => tool.name),
            'runs.list',
          )

          yield* recordOutput({
            directory: 'apps/cli/artifacts',
            name: 'tool-context-mcp',
            command: 'notre mcp serve (profile full) as an MCP client without tool search, then as claude-code',
            text: transcript.join('\n\n'),
            replace: [
              [scratch, '<scratch>'],
              [root, '<repo>'],
            ],
          })
        }),
      // Two real `notre mcp serve` boots with every capability of the full profile (~5 s each on a loaded machine).
      120_000,
    )

    it.effect(
      'WebMCP: the page registers the core, its page actions and search/describe/call; tools.call runs a tool it did not register',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const root = yield* repository
          const node = globalThis.process.execPath
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-tool-context-web-' })
          for (const directory of ['dev-home', 'project']) yield* fs.makeDirectory(`${scratch}/${directory}`, { recursive: true })
          const dev = yield* spawner.spawn(
            ChildProcess.make(node, ['apps/web/src/dev.ts', '--port', '0', '--server-port', '0', '--home', `${scratch}/dev-home`], {
              cwd: root,
              // A fresh dev home would open `?setup` on its first visit; this page drives the shell.
              env: { NOTRECODE_OPEN: '0', NOTRECODE_WEB_SETUP_OPENS: 'never' },
              extendEnv: true,
              killSignal: 'SIGKILL',
            }),
          )
          const ready = yield* firstLine(dev.stdout, line => line.startsWith('READY '), 'the dev server printed no READY line')
          const { url, wsUrl } = Schema.decodeUnknownSync(Ready)(ready.slice('READY '.length))
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            browser => Effect.promise(() => browser.close()),
          )
          const page = yield* Effect.promise(async () => {
            const page = await browser.newPage()
            await page.goto(url)
            await page.getByRole('button', { name: 'Pair WebMCP', exact: true }).click()
            return page
          })
          const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
          if (token === null) return yield* Effect.die('The dev fixture did not include its own browser credential')
          const pairing = yield* Effect.promise(() => page.locator('#webmcp-pairing-id').innerText())
          const paired = ['--remote-url', wsUrl.replace(/^ws/u, 'http'), '--pairing', pairing]
          const cli = yield* builtCli
          const notre = (args: ReadonlyArray<string>) =>
            run({
              command: node,
              args: [cli, ...args],
              cwd: root,
              env: {
                NOTRECODE_HOME: `${scratch}/dev-home`,
                NOTRECODE_PROJECT: `${scratch}/project`,
                NOTRECODE_OPEN: '0',
                NOTRECODE_SECRET_WEB_DEV_TOKEN: token,
              },
            })

          const listed = yield* notre(['page', 'tools', ...paired, '--json'])
          assert.isTrue(listed.success, listed.output)
          const registered = Schema.decodeUnknownSync(PageTools)(listed.stdout).tools
          const names = registered.map(tool => tool.name)
          const operations = names.filter(name => !name.startsWith('page.'))
          const pageActions = registered.filter(tool => tool.name.startsWith('page.'))
          const transcript = [
            `getTools → ${registered.length} tools, ~${tokensOf(registered)} tokens: ${operations.length} operations (~${tokensOf(registered.filter(tool => !tool.name.startsWith('page.')))} tokens), ${pageActions.length} page actions (~${tokensOf(pageActions)} tokens)`,
            operations.join('\n'),
          ]
          assert.includeMembers(operations, ['tools.search', 'tools.describe', 'tools.call', 'threads.create'])
          assert.isAtMost(operations.length, 40, operations.join(', '))
          assert.notInclude(operations, 'runs.list')
          assert.include(names, 'page.state', 'page actions stay registered')

          const found = yield* notre(['page', 'call', 'tools.search', '--input', '{"query":"durable runs list states"}', ...paired])
          assert.isTrue(found.success, found.output)
          assert.include(found.stdout, 'runs.list')
          const ran = yield* notre(['page', 'call', 'tools.call', '--input', '{"operation":"runs.list","input":{}}', ...paired])
          assert.isTrue(ran.success, `tools.call ran the hidden tool through the page's own connection:\n${ran.output}`)
          transcript.push(`$ notre page call tools.call --input '{"operation":"runs.list","input":{}}' → ok`)
          yield* recordOutput({
            directory: 'apps/cli/artifacts',
            name: 'tool-context-webmcp',
            command: 'the dev app (default profile) in Chromium with WebMCP: what the page registers',
            text: transcript.join('\n\n'),
            replace: [
              [scratch, '<scratch>'],
              [url, 'http://127.0.0.1:<dev-port>'],
              [pairing, '<pairing>'],
              [wsUrl.replace(/^ws/u, 'http'), '<server-origin>'],
            ],
          })
        }),
      // One dev server, one Chromium and three one-shot `notre` boots: real processes and a browser on a loaded machine.
      180_000,
    )
  })
})
