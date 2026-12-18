import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { McpGatewayServers } from '@notrecode/agent-runtimes'
import { guardOnServe, shellHookCommand } from '@notrecode/agent-runtimes/cli/shell-hook'
import { httpMount } from '@notrecode/agent-runtimes/http-mount'
import { runShellHook } from '@notrecode/agent-runtimes/shell-hook'
import { LiveServe, Output } from '@notrecode/cli-plugin'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processesPlugin } from '@notrecode/processes'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { shellGuard } from '@notrecode/tools-core/contracts'
import { layerStaticTokens, makeNodeHttpServer, makeTransportApp } from '@notrecode/transport'
import { Effect, FileSystem, Layer, Option, Path, Redacted, Ref, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpEffect, HttpServer } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const token = 'test-token-owner'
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
      assert.strictEqual(served.value, connection)
      const alone = yield* prepared(Option.none())
      assert.notStrictEqual(alone.boot, 'none')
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

describe("a launched session's Bash hook as a shell script", () => {
  it.live(
    'asks the serve over curl without booting the CLI, posts nothing after a call that holds no slot, and boots only once no serve answers',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const kernel = yield* servedKernel
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'launched-shell-hook-script-' })
          const route = yield* httpMount({
            kernel,
            prefix: '/agent-runtimes/shell-hook',
            entry: undefined,
            participant: owner.participant,
            authenticate: ownerTokens,
            resolveSecret: () => Effect.succeed(undefined),
          })
          if (route === undefined) return assert.fail('the shell hook route is mounted while the plugin is on')
          const requests = yield* Ref.make(0)
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          yield* server.serve(Effect.tap(route.app, () => Ref.update(requests, count => count + 1)))
          const record = (url: string) => fs.writeFileString(path.join(home, 'servers', 'served.json'), JSON.stringify({ schema: 3, pid: 1, url }))
          yield* fs.makeDirectory(path.join(home, 'servers'), { recursive: true })
          yield* fs.makeDirectory(path.join(home, 'secrets'), { recursive: true })
          yield* record(HttpServer.formatAddress(server.address))
          yield* fs.writeFileString(path.join(home, 'secrets', 'SERVER_OWNER'), `${token}\n`, { mode: 0o600 })
          // Stands in for the CLI hook (`notre agent-runtimes shell-hook`): it records that it ran, which a boot would cost.
          const fallback = path.join(home, 'cli-hook.sh')
          yield* fs.writeFileString(fallback, '#!/bin/sh\ncat >/dev/null\necho booted >> "$NOTRECODE_HOME/cli-hook.log"\n', { mode: 0o755 })
          const command = McpGatewayServers.for({ home, host: { execPath: fallback, script: undefined }, shellHook: true }).shellHook ?? ''
          const hook = (event: 'PreToolUse' | 'PostToolUse', toolUseId: string, bash: string) =>
            spawner.string(
              ChildProcess.make('/bin/sh', ['-c', command], {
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
          const reasonOf = (printed: string) => Schema.decodeUnknownSync(Deny)(printed.trim()).hookSpecificOutput.permissionDecisionReason
          const marker = (toolUseId: string) => fs.exists(path.join(home, 'servers', 'shell-hook', toolUseId))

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
          assert.isFalse(yield* fs.exists(path.join(home, 'cli-hook.log')))

          yield* record('http://127.0.0.1:1')
          assert.strictEqual(yield* hook('PreToolUse', 'call-6', 'echo hi'), '')
          assert.strictEqual(yield* fs.readFileString(path.join(home, 'cli-hook.log')), 'booted\n')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )
})
