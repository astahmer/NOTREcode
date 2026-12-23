import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { AssistScopes, Invites, type Invite } from '@notrecode/assist'
import { makeKernel } from '@notrecode/kernel/kernel'
import { mcpPlugin } from '@notrecode/mcp/plugin'
import { serveRelay } from '@notrecode/relay/node'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { ConfigProvider, Duration, Effect, Fiber, FileSystem, Layer, Option, Path, Schedule, Schema, type Scope, Stream } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Socket } from 'effect/socket'
import { type CliResult, type CliStream, runCliIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { builtCli } from '@notrecode/cli-testing/served'

/**
 * `notre assist` and `notre get-help --join` together: the helper starts a session for a machine with nothing installed, the
 * host runs the line, and both sides meet through the helper's relay. No GitHub download happens here: the one-liner is
 * parsed, not executed (its script is proven against a local file server in `plugins/assist/test/invite.test.ts`), and
 * the release server only answers `SHA256SUMS`.
 */

const relayEnvironment = Layer.mergeAll(NodeServices.layer, Socket.layerWebSocketConstructorGlobal)

type TestServices = Layer.Success<typeof relayEnvironment> | Scope.Scope

const live = (name: string, test: () => Effect.Effect<void, unknown, TestServices>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(relayEnvironment), Effect.orDie), timeout)

const settle = (home: string, project: string, args: ReadonlyArray<string>): Effect.Effect<CliResult> => runCliIn({ home, project, args })

/** Points a scratch installation at the loopback relay, the way `notre config set` does for a real one. */
const installRelay = (dirs: Scratch, relay: { readonly wsUrl: string }) =>
  Effect.gen(function* () {
    for (const [key, value] of [
      ['relay.enabled', 'true'],
      ['relay.url', relay.wsUrl],
      ['relay.appUrl', 'https://app.notrecode.test/'],
    ] as const) {
      const result = yield* settle(dirs.home, dirs.project, ['config', 'set', key, value])
      if (!result.success) throw new Error(`notre config set ${key} failed: ${result.output}`)
    }
  })

const awaitStatus = (stream: CliStream, needle: string, seconds = 20) =>
  stream.stderr.pipe(Effect.repeat({ until: text => text.includes(needle), schedule: Schedule.spaced('20 millis') }), Effect.timeout(Duration.seconds(seconds)))

/** A local release server: `notre assist` reads only `SHA256SUMS` at mint time; the host never downloads in tests. */
const releaseServer = () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const sums = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'].map(name => `${'a'.repeat(64)}  notre-${name}`).join('\n')
    const baseUrl = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest

          assert.include(request.url, '/SHA256SUMS')
          return HttpServerResponse.text(sums)
        }),
      )
      return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
    }).pipe(Effect.provideContext(context))

    return { baseUrl }
  })

const blobOf = (line: string) => /get-help --join '([^']+)'/u.exec(line)?.[1]

const codeOf = (text: string) => /shows? code ([0-9A-Z]{4}-[0-9A-Z]{4})/u.exec(text)?.[1]

const SecretFields = Schema.fromJsonString(
  Schema.Struct({ credentials: Schema.Struct({ deviceId: Schema.String, seed: Schema.String, token: Schema.String }) }),
)

interface Opened {
  readonly helper: Scratch
  readonly host: Scratch
  readonly assisting: CliStream
  readonly helped: CliStream
  readonly line: string
  readonly blob: string
  readonly invite: Invite
}

/** A helper waiting for a host, and the host that ran its line: up to the point where the host compares the code. */
const openSession = (scope: 'read' | 'files' | 'shell', options: { readonly temporaryHome: boolean }) =>
  Effect.gen(function* () {
    const helper = yield* scratch
    const host = yield* scratch
    const relay = yield* serveRelay({})
    yield* installRelay(helper, relay)
    const release = yield* releaseServer()
    const assisting = yield* startCli({
      home: helper.home,
      project: helper.project,
      args: ['assist', '--name', 'mine', '--scope', scope, '--minutes', '5', '--release-url', release.baseUrl],
    })
    const line = yield* assisting.nextLine.pipe(Effect.timeout(Duration.seconds(20)))
    const blob = blobOf(line)
    if (blob === undefined) return yield* Effect.die(`the helper printed no join blob: ${line}`)
    const invite = Option.getOrThrow(Invites.decode(blob))
    yield* awaitStatus(assisting, 'Waiting for them to run it')

    // The host has no relay of its own: the invite's line decides, from the helper's peer link.
    const helped = yield* startCli({
      home: host.home,
      project: host.project,
      args: ['get-help', '--join', blob, ...(options.temporaryHome ? ['--temporary-home'] : []), '--yes'],
    })
    yield* awaitStatus(helped, 'helper mine is joining')
    yield* awaitStatus(assisting, 'session live')

    return { helper, host, assisting, helped, line, blob, invite } satisfies Opened
  })

