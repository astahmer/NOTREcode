import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type CliResult, runCliIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre integrations` on a scratch installation with a real project repository: two thread workspaces land one after
 * the other (the second rebases onto the first), and a paused queue holds its entries so a queued one can be cancelled
 * and a settled one refuses a second cancel. Recorded under `apps/cli/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

/**
 * The author every command in this file commits with. `workspaces.snapshot` commits a git workspace with `git commit`,
 * and jj writes its own commits: without an identity the CLI fails on a host that has none configured (a CI runner),
 * so the run carries one instead of reading the ambient git and jj config.
 */
const identity = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  JJ_USER: 'Notrecode Test',
  JJ_EMAIL: 'test@notrecode.local',
}

/** `identity` in `process.env` for one run: the CLI spawns `git` and `jj`, which inherit this process's environment. */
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

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => withIdentity(test()).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

/** `git <args>` in `cwd`; a non-zero exit dies with what git printed. */
const git = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('git', args, { cwd, env: identity, extendEnv: true, stdin: 'ignore' }))
        const [exitCode, stdout] = yield* Effect.all([handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString)], { concurrency: 2 })

        return { exitCode: Number(exitCode), stdout }
      }),
    )
    if (result.exitCode !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')} exited ${result.exitCode}`))

    return result.stdout
  })

const idPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu

/** Ids, epochs, change ids and the scratch paths become placeholders, so two runs of a recording diff cleanly. */
const placeholders = (text: string, dirs: Scratch): ReadonlyArray<readonly [string, string]> => {
  const ids = [...new Set([...text.matchAll(idPattern)].map(match => match[0]))]
  return [
    [dirs.project, '<project>'],
    [dirs.home, '<home>'],
    ...ids.flatMap((id, index): ReadonlyArray<readonly [string, string]> => [
      [id, `<id${index + 1}>`],
      [id.slice(0, 8), `<id${index + 1}:8>`],
    ]),
  ]
}

const scrub = (text: string) => text.replace(/\b1[6-9]\d{11}\b/gu, '<ms>').replace(/\b[0-9a-f]{40}\b/gu, '<change>')

const session = (dirs: Scratch) => {
  const lines: Array<string> = []
  return {
    lines,
    run: (args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args })

        const body = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(part => part !== '').join('\n')
        const rendered = result.failure === undefined ? body : `${body}\nerror: ${result.failure.message}\nhint: ${result.failure.hint}\n`
        lines.push(`$ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered.trimEnd()}`)
        return result
      }),
    note: (command: string, output: string) => lines.push(`$ ${command}\n${output.trimEnd()}`),
    text: () => scrub(lines.join('\n\n')),
  }
}

/** A project git repository with one commit on `main`: the workspace plugin turns it into a jj-backed repository. */
const projectRepo = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* git(['init', '-q', '-b', 'main', '.'], dirs.project)
    yield* fs.writeFileString(`${dirs.project}/README.md`, 'base\n')
    yield* git(['add', '.'], dirs.project)
    yield* git(['commit', '-qm', 'base'], dirs.project)
  })

interface Entry {
  readonly id: string
  readonly thread: string
  readonly status: string
  readonly startedAt: number | null
  readonly settledAt: number | null
  readonly note: string | null
}

/** One thread with a workspace branched from `main`, a file changed and snapshotted under `message`. */
const preparedThread = (
  dirs: Scratch,
  transcript: ReturnType<typeof session>,
  input: { readonly title: string; readonly file: string; readonly message: string },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const created = yield* transcript.run(['threads', 'new', input.title])
    const thread = created.stdout.trim().split('\n')[0] ?? ''
    const workspace = yield* transcript.run(['workspaces', 'create', thread])
    const path = workspace.stdout.trim().split('\n')[0] ?? ''
    yield* fs.writeFileString(`${path}/${input.file}`, `${input.title}\n`)
    const snapshotted = yield* transcript.run(['workspaces', 'snapshot', thread, '--message', input.message])

    // chai's `isTrue` takes no message: `strictEqual` is the form that carries the command's own output into the failure.
    assert.strictEqual(
      snapshotted.success,
      true,
      `notre workspaces snapshot ${thread} --message '${input.message}' failed (exit ${snapshotted.exitCode}): ${snapshotted.failure?.message ?? ''}\n${snapshotted.output}\n--- the session before it ---\n${transcript.text()}`,
    )
    return { thread, path }
  })

const entriesOf = (dirs: Scratch): Effect.Effect<ReadonlyArray<Entry>> =>
  // SAFETY: `integrations list --json` prints the operation's own encoded entries; every field read here is asserted.
  Effect.map(
    runCliIn({ home: dirs.home, project: dirs.project, args: ['integrations', 'list', '--json'] }),
    result => JSON.parse(result.stdout) as ReadonlyArray<Entry>,
  )

const settled = (entry: Entry) => ['landed', 'conflicted', 'refused', 'skipped', 'failed', 'cancelled'].includes(entry.status)

/**
 * Re-reads the queue until `count` entries settled. This installation's running `notre serve` owns the pump, so a read only
 * observes it: a one-shot command records an entry and never lands it (842b18ed5). Each read is a CLI boot, and the
 * test's own timeout bounds a stuck landing.
 */
