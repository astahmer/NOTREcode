import * as NodeHttpServerRequest from '@effect/platform-node/NodeHttpServerRequest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { McpGatewayServers } from '@notrecode/agent-runtimes'
import { guardOnServe, shellHookCommand } from '@notrecode/agent-runtimes/cli/shell-hook'
import { httpMount } from '@notrecode/agent-runtimes/http-mount'
import { runShellHook } from '@notrecode/agent-runtimes/shell-hook'
import { bufferedOutput, Caller, type CallerShape, Confirm, failure, LiveServe, Output, Server } from '@notrecode/cli-plugin'
import { Host } from '@notrecode/host'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processesPlugin } from '@notrecode/processes'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { shellGuard } from '@notrecode/tools-core/contracts'
import { layerStaticTokens, makeNodeHttpServer, makeTransportApp } from '@notrecode/transport'
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, Redacted, Ref, Schema, Stdio, Stream } from 'effect'
import { FetchHttpClient, HttpEffect, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const token = 'test-token-owner'
/** What a serve records for its home's hooks: only the process that minted it takes it. */
const password = 'server-password-1'
const connection = { url: 'http://127.0.0.1:1', token: Redacted.make(token) }

/** A refusal shaped like the local-main guard's: an `admit` deny, which the serve answers as a 403 `OperationDenied`. */
const mainGuard = definePlugin({
  id: 'main-guard',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(shellGuard).admit({
      name: 'main-guard',
      guard: input =>
        Effect.succeed(input._tag === 'Claim' && input.command.includes('bookmark set main') ? Verdict.deny('would move local main') : Verdict.allow),
    }),
  ]),
})

const owner = { participant: { id: 'owner', kind: 'human' as const }, scope: {}, owner: true }
const ownerTokens = layerStaticTokens(new Map([[token, owner]]))

/** The kernel a running serve holds: tools-core's `shell.guard`, a `sleep` limit of one, the main guard. */
const servedKernel = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'launched-shell-hook-serve-' })
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'launched-shell-hook-serve-home-' })
  const services = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))

  return yield* makeKernel([processesPlugin({ home, limits: [{ command: 'sleep', max: 1 }] }), toolsCorePlugin(), mainGuard]).pipe(Effect.provide(services))
})

/** One running serve's `POST /invoke`, in process. */
const servedFetch = Effect.gen(function* () {
  const kernel = yield* servedKernel
  const app = yield* makeTransportApp({ expose: [shellGuard.id] }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(ownerTokens))
  const handler = HttpEffect.toWebHandler(app)
  const fetch: typeof globalThis.fetch = (url, init) => handler(new Request(url, init))

  return fetch
}).pipe(Effect.provide(NodeServices.layer))

const ClaudeBash = Schema.fromJsonString(
  Schema.Struct({
    session_id: Schema.String,
    hook_event_name: Schema.String,
    tool_name: Schema.String,
    tool_use_id: Schema.String,
    tool_input: Schema.Struct({ command: Schema.String }),
  }),
)

const Deny = Schema.fromJsonString(Schema.Struct({ hookSpecificOutput: Schema.Struct({ permissionDecisionReason: Schema.String }) }))

const uncalled = Effect.die(new Error('a busy serve leaves no kernel to call'))
const noKernel: CallerShape = {
  remote: false,
  invoke: () => uncalled,
  invokeTyped: () => uncalled,
  invokeEncoded: () => uncalled,
  stream: () => Stream.fromEffect(uncalled),
  streamEncoded: () => Stream.fromEffect(uncalled),
}

