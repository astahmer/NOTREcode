import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ToolFeedback, type ToolFeedbackNote } from '@notrecode/agent-loop/seams'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path, Ref, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { externalHooksPlugin, hooksApprove, hooksHistory, hooksList } from '../src/index.ts'

/**
 * A real Claude Code project's `.claude/settings.json`, copied verbatim from
 * [Donchitos/Claude-Code-Game-Studios](../../../test/fixtures/claude-project/README.md) (MIT, commit `abc0de79`), runs
 * here unmodified: its `PreToolUse` `Bash` hook refuses a `shell.run` that would commit a broken asset, and its
 * `PostToolUse` `Write|Edit` hook reports an edited asset file that is not valid JSON — both from the stdin JSON Claude
 * Code documents, both gated on a person's `hooks.approve` first.
 */

/** The two operations the fixture's hooks attach to, with the tools' real ids and input fields. */
const shellRun = defineOperation({
  id: 'shell.run',
  kind: 'mutation',
  input: Schema.Struct({ command: Schema.String, timeoutMs: Schema.optionalKey(Schema.Number) }),
  output: Schema.Struct({ exitCode: Schema.Number, stdout: Schema.String }),
})
const fsEdit = defineOperation({
  id: 'fs.edit',
  kind: 'mutation',
  input: Schema.Struct({
    path: Schema.String,
    edits: Schema.Array(Schema.Struct({ old: Schema.String, new: Schema.String })),
  }),
  output: Schema.Struct({ path: Schema.String, edits: Schema.Number }),
})

const tools = definePlugin({
  id: 'tools',
  version: '1',
  operations: [shellRun, fsEdit],
  setup: Effect.succeed([
    contribute(shellRun).impl({ name: 'echo', run: input => Effect.succeed({ exitCode: 0, stdout: `ran: ${input.command}` }) }),
    // The write is not what this proof is about: the asset on disk stays invalid JSON, which is the state the project's
    // PostToolUse hook reports on.
    contribute(fsEdit).impl({ name: 'count', run: input => Effect.succeed({ path: input.path, edits: input.edits.length }) }),
  ]),
})

const agent = agentCaller('coder', { scope: { thread: 't-1' }, correlationId: 'call-1' })
const asAgent = withInvocation(agent)

const services = Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }))

/** Runs one process and fails the test when it exits non-zero, so a setup failure names the command. */
const run = (cwd: string, command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: 'ignore' }))
        // Drain both pipes before waiting on the exit code: a full pipe would block the child.
        yield* Effect.all([Stream.decodeText(handle.stdout).pipe(Stream.mkString), Stream.decodeText(handle.stderr).pipe(Stream.mkString)], {
          concurrency: 'unbounded',
        })

        return Number(yield* handle.exitCode)
      }),
    )
    assert.strictEqual(exitCode, 0, `${command} ${args.join(' ')}`)
  })

/** The two hook scripts the approved hooks run, read from the fixture byte for byte. */
const copied = ['.claude/settings.json', '.claude/hooks/validate-commit.sh', '.claude/hooks/validate-assets.sh'] as const

/** The fixture written into a scratch project, with one broken asset staged for the project's own hooks to find. */
const claudeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fixture = import.meta.dirname
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-home-' })
  // The project's own hook compares the absolute path Claude Code sends with `pwd`, which bash reports physically. macOS
  // serves `/var/folders` through a symlink to `/private/var`, so the scratch project is named by its real path: the
  // logical one made the fixture's compare miss the file and its hook exit 0 without a word.
  const project = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-claude-project-' }))
  for (const file of copied) {
    yield* fs.makeDirectory(path.dirname(path.join(project, file)), { recursive: true })
    yield* fs.writeFileString(path.join(project, file), yield* fs.readFileString(path.join(fixture, 'fixtures', 'claude-project', file)))
  }
  yield* fs.makeDirectory(path.join(project, 'assets', 'data'), { recursive: true })
  yield* fs.writeFileString(path.join(project, 'assets', 'data', 'bad.json'), '{ not: valid json,,, }\n')
  // The project's PreToolUse hook reads what a commit would take: `git` initialized and the broken asset staged. No
  // commit is needed, and none is made — `shell.run` below never reaches a real `git`.
  yield* run(project, 'git', ['init', '-b', 'main'])
  yield* run(project, 'git', ['add', 'assets/data/bad.json'])
  const kernel = yield* makeKernel([tools, externalHooksPlugin({ home, project, settings: { sources: ['claude'] }, claudeHome: path.join(home, '.claude') })])

  return { kernel, project, fixture }
})

// Each test runs two real hook scripts, each of which starts bash, a few `git` calls and python3 (25 ms each on a loaded
// machine), plus the git setup: the 10 s default is not enough headroom for that.
const spawning = 20_000

