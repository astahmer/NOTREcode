import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runShellHook } from '@notrecode/agent-runtimes/shell-hook'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeKernel } from '@notrecode/kernel/kernel'
import { processesPlugin } from '@notrecode/processes'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { shellGuard } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { localMainGuardContributions } from '../src/local-main-guard.ts'

/** The guards a launched session's hook meets: tools-core's `shell.guard`, the local-main guard, a `sleep` limit of one. */
const installation = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'launched-shell-guard-' })
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'launched-shell-guard-home-' })
  const services = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))
  const localMain = definePlugin({ id: 'local-main-guard', version: '1.0.0', setup: Effect.succeed(localMainGuardContributions({ fs, path })) })
  const kernel = yield* makeKernel([processesPlugin({ home, limits: [{ command: 'sleep', max: 1 }] }), toolsCorePlugin(), localMain]).pipe(
    Effect.provide(services),
  )

  return (stdin: typeof ClaudeBash.Type) =>
    runShellHook(Schema.encodeSync(Schema.fromJsonString(ClaudeBash))(stdin), {
      guard: input => kernel.invoke(shellGuard, input),
      explain: error => (error._tag === 'OperationDenied' ? { message: error.reason, hint: error.hint ?? '' } : { message: error._tag, hint: '' }),
    }).pipe(Effect.map(answer => answer.printed))
}).pipe(Effect.provide(NodeServices.layer))

/** The stdin Claude Code hands a Bash hook (`--settings` from `claudeShellHookSettings`). */
const ClaudeBash = Schema.Struct({
  session_id: Schema.String,
  hook_event_name: Schema.String,
  tool_name: Schema.String,
  tool_use_id: Schema.String,
  tool_input: Schema.Struct({ command: Schema.String }),
})

const bash = (event: 'PreToolUse' | 'PostToolUse', toolUseId: string, command: string) => ({
  session_id: 'session-1',
  hook_event_name: event,
  tool_name: 'Bash',
  tool_use_id: toolUseId,
  tool_input: { command },
})

const Deny = Schema.Struct({
  hookSpecificOutput: Schema.Struct({
    hookEventName: Schema.Literal('PreToolUse'),
    permissionDecision: Schema.Literal('deny'),
    permissionDecisionReason: Schema.String,
  }),
})
const reasonOf = (printed: string | undefined) => {
  assert.isDefined(printed)
  return Schema.decodeUnknownSync(Schema.fromJsonString(Deny))(printed ?? '').hookSpecificOutput.permissionDecisionReason
}

describe("a launched Claude Code session's Bash hook", () => {
  it.live(
    'refuses a command that moves local main, and lets an ordinary one run',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const hook = yield* installation
          assert.include(reasonOf(yield* hook(bash('PreToolUse', 'call-1', 'jj bookmark set main -r @'))), 'main')
          assert.include(reasonOf(yield* hook(bash('PreToolUse', 'call-2', 'cd repo && git branch -f main HEAD'))), 'main')
          assert.isUndefined(yield* hook(bash('PreToolUse', 'call-3', 'jj status')))
        }),
      ),
    20_000,
  )

  it.live(
    'refuses a command over its spawn limit until the call holding the slot ends',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const hook = yield* installation
          assert.isUndefined(yield* hook(bash('PreToolUse', 'call-1', 'sleep 30')))
          const refused = reasonOf(yield* hook(bash('PreToolUse', 'call-2', 'sleep 30')))
          assert.include(refused, 'sleep is limited to 1 at a time')
          assert.include(refused, 'notre host end-surplus')

          assert.isUndefined(yield* hook(bash('PostToolUse', 'call-1', 'sleep 30')))
          assert.isUndefined(yield* hook(bash('PreToolUse', 'call-2', 'sleep 30')))
        }),
      ),
    20_000,
  )

  it.effect('denies a hook input it cannot read instead of letting the command through', () =>
    Effect.gen(function* () {
      const answer = yield* runShellHook('not json', {
        guard: () => Effect.die('the guard is not asked about an unreadable input'),
        explain: () => ({ message: '', hint: '' }),
      })
      assert.include(reasonOf(answer.printed), 'could not read')
    }),
  )
})