describe("a launched session's Bash hook while a notre serve runs", () => {
  it.live('boots nothing of its own while a serve answers, and one only when none does', () =>
    Effect.gen(function* () {
      const prepare = shellHookCommand.prepare
      assert.isDefined(prepare)
      if (prepare === undefined) return
      const quiet = { write: () => Effect.void, line: () => Effect.void, status: () => Effect.void, diagnostic: () => Effect.void }
      const prepared = (found: Option.Option<typeof connection>) =>
        prepare({ args: {}, flags: {}, usage: 'notre agent-runtimes shell-hook' }).pipe(
          Effect.provideService(LiveServe, { connection: Effect.succeed(found), held: Effect.succeed(Option.isSome(found)) }),
          Effect.provideService(Output, quiet),
          Effect.scoped,
          Effect.provide(NodeServices.layer),
        )

      const served = yield* prepared(Option.some(connection))
      assert.strictEqual(served.boot, 'none')
      assert.deepStrictEqual(served.value, { _tag: 'Serve', connection })
      const alone = yield* prepared(Option.none())
      assert.notStrictEqual(alone.boot, 'none')
    }),
  )

  it.live.each([
    failure('`notre serve` did not answer for 2m', 'Try again.', 'timeout'),
    failure('what answers did not prove that it is the `notre serve`', 'Run `notre serve --restart`.', 'server_unproven'),
  ])('denies the command when the serve stays busy or unproven ($code): a hook that fails without an answer lets it run', found =>
    Effect.gen(function* () {
      const { prepare, run } = shellHookCommand
      if (prepare === undefined) return assert.fail('the hook decides where it runs in prepare')
      const output = yield* bufferedOutput
      const input = { args: {}, flags: {}, usage: 'notre agent-runtimes shell-hook' }
      const stdin = Schema.encodeSync(ClaudeBash)({
        session_id: 's',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'busy-1',
        tool_input: { command: 'jj bookmark set main' },
      })
      yield* Effect.gen(function* () {
        const prepared = yield* prepare(input)
        assert.strictEqual(prepared.boot, 'none', 'no second program beside a busy serve')
        yield* run({ ...input, prepared: prepared.value })
      }).pipe(
        Effect.provideService(LiveServe, { connection: Effect.fail(found), held: Effect.succeed(true) }),
        Effect.provideService(Caller, noKernel),
        Effect.provideService(Confirm, () => uncalled),
        Effect.provideService(Server, { invoke: () => uncalled }),
        Effect.provide(Layer.mergeAll(output.layer, Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(stdin)) }))),
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      )
      const denied = Schema.decodeUnknownSync(Deny)((yield* output.stdout).trim())
      assert.include(denied.hookSpecificOutput.permissionDecisionReason, `${found.message}. ${found.hint}`)
    }),
  )

  it.live(
    'counts every hook call against the one limit the serve holds, and carries its refusals back',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fetch = yield* servedFetch
          const hook = (event: 'PreToolUse' | 'PostToolUse', toolUseId: string, command: string) =>
            runShellHook(
              Schema.encodeSync(ClaudeBash)({ session_id: 's', hook_event_name: event, tool_name: 'Bash', tool_use_id: toolUseId, tool_input: { command } }),
              { guard: guardOnServe(connection), explain: error => ({ message: error.message, hint: error.hint }) },
            ).pipe(
              Effect.map(answer => answer.printed),
              Effect.provideService(FetchHttpClient.Fetch, fetch),
            )
          const reasonOf = (printed: string | undefined) => Schema.decodeUnknownSync(Deny)(printed ?? '').hookSpecificOutput.permissionDecisionReason

          assert.isUndefined(yield* hook('PreToolUse', 'call-1', 'sleep 30'))
          assert.include(reasonOf(yield* hook('PreToolUse', 'call-2', 'sleep 30')), 'sleep is limited to 1 at a time')
          assert.isUndefined(yield* hook('PostToolUse', 'call-1', 'sleep 30'))
          assert.isUndefined(yield* hook('PreToolUse', 'call-2', 'sleep 30'))

          assert.include(reasonOf(yield* hook('PreToolUse', 'call-3', 'jj bookmark set main -r @')), 'would move local main')
          assert.isUndefined(yield* hook('PreToolUse', 'call-4', 'jj status'))
        }),
      ),
    20_000,
  )
})

/** What the CLI hook prints when it refuses. */
const refusal = JSON.stringify({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'would move local main' },
})
const reasonOf = (printed: string) => Schema.decodeUnknownSync(Deny)(printed.trim()).hookSpecificOutput.permissionDecisionReason

