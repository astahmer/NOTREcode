import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema, Stream, type Scope } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre integrations enqueue` from a one-shot command, on an installation that either runs `notre serve` or does not.
 *
 * A landing is a durable run plus a claimed target. Forked into a one-shot `notre` process it dies with the process and
 * leaves the target claimed, which is what made an unrelated queued entry wait eighteen minutes (web finding 1). So the
 * generated command sends its queue mutations to the installation's live owner — the same authenticated path `--remote`
 * uses — and, with no owner, records the entry durably and says which command starts the pump.
 */

const identity = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  JJ_USER: 'Notrecode Test',
  JJ_EMAIL: 'test@notrecode.local',
}

/** `identity` in this process's environment for one test: the CLI spawns `git` and `jj`, which inherit it. */
const withIdentity = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const before = new Map(Object.keys(identity).map(key => [key, process.env[key]]))
      Object.assign(process.env, identity)
      return before
    }),
    () => self,
    before =>
      Effect.sync(() => {
        for (const [key, value] of before) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }),
  )

const live = (
  name: string,
  test: () => Effect.Effect<void, unknown, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>,
  timeout?: number,
) => it.live(name, () => withIdentity(test()).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

/** `git <args>` in `cwd`, with its output; a non-zero exit dies with what git printed. */
const git = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const ran = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { cwd, env: identity, extendEnv: true, stdin: 'ignore' }))
        const [code, stdout] = yield* Effect.all([handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString)], { concurrency: 2 })

        return { code: Number(code), stdout }
      }),
    )
    if (ran.code !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')} exited ${ran.code}: ${ran.stdout}`))

    return ran.stdout
  })

/** A project git repository with one commit on `main`: the workspace plugin turns it into a jj-backed repository. */
const projectRepo = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* git(['init', '-q', '-b', 'main', '.'], dirs.project)
    yield* fs.writeFileString(`${dirs.project}/README.md`, 'base\n')
    yield* git(['add', '.'], dirs.project)
    yield* git(['commit', '-qm', 'base'], dirs.project)
  })

/** The queue on, and the project trusted: a scratch home has no one to answer a trust question. */
const configure = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(dirs.home, { recursive: true })
    yield* fs.writeFileString(
      `${dirs.home}/config.json`,
      JSON.stringify({ trust: { default: 'trusted' }, plugins: { builtin: { 'integration-queue': { enabled: true } } } }),
    )
  })

const run = (dirs: Scratch, args: ReadonlyArray<string>): Effect.Effect<CliResult> => runCliIn({ home: dirs.home, project: dirs.project, args })

const Entry = Schema.Struct({ id: Schema.String, thread: Schema.String, status: Schema.String, note: Schema.NullOr(Schema.String) })
type Entry = typeof Entry.Type
const ListedEntries = Schema.fromJsonString(Schema.Array(Entry))

/** The queue as this installation reads it: `integrations list --json` prints the operation's own encoded entries. */
const entriesOf = (dirs: Scratch) =>
  Effect.gen(function* () {
    const listed = yield* run(dirs, ['integrations', 'list', '--json'])

    const entries = Option.getOrThrow(Schema.decodeUnknownOption(ListedEntries)(listed.stdout.trim()))
    return entries
  })

/** One thread with a workspace branched from `main`, a file changed and snapshotted under its title. */
const preparedThread = (dirs: Scratch, input: { readonly title: string; readonly file: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const created = yield* run(dirs, ['threads', 'new', input.title])
    const thread = created.stdout.trim().split('\n')[0] ?? ''
    assert.isNotEmpty(thread, `notre threads new printed nothing: ${created.output}`)
    const workspace = yield* run(dirs, ['workspaces', 'create', thread])
    const path = workspace.stdout.trim().split('\n')[0] ?? ''
    assert.isNotEmpty(path, `notre workspaces create printed nothing: ${workspace.output}`)
    yield* fs.writeFileString(`${path}/${input.file}`, `${input.title}\n`)
    const snapshotted = yield* run(dirs, ['workspaces', 'snapshot', thread, '--message', input.title])

    assert.strictEqual(snapshotted.success, true, `notre workspaces snapshot failed: ${snapshotted.output}`)
    return { thread, path }
  })

describe('notre integrations: the installation that owns the pump receives the queue mutation', () => {
  live(
    'with no owner, a one-shot enqueue records the entry durably, claims nothing, and names `notre serve`',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* projectRepo(dirs)
        yield* configure(dirs)
        const prepared = yield* preparedThread(dirs, { title: 'queued without an owner', file: 'a.txt' })

        const queued = yield* run(dirs, ['integrations', 'enqueue', prepared.thread])
        assert.strictEqual(queued.success, true, queued.output)
        assert.include(queued.stdout, 'queued')
        assert.include(`${queued.stdout}\n${queued.stderr}\n${queued.output}`, 'notre serve', `the answer says which command starts the pump: ${queued.output}`)

        const entries = yield* entriesOf(dirs)
        assert.deepStrictEqual(
          entries.map(entry => entry.status),
          ['queued'],
          'the entry is durable and nothing claimed it',
        )
        assert.include(entries[0]?.note ?? '', 'notre serve')
      }),
    // A git repository, a jj workspace through the real plugin, and three CLI boots.
    180_000,
  )

  live(
    'with no owner, `notre landing enqueue --thread` queues the same durable entry and names `notre serve`',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* projectRepo(dirs)
        yield* configure(dirs)
        const prepared = yield* preparedThread(dirs, { title: 'landed by thread flag', file: 'c.txt' })

        const queued = yield* run(dirs, ['landing', 'enqueue', '--thread', prepared.thread])
        assert.strictEqual(queued.success, true, queued.output)

        const entries = yield* entriesOf(dirs)
        assert.deepStrictEqual(
          entries.map(entry => [entry.thread, entry.status]),
          [[prepared.thread, 'queued']],
          'the thread flag queued that thread, durably, and nothing claimed it',
        )
        assert.include(entries[0]?.note ?? '', 'notre serve')
      }),
    180_000,
  )

  live(
    'an explicit target is never overridden by the local queue: the call fails at that address and records nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* projectRepo(dirs)
        yield* configure(dirs)
        const prepared = yield* preparedThread(dirs, { title: 'never landed locally', file: 'b.txt' })

        // A port nothing listens on: the point is which target wins, and an explicit one wins over the local fallback.
        const refused = yield* run(dirs, ['integrations', 'enqueue', prepared.thread, '--remote-url', 'http://127.0.0.1:1'])
        assert.strictEqual(refused.success, false, `an unreachable address must fail: ${refused.output}`)
        // It failed while resolving the target it was given (this home has no token to send there), never by landing here.
        assert.include(refused.failure?.message ?? refused.output, 'server token')

        const entries = yield* entriesOf(dirs)
        assert.deepStrictEqual(
          entries.map(entry => entry.status),
          [],
          'nothing was recorded: the call went to the address it named',
        )
      }),
    180_000,
  )
})
