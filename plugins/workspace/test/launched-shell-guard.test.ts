import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runShellHook } from '@notrecode/agent-runtimes/shell-hook'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeKernel } from '@notrecode/kernel/kernel'
import { processesPlugin } from '@notrecode/processes'
import { approvalsPlugin, ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { shellGuard, shellRun } from '@notrecode/tools-core/contracts'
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

/**
 * The same guards under a thread whose approval mode is full access: the mode lets a call through its approval card
 * unasked, and the guard still refuses the command before anything runs. The caller is an agent in that thread, not the
 * person (approvals exempts a person's own calls), so the mode the card resolves is the one under test.
 */
const fullAccessThread = 'thread-full-access'

const fullAccessInstallation = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'launched-shell-guard-full-' })
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'launched-shell-guard-full-home-' })
  // The guard holds a repository the landing queue lands into: its marker at the root `shell.run` resolves from its cwd.
  yield* fs.makeDirectory(path.join(root, '.jj'), { recursive: true })
  yield* fs.makeDirectory(path.join(root, 'tooling', 'land-queue'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'tooling', 'land-queue', 'landq.sh'), '')
  const services = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))
  const localMain = definePlugin({ id: 'local-main-guard', version: '1.0.0', setup: Effect.succeed(localMainGuardContributions({ fs, path })) })
  const kernel = yield* makeKernel([
    processesPlugin({ home, limits: [{ command: 'sleep', max: 1 }] }),
    toolsCorePlugin(),
    approvalsPlugin({ threads: { [fullAccessThread]: 'full-access' } }),
    localMain,
  ]).pipe(Effect.provide(services))
  const as: Invocation = {
    participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
    scope: { thread: fullAccessThread, project: root },
    correlationId: 'run-full-access',
  }

  return {
    root,
    as,
    kernel,
    fs,
    path,
    hook: (stdin: typeof ClaudeBash.Type) =>
      runShellHook(Schema.encodeSync(Schema.fromJsonString(ClaudeBash))(stdin), {
        guard: input => kernel.invoke(shellGuard, input).pipe(withInvocation(as)),
        explain: error => (error._tag === 'OperationDenied' ? { message: error.reason, hint: error.hint ?? '' } : { message: error._tag, hint: '' }),
      }).pipe(Effect.map(answer => answer.printed)),
  }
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
          assert.include(refused, 'notre machine end-surplus')

          assert.isUndefined(yield* hook(bash('PostToolUse', 'call-1', 'sleep 30')))
          assert.isUndefined(yield* hook(bash('PreToolUse', 'call-2', 'sleep 30')))
        }),
      ),
    20_000,
  )

  it.live(
    'sends direct pull request writes through the checked landing operations even with full access',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { root, as, kernel, hook, fs, path } = yield* fullAccessInstallation
          const marker = path.join(root, 'ran.txt')
          for (const [verb, operation] of [
            ['close', 'landing.closePullRequest'],
            ['merge', 'landing.enqueue'],
          ] as const) {
            // Even a broken guard cannot reach GitHub. The gh path does not exist in this scratch folder.
            const command = `touch ${marker} && ./gh pr ${verb} 12`
            assert.include(reasonOf(yield* hook(bash('PreToolUse', verb, command))), operation)
            const refused = yield* kernel.invoke(shellRun, { command }).pipe(withInvocation(as), Effect.flip)
            assert.strictEqual(refused._tag, 'OperationDenied')
            assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', operation)
            assert.isFalse(yield* fs.exists(marker))
          }
          assert.isUndefined(yield* hook(bash('PreToolUse', 'view', 'gh pr view 12')))
          const other = path.join(root, 'other')
          yield* fs.makeDirectory(path.join(other, '.git'), { recursive: true })
          const claim = { _tag: 'Claim', key: 'other', cwd: other, command: 'gh pr close 12' } as const
          const allowed = yield* kernel.invoke(shellGuard, claim).pipe(withInvocation(as))
          assert.strictEqual(allowed._tag, 'Allowed')
          yield* kernel.invoke(shellGuard, { _tag: 'Release', key: 'other' }).pipe(withInvocation(as))
        }),
      ),
    20_000,
  )

  it.live(
    'refuses a guarded command on a full-access thread, and the command never runs',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { root, as, kernel, hook, fs, path } = yield* fullAccessInstallation
          const marker = path.join(root, 'ran.txt')
          const command = `touch ${marker} && jj bookmark set main -r @`
          // The hook a launched CLI runs before its own Bash tool: the guard refuses, so the CLI never runs the command.
          assert.include(reasonOf(yield* hook(bash('PreToolUse', 'call-1', command))), 'main')
          // The same command through shell.run on that thread: refused at admit, never spawned.
          const refused = yield* kernel.invoke(shellRun, { command }).pipe(withInvocation(as), Effect.flip)
          assert.strictEqual(refused._tag, 'OperationDenied')
          assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', 'main')
          assert.isFalse(yield* fs.exists(marker), 'the command did not run')
          // A command the guards allow does run on the same thread: the refusal is the guard's, not the mode's.
          const ran = yield* kernel.invoke(shellRun, { command: `touch ${marker}` }).pipe(withInvocation(as))
          assert.strictEqual(ran._tag, 'Completed')
          assert.strictEqual(ran._tag === 'Completed' ? ran.exitCode : null, 0)
          assert.isTrue(yield* fs.exists(marker))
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