const settledEntries = (dirs: Scratch, count: number): Effect.Effect<ReadonlyArray<Entry>> =>
  Effect.gen(function* () {
    const entries = yield* entriesOf(dirs)
    if (entries.length >= count && entries.every(settled)) return entries
    return yield* settledEntries(dirs, count)
  })

describe('notre integrations: one landing at a time, and queue control', () => {
  live(
    'two threads land in queue order, the second on top of the first',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* projectRepo(dirs)
        const transcript = session(dirs)
        yield* transcript.run(['plugins', 'enable', 'integration-queue'])
        const first = yield* preparedThread(dirs, transcript, { title: 'first lands a.txt', file: 'a.txt', message: 'first lands a.txt' })
        const second = yield* preparedThread(dirs, transcript, { title: 'second adds b.txt', file: 'b.txt', message: 'second adds b.txt' })

        // This installation's `notre serve` owns the pump: the enqueues below reach it, and it lands them one at a time.
        const serving = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'] })
        assert.match(yield* serving.nextLine, /^http:\/\//u)
        const queuedFirst = yield* transcript.run(['integrations', 'enqueue', first.thread])
        assert.include(queuedFirst.stdout, 'queued')
        assert.include(queuedFirst.stdout, '#main')
        const queuedSecond = yield* transcript.run(['integrations', 'enqueue', second.thread])
        assert.include(queuedSecond.stdout, 'queued')

        const entries = yield* settledEntries(dirs, 2)
        assert.lengthOf(entries, 2)
        const one = entries.find(entry => entry.thread === first.thread)
        const two = entries.find(entry => entry.thread === second.thread)
        assert.strictEqual(one?.status, 'landed', one?.note ?? undefined)
        assert.strictEqual(two?.status, 'landed', two?.note ?? undefined)
        assert.isAtLeast(two?.startedAt ?? 0, one?.settledAt ?? 0, 'the second landing started after the first settled')
        assert.isAtLeast(two?.settledAt ?? 0, one?.settledAt ?? 0)

        yield* transcript.run(['integrations', 'list'])
        const log = yield* git(['--no-pager', 'log', '--format=%s', 'main'], dirs.project)
        transcript.note('git -C <project> log --format=%s main', log)
        assert.include(log, 'first lands a.txt')
        assert.include(log, 'second adds b.txt')
        assert.isBelow(log.indexOf('second adds b.txt'), log.indexOf('first lands a.txt'), "the second's commit sits above the first's")

        const text = transcript.text()
        // A row shows the entry id's first eight characters; its full uuid comes from the JSON, so both get a placeholder.
        const entries_ = entries.flatMap((entry, index): ReadonlyArray<readonly [string, string]> => [
          [entry.id, `<entry${index + 1}>`],
          [entry.id.slice(0, 8), `<entry${index + 1}:8>`],
        ])
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'integration-queue-one-at-a-time',
          command: 'notre plugins enable integration-queue, workspaces create, integrations enqueue|list (one session)',
          text,
          replace: [...entries_, ...placeholders(text, dirs)],
        })
      }),
    // A git repository, two jj workspaces through the real plugin, the durable landing runs, and up to eight CLI boots.
    180_000,
  )

  live(
    'a paused queue holds a queued entry, cancels it, and refuses to cancel it twice',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* projectRepo(dirs)
        const transcript = session(dirs)
        yield* transcript.run(['plugins', 'enable', 'integration-queue'])
        const paused = yield* transcript.run(['config', 'set', 'integration-queue.paused', 'true'])
        assert.include(paused.stdout, 'integration-queue.paused = true')

        const empty = yield* transcript.run(['integrations', 'list'])
        assert.include(empty.stdout, 'queue empty')
        const prepared = yield* preparedThread(dirs, transcript, { title: 'hold me', file: 'x.txt', message: 'hold me' })

        const queued = yield* transcript.run(['integrations', 'enqueue', prepared.thread])
        assert.include(queued.stdout, 'queued')

        // The eight characters the list prints are the whole id a person types: no `--json` round trip for a uuid.
        const held = yield* transcript.run(['integrations', 'list'])
        assert.include(held.stdout, 'queued')
        const displayed = /^([0-9a-f]{8})\tqueued\t/mu.exec(held.stdout)?.[1] ?? ''
        assert.match(displayed, /^[0-9a-f]{8}$/u, held.stdout)

        const cancelled = yield* transcript.run(['integrations', 'cancel', displayed])
        assert.include(cancelled.stdout, 'cancelled')
        assert.include(cancelled.stdout, 'cancelled before it started')
        const after = yield* transcript.run(['integrations', 'list'])
        assert.include(after.stdout, 'cancelled')
        const twice = yield* transcript.run(['integrations', 'cancel', displayed])
        assert.isFalse(twice.success, 'a settled entry is final')
        assert.include(twice.failure?.message ?? '', 'already cancelled')

        const text = transcript.text()
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'integration-queue-queue-control',
          command: 'notre config set integration-queue.paused true, integrations enqueue|cancel|list (one session)',
          text,
          replace: [...placeholders(text, dirs), [displayed, '<entry>']],
        })
      }),
    // A git repository, one jj workspace and eight CLI boots with the queue paused.
    180_000,
  )
})