/** A scratch home whose hook script runs under `shell`, with a stand-in for the CLI hook that logs each start. */
const scriptHome = Effect.fn(function* (shell: string, options: { readonly shellHookWait?: number } = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'launched-shell-hook-script-' })
  const pid = (yield* Host).pid
  yield* fs.makeDirectory(path.join(home, 'servers'), { recursive: true })
  const record = (url: string, says: { readonly pid?: number; readonly password?: string } = {}) =>
    fs.writeFileString(path.join(home, 'servers', 'served.json'), JSON.stringify({ schema: 3, pid, url, password, ...says }))
  const fallback = path.join(home, 'cli-hook.sh')
  /** Stands in for the CLI hook (`notre agent-runtimes shell-hook`): it logs that it ran, which a boot would cost. */
  const cliHook = (body: string) => fs.writeFileString(fallback, `#!/bin/sh\necho booted >> "$NOTRECODE_HOME/cli-hook.log"\n${body}\n`, { mode: 0o755 })
  yield* cliHook('cat >/dev/null')
  const command = McpGatewayServers.for({ home, host: { execPath: fallback, script: undefined }, shellHook: true, ...options }).shellHookScript ?? ''
  // A curl first on PATH is often a wrapped, slower one: the hook leaves it alone.
  const bin = path.join(home, 'bin')
  yield* fs.makeDirectory(bin)
  yield* fs.writeFileString(path.join(bin, 'curl'), '#!/bin/sh\necho used >> "$HOOK_HOME/path-curl.log"\nexit 7\n', { mode: 0o755 })
  const hook = (event: 'PreToolUse' | 'PostToolUse', toolUseId: string, bash: string) =>
    spawner.string(
      ChildProcess.make(shell, ['-c', command], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOOK_HOME: home },
        extendEnv: true,
        stdin: {
          stream: Stream.make(
            new TextEncoder().encode(
              Schema.encodeSync(ClaudeBash)({
                session_id: 's',
                hook_event_name: event,
                tool_name: 'Bash',
                tool_use_id: toolUseId,
                tool_input: { command: bash },
              }),
            ),
          ),
          endOnDone: true,
        },
      }),
    )
  const markerFile = (toolUseId: string) => path.join(home, 'servers', 'shell-hook', toolUseId)
  const booted = fs.readFileString(path.join(home, 'cli-hook.log')).pipe(
    Effect.map(log => log.trim().split('\n').length),
    Effect.orElseSucceed(() => 0),
  )
  /** A server at a port of its own, named in the home's record. */
  const serve = (app: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest>) =>
    Effect.gen(function* () {
      const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
      yield* server.serve(app)
      yield* record(HttpServer.formatAddress(server.address))
    })

  return { fs, path, home, pid, record, cliHook, hook, markerFile, booted, serve }
})

/** Ends the connection after `sent`, as a serve that dies while it answers. */
const hangUpAfter = (sent: string) =>
  Effect.map(HttpServerRequest.HttpServerRequest, request => {
    NodeHttpServerRequest.toIncomingMessage(request).socket.end(sent)

    return HttpServerResponse.empty()
  })