describe('external hooks: a real Claude Code project’s hooks run unmodified', () => {
  it.live(
    'the project’s hooks are discovered from .claude/settings.json, wait for approval, then block a shell.run and report a fs.edit',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, project, fixture } = yield* claudeProject

        // Discovery: the file is one source, and the two hooks this proof exercises are listed with the operations their
        // Claude matchers select, waiting for a person.
        const listed = yield* kernel.invoke(hooksList, {})
        assert.deepStrictEqual(
          listed.sources.map(source => [source.path, source.loaded]),
          [[path.join(project, '.claude', 'settings.json'), true]],
        )
        const pre = listed.hooks.find(hook => hook.command.includes('validate-commit.sh'))
        assert.deepStrictEqual(
          { status: pre?.status, event: pre?.event, matcher: pre?.matcher, operations: pre?.operations, phases: pre?.phases },
          { status: 'pending', event: 'PreToolUse', matcher: 'Bash|PowerShell', operations: ['shell.run'], phases: ['admit', 'prepare'] },
        )
        const post = listed.hooks.find(hook => hook.command.includes('validate-assets.sh'))
        assert.deepStrictEqual(
          { status: post?.status, event: post?.event, matcher: post?.matcher, operations: post?.operations, phases: post?.phases },
          { status: 'pending', event: 'PostToolUse', matcher: 'Write|Edit', operations: ['fs.edit'], phases: ['finalize'] },
        )
        // The project's supported lifecycle hooks wait for a person; `SubagentStart` has no seam and says why.
        assert.deepStrictEqual(
          listed.hooks
            .filter(hook => ['Notification', 'PreCompact', 'SubagentStart', 'SubagentStop'].includes(hook.event))
            .map(hook => [hook.event, hook.status]),
          [
            ['Notification', 'pending'],
            ['PreCompact', 'pending'],
            ['SubagentStart', 'unsupported'],
            ['SubagentStop', 'pending'],
            ['SubagentStop', 'pending'],
          ],
        )
        assert.include(listed.hooks.find(hook => hook.event === 'SubagentStart')?.why ?? '', 'agent.run')

        // Unapproved: the hook is listed and its command does not run.
        assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'git commit -m x' }).pipe(asAgent), { exitCode: 0, stdout: 'ran: git commit -m x' })

        const approved = yield* kernel.invoke(hooksApprove, { ids: [pre?.id ?? '', post?.id ?? ''], confirm: true })
        assert.strictEqual(approved.approved.length, 2)

        // PreToolUse: the project's own message, from the stdin JSON it parses, reaches the caller as the denial.
        const denied = yield* Effect.flip(kernel.invoke(shellRun, { command: 'git commit -m x' }).pipe(asAgent))
        assert.strictEqual(denied._tag, 'OperationDenied')
        assert.strictEqual(denied._tag === 'OperationDenied' ? denied.reason : '', 'BLOCKED: assets/data/bad.json is not valid JSON')
        assert.match(denied._tag === 'OperationDenied' ? denied.by : '', /^external-hooks\/h-[0-9a-f]{8}-pre$/u)
        // A command the hook has nothing to say about still runs: exit 0 allows.
        assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'ls' }).pipe(asAgent), { exitCode: 0, stdout: 'ran: ls' })

        // PostToolUse: the edit goes through (a finalize hook never changes the result) and the project's report on the
        // file it was told about arrives as tool feedback.
        const notes = yield* Ref.make<ReadonlyArray<ToolFeedbackNote>>([])
        const collect = Effect.provideService(ToolFeedback, { add: note => Ref.update(notes, current => [...current, note]) })
        const asset = path.join(project, 'assets', 'data', 'bad.json')
        assert.deepStrictEqual(yield* kernel.invoke(fsEdit, { path: asset, edits: [{ old: 'not', new: 'still' }] }).pipe(asAgent, collect), {
          path: asset,
          edits: 1,
        })
        const [note] = yield* Ref.get(notes)
        assert.strictEqual(note?.kind, 'block')
        assert.include(note?.text ?? '', 'assets/data/bad.json is not valid JSON')

        const history = yield* kernel.invoke(hooksHistory, {})
        assert.deepStrictEqual(
          history.runs.map(entry => `${entry.event}:${entry.operation}:${entry.outcome}`),
          ['PostToolUse:fs.edit:deny', 'PreToolUse:shell.run:allow', 'PreToolUse:shell.run:deny'],
        )
        // What ran is the fixture's bytes, not a rewrite of them: the project's settings file is copied unchanged.
        assert.strictEqual(
          yield* fs.readFileString(path.join(project, '.claude', 'settings.json')),
          yield* fs.readFileString(path.join(fixture, 'fixtures', 'claude-project', '.claude', 'settings.json')),
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )
})