describe('notre assist: the helper’s session for a machine with nothing installed', () => {
  live(
    'the host runs the line, the pairing comes back over the peer link, both screens show one code, and the credentials never outlive the session',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const opened = yield* openSession('read', { temporaryHome: true })
        const { assisting, helped, line, invite } = opened
        assert.strictEqual(invite.helper, 'mine')
        assert.strictEqual(invite.scope, 'read')
        assert.include(line, 'get-help --join')
        assert.include(line, 'shasum -a 256 -c')
        assert.include(line, `--join '${opened.blob}' --temporary-home`, 'the line runs the host side in a temporary home')

        // The one-liner is the whole helper side: recorded so a reader can run it by hand, with its one-time invite scrubbed.
        const linePlaceholders = [
          [opened.blob, '<invite>'] as const,
          [opened.helper.home, '<home>'] as const,
          [opened.helper.project, '<project>'] as const,
          ...[...new Set([...line.matchAll(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+/gu)].map(match => match[0]))].map((url): readonly [string, string] => [
            url,
            '<release-url>',
          ]),
        ]
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'assist-one-liner',
          command: 'notre assist --name mine --scope read --minutes 5 --release-url <release-url>',
          text: line,
          replace: linePlaceholders,
        })

        const hostCode = codeOf(yield* helped.stderr)
        const helperCode = codeOf(yield* assisting.stderr)
        assert.match(hostCode ?? '', /^[0-9A-Z]{4}-[0-9A-Z]{4}$/u)
        assert.strictEqual(helperCode, hostCode, 'the host compares the code the helper’s screen shows: one code, both screens')
        yield* helped.send('y')
        yield* awaitStatus(helped, 'session live for mine')

        // `notre assist list` reads the session the helper's process keeps: the same id, without either secret.
        const listed = yield* runCliIn({ home: opened.helper.home, project: opened.helper.project, args: ['assist', 'list'] })
        assert.isTrue(listed.success, listed.output)
        const sessionId = /sess_[0-9a-f-]{36}/u.exec(listed.stdout)?.[0] ?? ''
        assert.match(sessionId, /^sess_/u)
        // The row is one aligned line: `HELPER  SCOPE  EXPIRES  STATE  SESSION`, the granted scope and the live state in it.
        assert.match(listed.stdout, /^HELPER\s+SCOPE\s+EXPIRES\s+STATE\s+SESSION$/mu)
        assert.match(listed.stdout, /\bread\s+in \d+m\s+live\s+sess_/u)

        const fs = yield* FileSystem.FileSystem
        const file = path.join(opened.helper.home, 'assist', `${sessionId}.json`)
        assert.isTrue(yield* fs.exists(file))
        const record = Schema.decodeUnknownSync(SecretFields)(yield* fs.readFileString(file))
        assert.strictEqual(Number((yield* fs.stat(file)).mode) & 0o777, 0o600)
        const outputs = `${line}\n${yield* assisting.stderr}\n${yield* helped.stderr}`
        assert.notInclude(outputs, record.credentials.token, 'the device token is never printed')
        assert.notInclude(outputs, record.credentials.seed, 'the device seed is never printed')

        // Host stops: its device is revoked and the session ends there; the helper's q removes the credentials here.
        yield* helped.send('q')
        yield* awaitStatus(helped, 'session ended')
        const temporaryHome = /temporary installation at (\S+);/u.exec(yield* helped.stderr)?.[1] ?? ''
        assert.notStrictEqual(temporaryHome, '', 'the host says where its temporary installation lives')
        // Awaits the host command's finalizers, the temporary home's removal among them.
        yield* helped.stop
        assert.isFalse(yield* fs.exists(temporaryHome), 'the one-liner’s installation is deleted when the session ends')
        // The harness records the scratch home in its own ledger before the host runs; nothing else may appear there.
        assert.deepStrictEqual(yield* fs.readDirectory(opened.host.home), ['leftovers'], 'the host’s own home is never written')
        assert.deepStrictEqual(yield* fs.readDirectory(path.join(opened.host.home, 'leftovers')), ['owners.json'])
        const ledger = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ kind: Schema.String }))))(
          yield* fs.readFileString(path.join(opened.host.home, 'leftovers', 'owners.json')),
        )
        assert.deepStrictEqual(
          ledger.map(row => row.kind),
          ['scratch'],
          'the host home’s ledger holds only the harness’s own scratch row',
        )
        assert.isTrue(yield* fs.exists(file), 'the helper keeps what it needs while its own side still runs')
        yield* assisting.send('q')
        yield* awaitStatus(assisting, 'credentials are removed')
        assert.isFalse(yield* fs.exists(file), 'nothing credential-shaped outlives the session')
        const empty = yield* runCliIn({ home: opened.helper.home, project: opened.helper.project, args: ['assist', 'list'] })
        assert.include(empty.output, 'no live help sessions')
      }),
    // Two CLI processes, one relay, one handshake: both sides ask and answer in the same test.
    60_000,
  )

  live(
    'assist.releaseBaseUrl points the line at a mirror, and --release-url wins over it',
    () =>
      Effect.gen(function* () {
        const helper = yield* scratch
        const relay = yield* serveRelay({})
        yield* installRelay(helper, relay)
        const release = yield* releaseServer()
        const configured = yield* settle(helper.home, helper.project, ['config', 'set', 'assist.releaseBaseUrl', release.baseUrl])
        assert.isTrue(configured.success, configured.output)

        const fromSetting = yield* startCli({ home: helper.home, project: helper.project, args: ['assist'] })
        const settingLine = yield* fromSetting.nextLine.pipe(Effect.timeout(Duration.seconds(20)))
        assert.include(settingLine, `${release.baseUrl}/notre-`, 'the one-liner downloads from assist.releaseBaseUrl')
        yield* fromSetting.stop

        const flagBase = `${release.baseUrl}/flag`
        const fromFlag = yield* startCli({ home: helper.home, project: helper.project, args: ['assist', '--release-url', flagBase] })
        const flagLine = yield* fromFlag.nextLine.pipe(Effect.timeout(Duration.seconds(20)))
        assert.include(flagLine, `${flagBase}/notre-`, '--release-url wins over the configured base')
        yield* fromFlag.stop
      }),
    30_000,
  )

  live(
    'a blob that is not an invite, and a session id that does not exist, fail while naming what to do',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const bogus = yield* settle(dirs.home, dirs.project, ['get-help', '--join', 'notre-invite-1:not-base64url', '--yes'])
        assert.isFalse(bogus.success)
        assert.include(bogus.failure?.message ?? '', 'not a `notre-invite-1:` line')
        const homeless = yield* settle(dirs.home, dirs.project, ['get-help', '--temporary-home', '--yes'])
        assert.include(homeless.failure?.message ?? '', '--temporary-home needs --join')
        assert.include(homeless.failure?.hint ?? '', '--join')
        const missing = yield* settle(dirs.home, dirs.project, ['assist', 'mcp', 'sess_00000000-0000-0000-0000-000000000000'])
        assert.isFalse(missing.success)
        assert.include(missing.failure?.message ?? '', 'no live help session')
        assert.include(missing.failure?.hint ?? '', 'notre assist list')
      }),
    20_000,
  )

  live(
    'notre assist mcp lists exactly the granted operations, runs a read on the host, and turns the host’s refusal into an MCP error',
    () =>
      Effect.gen(function* () {
        // A host with NOTREcode installed runs `get-help --join` itself: no --temporary-home, so it keeps its own home.
        const opened = yield* openSession('files', { temporaryHome: false })
        yield* opened.helped.send('y')
        yield* awaitStatus(opened.helped, 'session live for mine')
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const cli = yield* builtCli
        assert.notInclude(yield* opened.helped.stderr, 'temporary installation')
        assert.isNotEmpty(yield* fs.readDirectory(opened.host.home), 'the installed host’s session lives in its own home')
        const files = yield* fs.readDirectory(path.join(opened.helper.home, 'assist'))
        const sessionId = path.basename(files[0] ?? '', '.json')

        // `notre assist mcp <session>` on stdin: the same server an MCP client spawns. Its tool list is the host's grant.
        const recording = path.join(opened.host.project, 'recording.txt')
        yield* fs.writeFileString(recording, 'the host let this be read\n')
        const calls = [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'recording', version: '1' } },
          },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fs.read', arguments: { path: recording } } },
        ]
        // The real binary with a piped stdin, the way an MCP client spawns it: the SDK reads the process's own stdin.
        const served = yield* Effect.scoped(
          Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
            const handle = yield* spawner.spawn(
              ChildProcess.make(globalThis.process.execPath, [cli, 'assist', 'mcp', sessionId], {
                cwd: opened.helper.project,
                env: { HOME: opened.helper.home, NOTRECODE_HOME: opened.helper.home, NOTRECODE_PROJECT: opened.helper.project },
                extendEnv: false,
                stdin: 'pipe',
              }),
            )
            const requests = `${calls.map(call => JSON.stringify(call)).join('\n')}\n`
            yield* Stream.run(Stream.encodeText(Stream.make(requests)), handle.stdin)
            const [exitCode, stdout] = yield* Effect.all([handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString)], { concurrency: 2 })

            return { exitCode: Number(exitCode), stdout }
          }),
        )
        // Closing stdin ends the server (its transport sees EOF): a normal end, so the process exits 0, never like a Ctrl-C.
        assert.strictEqual(served.exitCode, 0, `notre assist mcp exited ${served.exitCode} on a closed stdin`)
        assert.isTrue(yield* fs.exists(path.join(opened.helper.home, 'assist', `${sessionId}.json`)), 'the session file outlives one server run')
        const responses = served.stdout
          .split('\n')
          .filter(entry => entry.trim() !== '')
          // SAFETY: the server answers JSON-RPC, so a non-empty line is one response object; every field read is optional.
          .map(entry => JSON.parse(entry) as { id?: number; result?: { tools?: ReadonlyArray<{ name: string }>; serverInfo?: unknown } })
        const answer = new Map(responses.filter(response => response.id !== undefined).map(response => [response.id, response]))
        const tools = (answer.get(2)?.result?.tools ?? []).map(tool => tool.name)
        assert.include(tools, 'fs.read', 'the granted read is a listed tool')
        assert.notInclude(tools, 'shell.run', 'an operation the host did not grant is not listed')
        const read1 = JSON.stringify(answer.get(3)?.result ?? {})
        assert.include(read1, 'the host let this be read', 'a read runs on the host and comes back as the tool result')
        // The transcript is the three answers the client got, projected to what they prove: a full tools/list carries every input schema.
        const transcript = [
          `initialize → ${JSON.stringify(answer.get(1)?.result?.serverInfo ?? {})}`,
          `tools/list → ${tools.join(', ')}`,
          `tools/call fs.read → ${read1}`,
        ].join('\n')
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'assist-session-mcp',
          command: 'notre assist mcp <session>  (stdin: initialize, tools/list, tools/call fs.read)',
          text: transcript,
          replace: [
            [sessionId, '<session>'],
            [opened.host.project, '<host-project>'],
          ],
        })

        // A real MCP client, the same plugin `notre mcp` uses: it spawns `notre assist mcp <session>` and lists its tools.
        const kernel = yield* makeKernel([mcpPlugin({ connectTimeout: '20 seconds' })])
        const status = yield* kernel.invokeEncoded('mcp.servers.add', {
          server: {
            name: 'assist',
            transport: {
              _tag: 'Stdio',
              command: 'node',
              args: [cli, 'assist', 'mcp', sessionId],
              env: { NOTRECODE_HOME: opened.helper.home, NOTRECODE_PROJECT: opened.helper.project },
            },
          },
        })
        const listed = JSON.stringify(status)
        assert.include(listed, 'mcp.assist.fs.read')
        assert.include(listed, 'mcp.assist.fs.write', 'files scope: a change is a granted tool, and the host still answers each call')
        assert.notInclude(listed, 'mcp.assist.shell.run', 'the bridge lists what the host granted, not what a scope could')
        const granted = new Set([...AssistScopes.operations('files')].map(id => `mcp.assist.${id}`))
        const bridged = new Set(listed.match(/mcp\.assist\.[\w.]+/gu) ?? [])
        assert.deepStrictEqual(
          [...bridged].filter(id => !granted.has(id)),
          [],
          'no tool the host did not grant is listed',
        )

        const target = path.join(opened.host.project, 'helped.txt')
        yield* fs.writeFileString(target, 'the host let this be read\n')
        const ToolOutput = Schema.Struct({ text: Schema.String })
        const read = yield* kernel
          .invokeEncoded('mcp.assist.fs.read', { path: target })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ToolOutput)), Effect.timeout(Duration.seconds(20)))
        assert.include(read.text, 'the host let this be read')

        // A change is granted, but the host refuses this one: the refusal is the MCP caller's answer, not a silent skip.
        const writing = yield* kernel
          .invokeEncoded('mcp.assist.fs.write', { path: 'from-helper.txt', content: 'the host said no\n' })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ToolOutput)), Effect.timeout(Duration.seconds(30)), Effect.result, Effect.forkScoped)
        // The prompt line, not the consent screen (which also names fs.write among the scope's grants).
        yield* awaitStatus(opened.helped, '? fs.write')
        yield* opened.helped.send('n')
        const refused = yield* Fiber.join(writing)
        assert.strictEqual(refused._tag, 'Failure', 'the host’s refusal is an error at the MCP client, never a quiet success')
        const refusal = JSON.stringify(refused)
        assert.match(refusal, /host refused|denied/iu)
        assert.isFalse(yield* fs.exists(path.join(opened.host.project, 'from-helper.txt')), 'refused: the host wrote nothing')

        yield* opened.helped.send('q')
        yield* opened.assisting.send('q')
        yield* awaitStatus(opened.assisting, 'credentials are removed')
        assert.isFalse(
          yield* fs.exists(path.join(opened.helper.home, 'assist', `${sessionId}.json`)),
          'ending the session still removes the file a closed server kept',
        )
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
    // The MCP client spawns the real CLI, which boots every capability before it answers initialize; the host session is live.
    90_000,
  )
})