describe("a launched session's Bash hook as a shell script", () => {
  // `sh` is bash on macOS and Arch, which opens the connection itself; dash (Debian, Ubuntu) cannot and posts with curl.
  it.live.each(['/bin/sh', '/bin/dash'])(
    'asks the serve without booting the CLI or the curl on PATH, posts nothing after a call that holds no slot, and boots only once no serve answers (%s)',
    shell =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          if (!(yield* fs.exists(shell))) return
          const kernel = yield* servedKernel
          const { path, home, record, cliHook, hook, markerFile, booted } = yield* scriptHome(shell)
          /** The hook's route as the serve that minted `taken` mounts it. */
          const mounted = (taken: string) =>
            httpMount({
              kernel,
              prefix: '/agent-runtimes/shell-hook',
              entry: undefined,
              participant: owner.participant,
              authenticate: layerStaticTokens(new Map([[taken, owner]])),
              resolveSecret: () => Effect.succeed(undefined),
            })
          const route = yield* mounted(password)
          if (route === undefined) return assert.fail('the shell hook route is mounted while the plugin is on')
          const requests = yield* Ref.make(0)
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          yield* server.serve(Effect.tap(route.app, () => Ref.update(requests, count => count + 1)))
          yield* fs.makeDirectory(path.join(home, 'secrets'), { recursive: true })
          yield* record(HttpServer.formatAddress(server.address))
          yield* fs.writeFileString(path.join(home, 'secrets', 'SERVER_OWNER'), `${token}\n`, { mode: 0o600 })
          const marker = (toolUseId: string) => fs.exists(markerFile(toolUseId))

          assert.strictEqual(yield* hook('PreToolUse', 'call-1', 'sleep 30'), '')
          assert.isTrue(yield* marker('call-1'))
          assert.include(reasonOf(yield* hook('PreToolUse', 'call-2', 'sleep 30')), 'sleep is limited to 1 at a time')

          assert.strictEqual(yield* hook('PreToolUse', 'call-3', 'echo hi'), '')
          assert.isFalse(yield* marker('call-3'))
          const beforeUnheldPost = yield* Ref.get(requests)
          assert.strictEqual(yield* hook('PostToolUse', 'call-3', 'echo hi'), '')
          assert.strictEqual(yield* Ref.get(requests), beforeUnheldPost)

          assert.strictEqual(yield* hook('PostToolUse', 'call-1', 'sleep 30'), '')
          assert.isFalse(yield* marker('call-1'))
          assert.strictEqual(yield* hook('PreToolUse', 'call-2', 'sleep 30'), '')

          assert.include(reasonOf(yield* hook('PreToolUse', 'call-4', 'jj bookmark set main -r @')), 'would move local main')
          // A command quoting a Post event's field is still a Pre: the text arrives escaped, so the guard still sees it.
          assert.include(
            reasonOf(yield* hook('PreToolUse', 'call-5', `echo '"hook_event_name":"PostToolUse"' && jj bookmark set main -r @`)),
            'would move local main',
          )
          // The length sent counts bytes, so neither long nor non-ASCII text cuts the command the guard reads.
          assert.include(reasonOf(yield* hook('PreToolUse', 'call-6', `echo ${'é𝄞'.repeat(20_000)} && jj bookmark set main -r @`)), 'would move local main')
          assert.isFalse(yield* fs.exists(path.join(home, 'path-curl.log')))
          assert.isFalse(yield* fs.exists(path.join(home, 'cli-hook.log')))

          // A serve that restarts in the middle of a call hangs up before its answer, or inside it. Neither lets the command
          // past: the CLI hook is asked, and its refusal is the one printed.
          yield* cliHook(`grep -q "bookmark set main" && echo '${refusal}'\nexit 0`)
          const asked = yield* Ref.make(0)
          const dying = (app: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest>) =>
            Effect.gen(function* () {
              const restarting = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
              yield* restarting.serve(
                Effect.andThen(
                  Ref.update(asked, count => count + 1),
                  app,
                ),
              )
              yield* record(HttpServer.formatAddress(restarting.address))
              assert.include(reasonOf(yield* hook('PreToolUse', 'call-7', 'jj bookmark set main -r @')), 'would move local main')
            }).pipe(Effect.scoped)
          yield* dying(
            Effect.map(HttpServerRequest.HttpServerRequest, request => {
              NodeHttpServerRequest.toIncomingMessage(request).socket.destroy()

              return HttpServerResponse.empty()
            }),
          )
          assert.deepStrictEqual([yield* Ref.get(asked), yield* booted], [1, 1])
          yield* dying(Effect.succeed(HttpServerResponse.stream(Stream.make(new TextEncoder().encode('{"hook')), { headers: { 'content-length': '400' } })))
          assert.deepStrictEqual([yield* Ref.get(asked), yield* booted], [2, 2])

          // The next call finds the serve at its new address, with its new password, and asks it again.
          const restarted = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          const next = yield* mounted('server-password-2')
          if (next === undefined) return assert.fail('the shell hook route is mounted while the plugin is on')
          yield* restarted.serve(next.app)
          yield* record(HttpServer.formatAddress(restarted.address), { password: 'server-password-2' })
          assert.include(reasonOf(yield* hook('PreToolUse', 'call-8', 'jj bookmark set main -r @')), 'would move local main')
          assert.strictEqual(yield* booted, 2)

          yield* record('http://127.0.0.1:1')
          assert.strictEqual(yield* hook('PreToolUse', 'call-9', 'echo hi'), '')
          assert.strictEqual(yield* booted, 3)

          // Another program on the port a serve left. While the record names a dead process it hears nothing; when the
          // process id was reused too, it hears a password no running serve takes.
          const heard: Array<string> = []
          const listener = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          yield* listener.serve(
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest
              heard.push(`${JSON.stringify(Object.entries(request.headers))}\n${yield* request.text}`)

              return HttpServerResponse.empty({ status: 401 })
            }).pipe(Effect.orDie),
          )
          const taken = HttpServer.formatAddress(listener.address)
          yield* record(taken, { pid: 2 ** 30 })
          assert.strictEqual(yield* hook('PreToolUse', 'call-10', 'echo hi'), '')
          assert.deepStrictEqual([heard.length, yield* booted], [0, 4])
          yield* record(taken)
          assert.strictEqual(yield* hook('PreToolUse', 'call-11', 'echo hi'), '')
          assert.deepStrictEqual([heard.length, yield* booted], [1, 5])
          assert.include(heard[0], password)
          assert.notInclude(heard[0], token)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  // `wait` is one second here, so a serve that says nothing costs the scene that second and no more.
  it.live.each(['/bin/sh', '/bin/dash'])(
    'starts no CLI beside a serve that is alive and slow: its answer is waited for, and past the limit the command is refused (%s)',
    shell =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!(yield* (yield* FileSystem.FileSystem).exists(shell))) return
          const slow = yield* scriptHome(shell)
          const asked = yield* Deferred.make<void>()
          const answer = yield* Deferred.make<void>()
          yield* slow.serve(Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer)), Effect.as(HttpServerResponse.text(refusal))))
          const waiting = yield* Effect.forkScoped(slow.hook('PreToolUse', 'call-1', 'jj bookmark set main -r @'))
          yield* Deferred.await(asked)
          yield* Deferred.succeed(answer, undefined)
          assert.strictEqual(reasonOf(yield* Fiber.join(waiting)), 'would move local main')
          assert.strictEqual(yield* slow.booted, 0)

          const silent = yield* scriptHome(shell, { shellHookWait: 1 })
          const ended = yield* Deferred.make<void>()
          yield* silent.serve(Effect.as(Deferred.await(ended), HttpServerResponse.empty()))
          assert.include(reasonOf(yield* silent.hook('PreToolUse', 'call-2', 'echo hi')), 'gave no answer within 1 seconds')
          yield* silent.fs.makeDirectory(silent.path.dirname(silent.markerFile('call-3')))
          yield* silent.fs.writeFileString(silent.markerFile('call-3'), '')
          assert.strictEqual(yield* silent.hook('PostToolUse', 'call-3', 'sleep 30'), '')
          assert.strictEqual(yield* silent.booted, 0)
          // The server waits for its open requests when it closes.
          yield* Deferred.succeed(ended, undefined)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live.each(['/bin/sh', '/bin/dash'])(
    'starts the CLI once the serve is gone, at most two at a time, and none for a call that only gives its slot back (%s)',
    shell =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!(yield* (yield* FileSystem.FileSystem).exists(shell))) return
          const gone = yield* scriptHome(shell)
          yield* gone.record('http://127.0.0.1:1')
          const log = gone.path.join(gone.home, 'running.log')
          // The stand-in takes 0.3 s, as a CLI takes time to boot, so hooks that start it together are seen together.
          yield* gone.cliHook('echo + >> "$NOTRECODE_HOME/running.log"; cat >/dev/null; sleep 0.3; echo - >> "$NOTRECODE_HOME/running.log"')
          const calls = ['a', 'b', 'c', 'd', 'e', 'f']
          const printed = yield* Effect.forEach(calls, id => gone.hook('PreToolUse', id, 'echo hi'), { concurrency: 'unbounded' })
          assert.deepStrictEqual(
            printed,
            calls.map(() => ''),
          )
          assert.strictEqual(yield* gone.booted, calls.length)
          let running = 0
          let most = 0
          for (const line of (yield* gone.fs.readFileString(log)).trim().split('\n')) {
            running += line === '+' ? 1 : -1
            most = Math.max(most, running)
          }
          assert.isAtMost(most, 2)

          // The CLI left a marker for each call: the slot went with the process that held it.
          assert.isTrue(yield* gone.fs.exists(gone.markerFile('a')))
          assert.strictEqual(yield* gone.hook('PostToolUse', 'a', 'echo hi'), '')
          assert.strictEqual(yield* gone.booted, calls.length)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live.each(['/bin/sh', '/bin/dash'])(
    'asks the serve that came back while it waits for its turn to start the CLI (%s)',
    shell =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!(yield* (yield* FileSystem.FileSystem).exists(shell))) return
          const back = yield* scriptHome(shell)
          // Two hooks of this home hold both turns for the whole scene.
          for (const turn of [1, 2]) yield* back.fs.writeFileString(back.path.join(back.home, 'servers', `shell-hook-cli-${turn}`), `${back.pid}\n`)
          const refused = yield* Deferred.make<void>()
          yield* back.serve(Effect.as(Deferred.succeed(refused, undefined), HttpServerResponse.empty({ status: 401 })))
          const waiting = yield* Effect.forkScoped(back.hook('PreToolUse', 'call-1', 'jj bookmark set main -r @'))
          yield* Deferred.await(refused)
          yield* back.serve(Effect.succeed(HttpServerResponse.text(refusal)))
          assert.strictEqual(reasonOf(yield* Fiber.join(waiting)), 'would move local main')
          assert.strictEqual(yield* back.booted, 0)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live.each(['/bin/sh', '/bin/dash'])(
    'refuses the command when the CLI fails, and never reads an answer cut inside its headers as a pass (%s)',
    shell =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!(yield* (yield* FileSystem.FileSystem).exists(shell))) return
          const broken = yield* scriptHome(shell)
          yield* broken.cliHook('exit 1')
          for (const sent of ['', 'HTTP/1.1 200 OK\r\n', 'HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n']) {
            yield* broken.serve(hangUpAfter(sent))
            assert.include(reasonOf(yield* broken.hook('PreToolUse', 'call-1', 'echo hi')), 'could not start on its own', JSON.stringify(sent))
          }
          assert.strictEqual(yield* broken.booted, 3)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )
})
