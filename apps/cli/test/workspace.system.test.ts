import { makeKernelWithBus } from '@notrecode/kernel-test/events'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun, agentsGet } from '@notrecode/agent-loop'
import { ModelsConfig, modelsPlugin, scriptedModels } from '@notrecode/models'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { integrationQueuePlugin } from '@notrecode/integration-queue'
import { workspacePlugin } from '@notrecode/workspace'
import { workspacesGet, workspacesIntegrate } from '@notrecode/workspace/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path, type Scope, Stdio, Stream, Terminal } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { stdioOutput } from '../src/output.ts'
import { withCliRuntime } from '../src/runtime.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

const parse = <A>(text: string): A => JSON.parse(text)

/** Runs `jj` in a directory; the child inherits PATH so the test uses the installed `jj`. */
const jj = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make('jj', [...args], { cwd, env: jjEnvironment, extendEnv: true }))
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )
        if (exitCode !== 0) return yield* Effect.fail(new Error(`jj ${args.join(' ')} failed in ${cwd}: ${stderr}`))

        return stdout
      }),
    )
  })

/** A real JJ repository with a `main` bookmark on its base revision and an empty working copy on top. */
const initRepo = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(root, { recursive: true })
    yield* jj(['git', 'init'], root)
    yield* fs.writeFileString(path.join(root, 'notes.txt'), 'hello world\n')
    yield* jj(['describe', '-m', 'base'], root)
    yield* jj(['bookmark', 'create', 'main', '-r', '@'], root)
    yield* jj(['new'], root)

    return { notes: path.join(root, 'notes.txt') }
  })

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

/** The terminal a booted profile asks for: these tests read no key and draw no row. */
const noTerminal = Layer.succeed(
  Terminal.Terminal,
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.die('not a terminal'),
    readInput: Effect.die('not a terminal'),
    readLine: Effect.die('not a terminal'),
    display: () => Effect.void,
  }),
)

/**
 * `workspaces.integrate` as the operation it still is. The CLI no longer publishes it (its exposure is Internal: the
 * landing write a person or an agent runs is `landing.enqueue`), so both tests drive it through the in-process kernel, on
 * the same home and project the commands ran on. What it proves is unchanged: the base bookmark moved and holds the work.
 */
const integrateInProcess = (options: { readonly home: string; readonly project: string; readonly thread: string }) =>
  withCliRuntime(({ kernel }) => kernel.invoke(workspacesIntegrate, { thread: options.thread }), { capabilities: ['workspace'] }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: options.project, NOTRECODE_SHARED_SERVER: 'off' },
          }),
        ),
        stdioOutput.pipe(Layer.provideMerge(Stdio.layerTest({ stdin: Stream.empty }))),
        noTerminal,
      ),
    ),
  )

describe.concurrent('automatic thread workspaces', () => {
  live(
    'the first agent.run provisions the workspace and the agent edits inside it, not the project root',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* initRepo(dirs.project)
        const turns = [{ toolCalls: [{ name: 'fs_write', params: { path: 'inside.txt', content: 'thread work\n' } }] }, { text: ['Done.'] }]
        // One layer for the whole test: a layer scoped to `makeKernel` would close the SQLite connection when it returns.
        const services = Layer.mergeAll(
          NodeServices.layer,
          SqlitePlatform.node({ filename: `${dirs.root}/kernel.db` }),
          Workspace.layer(dirs.project),
          ShellJobs.layer,
          Layer.succeed(ModelsConfig, {}),
        )
        const scenario = Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const kernel = yield* makeKernelWithBus([
            runsPlugin(),
            threadsPlugin,
            workspacePlugin({ environment: jjEnvironment, autoWorkspace: { projectRoot: dirs.project } }),
            toolsCorePlugin(),
            modelsPlugin({ usage: false }),
            // The exposed landing write an agent gets: `landing.enqueue` (the workspace plugin keeps `workspaces.integrate` Internal).
            integrationQueuePlugin(),
            scriptedModels({ turns }),
            agentLoopPlugin({ defaultModel: 'scripted/default' }),
          ])

          const thread = yield* kernel.invoke(threadsCreate, { title: 'auto workspace' })
          const missing = yield* Effect.flip(kernel.invoke(workspacesGet, { thread: thread.id }))
          assert.strictEqual(missing._tag, 'WorkspaceNotFound', 'threads.create does no workspace work')

          const agent = yield* kernel.invoke(agentsGet, { id: 'default' })
          const agentTools = agent.tools.map(tool => tool.operationId)
          assert.include(agentTools, 'landing.enqueue', 'the default agent gains landing.enqueue because the integration queue is loaded')
          assert.notInclude(agentTools, 'workspaces.integrate', 'the landing primitive is Internal: the agent is offered no such tool')

          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Write inside.txt.' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(run.state, 'completed')

          const workspace = yield* kernel.invoke(workspacesGet, { thread: thread.id })
          assert.isTrue(yield* fs.exists(workspace.path), 'the thread workspace exists once its first turn ran')
          assert.strictEqual(workspace.thread, thread.id)
          assert.strictEqual(workspace.base, 'main')
          assert.isTrue(yield* fs.exists(path.join(workspace.path, 'inside.txt')), 'the file lands in the thread workspace')
          assert.isFalse(yield* fs.exists(path.join(dirs.project, 'inside.txt')), 'the project root is untouched')
          assert.strictEqual(yield* fs.readFileString(path.join(workspace.path, 'inside.txt')), 'thread work\n')
        })
        return yield* Effect.provide(scenario, services)
      }),
    60_000,
  )

  live(
    'notre chat new --workspace creates the workspace; notre workspaces list shows it and workspaces.integrate lands the turn',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* initRepo(dirs.project)
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([{ toolCalls: [{ name: 'fs_write', params: { path: 'inside.txt', content: 'cli work\n' } }] }, { text: ['Done.'] }]),
        )

        const chat = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', 'Write inside.txt', '--workspace', '--yes'],
          env: { NOTRECODE_SCRIPTED_MODEL: script },
        })
        assert.isTrue(chat.success, chat.output)
        assert.include(chat.output, 'workspace ')
        assert.include(chat.output, 'completed')

        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['workspaces', 'list'] })
        assert.isTrue(listed.success, listed.output)
        const [thread, base, workspacePath] = (listed.output.trim().split('\n')[0] ?? '').split('\t')
        assert.isString(thread)
        assert.strictEqual(base, 'main')
        assert.isString(workspacePath)
        assert.isTrue(yield* fs.exists(path.join(workspacePath ?? '', 'inside.txt')), 'the CLI turn wrote in the workspace')
        assert.isFalse(yield* fs.exists(path.join(dirs.project, 'inside.txt')))

        // The landing write the CLI publishes is `landing.enqueue`; the primitive beneath it is invoked in process.
        const integrated = yield* integrateInProcess({ home: dirs.home, project: dirs.project, thread: thread ?? '' })
        assert.strictEqual(integrated.thread, thread)
        assert.strictEqual(integrated.base, 'main')
        assert.isFalse(integrated.upToDate, 'the turn left one revision to land')
        assert.isTrue(integrated.baseAdvanced, 'main moved to the turn')
        assert.deepStrictEqual(integrated.conflicts, [])
        assert.lengthOf(integrated.revisions, 1)
        assert.match(integrated.revisions[0]?.changeId ?? '', /^[a-z]{8,}/)
        assert.strictEqual(yield* jj(['file', 'show', '-r', 'main', 'inside.txt'], dirs.project), 'cli work\n')
      }),
    90_000,
  )

  live(
    'notre workspaces create/path/snapshot/status/remove drive one thread workspace; status equals the workspaces.status operation',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* initRepo(dirs.project)
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const thread = parse<{ id: string }>((yield* run(['threads', 'new', 'isolated', '--json'])).stdout).id

        const created = yield* run(['workspaces', 'create', thread, '--base', 'main', '--json'])
        assert.isTrue(created.success, created.output)
        const workspace = parse<{ path: string; base: string; thread: string }>(created.stdout)
        assert.deepStrictEqual([workspace.thread, workspace.base], [thread, 'main'])
        assert.isTrue(yield* fs.exists(workspace.path))
        assert.strictEqual((yield* run(['workspaces', 'path', thread])).stdout.trim(), workspace.path)
        const again = yield* run(['workspaces', 'create', thread])
        assert.isFalse(again.success, 'one workspace per thread')

        yield* fs.writeFileString(path.join(workspace.path, 'feature.txt'), 'feature\n')
        const snapshot = yield* run(['workspaces', 'snapshot', thread, '-m', 'feat: add feature.txt', '--json'])
        assert.isTrue(snapshot.success, snapshot.output)
        assert.strictEqual(parse<{ description: string }>(snapshot.stdout).description.trim(), 'feat: add feature.txt')

        const status = yield* run(['workspaces', 'status', thread, '--json'])
        assert.isTrue(status.success, status.output)
        const viaOperation = yield* run(['ops', 'run', 'workspaces.status', JSON.stringify({ thread })])
        assert.deepStrictEqual(JSON.parse(status.stdout), JSON.parse(viaOperation.stdout))
        const human = yield* run(['workspaces', 'status', thread])
        assert.include(human.stdout, 'feat: add feature.txt')
        assert.include(human.stdout, `revisions above main:`)

        const unattended = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['workspaces', 'remove', thread] })
        assert.isFalse(unattended.success)
        assert.include(unattended.failure?.hint ?? '', '--yes')
        const guarded = yield* run(['workspaces', 'remove', thread, '--yes'])
        assert.isFalse(guarded.success, 'unintegrated work is kept without --force')
        assert.isTrue(yield* fs.exists(workspace.path))

        const removed = yield* run(['workspaces', 'remove', thread, '--yes', '--force', '--json'])
        assert.isTrue(removed.success, removed.output)
        assert.isFalse(yield* fs.exists(workspace.path))
        const gone = yield* run(['workspaces', 'path', thread])
        assert.strictEqual(gone.exitCode, 4)
      }),
    90_000,
  )
})

describe.concurrent('removing a workspace from the command line', () => {
  live(
    'notre workspaces remove answers with the removal run and stays until the folder is gone; --no-wait leaves the run to the server',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* initRepo(dirs.project)
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const created = (title: string) =>
          Effect.gen(function* () {
            const thread = parse<{ id: string }>((yield* run(['threads', 'new', title, '--json'])).stdout).id
            const workspace = parse<{ path: string }>((yield* run(['workspaces', 'create', thread, '--base', 'main', '--json'])).stdout)

            return { thread, workspace }
          })

        // One-shot in this process: the command waits for the removal run, so the folder is gone when it answers (`--wait`
        // is the default here because nothing else would drive the run once the process ends).
        const waited = yield* created('Delete me now')
        const removed = yield* run(['workspaces', 'remove', waited.thread, '--yes'])
        assert.isTrue(removed.success, removed.output)
        // The run is a status line: the CLI writes those to stderr, and `output` is both streams as a person reads them.
        const runId = /removal run (\S+):/u.exec(removed.output)?.[1] ?? ''
        assert.notStrictEqual(runId, '', `the answer names the run that did it (${removed.output})`)
        assert.isFalse(yield* fs.exists(waited.workspace.path), 'and the folder is gone: nothing waits on the folder')
        const shown = yield* run(['runs', 'show', runId, '--json'])
        assert.strictEqual(parse<{ state: string }>(shown.stdout).state, 'completed')

        // `--no-wait` asks for the answer alone: the run is journaled and this process does not drive it.
        const soon = yield* created('Delete me later')
        const answered = yield* run(['workspaces', 'remove', soon.thread, '--yes', '--no-wait'])
        assert.isTrue(answered.success, answered.output)
        assert.include(answered.output, 'removal run ')
        const answeredRunId = /removal run (\S+):/u.exec(answered.output)?.[1] ?? ''
        assert.notStrictEqual(answeredRunId, '', `the run it left is named too (${answered.output})`)
        assert.isTrue(yield* fs.exists(soon.workspace.path), 'nothing deleted it yet')

        // The recorded session is what a person reads: the two answers, ids and paths as placeholders.
        const transcript = [
          `$ notre workspaces remove <thread> --yes\n${removed.output.trim()}\n`,
          `$ notre workspaces remove <thread> --yes --no-wait\n${answered.output.trim()}\n`,
        ].join('\n')
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'workspace', 'artifacts'),
          name: 'workspaces-remove',
          command: 'notre workspaces remove <thread> --yes [--no-wait]',
          text: transcript,
          // The folder and the run ids first: a thread id sits inside both, and a pair that no longer matches is no
          // placeholder at all (the default scrubbers then cut the path down to `<tmp>/…`).
          replace: [
            [waited.workspace.path, '<workspace>'],
            [soon.workspace.path, '<workspace>'],
            [runId, '<run>'],
            [answeredRunId, '<run>'],
            [waited.thread, '<thread>'],
            [soon.thread, '<thread>'],
          ],
        })
      }),
    90_000,
  )
})

describe.concurrent('a removal that cannot delete its folder', () => {
  live(
    'a failed rm leaves the row blocked and unreadable — no Land, and plain words for why — and Remove again finishes it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* initRepo(dirs.project)
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const thread = parse<{ id: string }>((yield* run(['threads', 'new', 'Delete a folder nothing can empty', '--json'])).stdout).id
        const workspace = parse<{ path: string }>((yield* run(['workspaces', 'create', thread, '--base', 'main', '--json'])).stdout)
        // A folder nothing may write into: the run forgets the workspace in jj, then `rm` cannot empty it.
        yield* fs.writeFileString(path.join(workspace.path, 'inside.txt'), 'inside\n')
        yield* Effect.addFinalizer(() => fs.chmod(workspace.path, 0o700).pipe(Effect.ignore))
        yield* fs.chmod(workspace.path, 0o500)

        const failed = yield* run(['workspaces', 'remove', thread, '--yes', '--force'])
        assert.isFalse(failed.success, failed.output)
        assert.isTrue(yield* fs.exists(path.join(workspace.path, 'inside.txt')), 'nothing was deleted')

        // What the board really shows: the record is still there, and jj already forgot the workspace, so the folder can no
        // longer say what it holds. The row is blocked (so it offers no Land), and the failure reads in a person's words.
        const read = yield* run(['ops', 'run', 'workspaces.landing', '{}'])
        assert.isTrue(read.success, read.output)
        const board = parse<{
          projects: ReadonlyArray<{
            rows: ReadonlyArray<{
              thread: string
              state: string
              reason: string
              pending: number | null
              behind: number | null
              removalFailure?: { message: string }
            }>
          }>
        }>(read.stdout)
        const row = board.projects.flatMap(project => project.rows).find(each => each.thread === thread)
        assert.strictEqual(row?.state, 'blocked', read.stdout)
        assert.isNull(row?.pending ?? null, 'its revisions cannot be read, so nothing says how much it holds')
        assert.isNull(row?.behind ?? null)
        assert.include(row?.reason ?? '', 'could not be read')
        assert.isDefined(row?.removalFailure, read.stdout)
        assert.notInclude(row?.removalFailure?.message ?? '', 'WorkspaceIoFailure', 'a person reads no error tag')
        assert.include(row?.removalFailure?.message ?? '', 'Could not delete the folder')

        // Fixed, the same Remove finishes it: one folder, one record, nothing left over.
        yield* fs.chmod(workspace.path, 0o700)
        const again = yield* run(['workspaces', 'remove', thread, '--yes', '--force'])
        assert.isTrue(again.success, again.output)
        assert.isFalse(yield* fs.exists(workspace.path))
      }),
    90_000,
  )
})

describe.concurrent('a thread with no workspace yet', () => {
  live(
    'notre workspaces recipe previews and names the command that creates the workspace',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* initRepo(dirs.project)
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const thread = parse<{ id: string }>((yield* run(['threads', 'new', 'recipe first', '--json'])).stdout).id

        const preview = yield* run(['workspaces', 'recipe', thread])
        assert.isTrue(preview.success, preview.output)
        // The preview is the answer; the missing workspace and its one next step are diagnostics.
        assert.include(preview.stdout, 'preview for')
        assert.include(preview.stderr, `thread ${thread} has no workspace yet`)
        assert.include(preview.stderr, `notre workspaces create ${thread}`)
      }),
    60_000,
  )
})

describe.concurrent('workspaces that span several repositories', () => {
  live(
    'a folder of repositories: notre workspaces project/create/diff cover every repository in one action, and workspaces.integrate lands every one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const folder = path.join(dirs.root, 'multi')
        yield* fs.makeDirectory(folder, { recursive: true })
        yield* initRepo(path.join(folder, 'api'))
        yield* initRepo(path.join(folder, 'web'))
        // The recorded session is written with `NOTRECODE_SCREENSHOTS=1`, whose boot Clock is frozen (a transcript has no
        // duration): these commands spawn `jj`, and a spawned command's timeout, read off a frozen clock, fires at once
        // (`JjCommandFailed … exitCode -1`). The commands therefore run on the real clock; the transcript they record holds
        // no wall time, so it still compares line for line.
        const realtime = { NOTRECODE_SCREENSHOTS: '0' }
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: folder, args, env: realtime })

        const project = parse<{ kind: string; source: string; repos: ReadonlyArray<{ name: string; vcs: string }> }>(
          (yield* run(['workspaces', 'project', folder, '--json'])).stdout,
        )
        assert.deepStrictEqual(
          [project.kind, project.source, project.repos.map(repo => [repo.name, repo.vcs])],
          [
            'multi',
            'folder',
            [
              ['api', 'jj'],
              ['web', 'jj'],
            ],
          ],
        )
        const humanProject = yield* run(['workspaces', 'project', folder])
        assert.include(humanProject.stdout, 'multi\tfolder')
        assert.include(humanProject.stdout, 'api\tjj')

        const thread = parse<{ id: string }>((yield* run(['threads', 'new', 'two repositories', '--json'])).stdout).id
        const created = yield* run(['workspaces', 'create', thread, '--base', 'main', '--json'])
        assert.isTrue(created.success, created.output)
        const workspace = parse<{ vcs: string; path: string; repos: ReadonlyArray<{ name: string; path: string }> }>(created.stdout)
        assert.strictEqual(workspace.vcs, 'multi')
        assert.deepStrictEqual(
          workspace.repos.map(repo => repo.name),
          ['api', 'web'],
        )
        for (const repo of workspace.repos) assert.isTrue(yield* fs.exists(repo.path))

        // One change in each repository: a single diff call reports both, and a single integrate lands both.
        yield* fs.writeFileString(path.join(workspace.path, 'api', 'a.txt'), 'api work\n')
        yield* fs.writeFileString(path.join(workspace.path, 'web', 'w.txt'), 'web work\n')
        const diff = parse<{ repos: ReadonlyArray<{ name: string; patch: string }> }>((yield* run(['workspaces', 'diff', thread, '--json'])).stdout)
        assert.deepStrictEqual(
          diff.repos.map(repo => repo.name),
          ['api', 'web'],
        )
        assert.include(diff.repos.find(repo => repo.name === 'api')?.patch ?? '', 'api work')
        assert.include(diff.repos.find(repo => repo.name === 'web')?.patch ?? '', 'web work')

        const humanStatus = yield* run(['workspaces', 'status', thread])
        assert.include(humanStatus.stdout, '## api')
        assert.include(humanStatus.stdout, '## web')

        const snapshot = yield* run(['workspaces', 'snapshot', thread, '-m', 'feat: two repositories', '--json'])
        assert.isTrue(snapshot.success, snapshot.output)
        assert.deepStrictEqual(
          parse<{ repos: ReadonlyArray<{ name: string }> }>(snapshot.stdout).repos.map(repo => repo.name),
          ['api', 'web'],
        )

        // One call lands every repository. `workspaces.integrate` is the primitive (Internal: the CLI publishes
        // `landing.enqueue`), so it runs on the boot the commands ran on, in this process.
        const result = yield* integrateInProcess({ home: dirs.home, project: folder, thread })
        assert.isTrue(result.baseAdvanced, "every member repository's base moved")
        assert.deepStrictEqual(result.conflicts, [])
        assert.deepStrictEqual(
          result.repos.map(repo => [repo.name, repo.baseAdvanced]),
          [
            ['api', true],
            ['web', true],
          ],
        )
        // Both base bookmarks moved: the work is on main in each repository.
        for (const repo of ['api', 'web']) {
          const file = repo === 'api' ? 'a.txt' : 'w.txt'
          assert.strictEqual((yield* jj(['file', 'show', '-r', 'main', file], path.join(folder, repo))).trim(), `${repo} work`)
        }

        // The recorded session is the human output of the commands the CLI still publishes, ids and paths as placeholders.
        const transcript = [
          `$ notre workspaces project <folder>\n${projectLines(project)}`,
          `$ notre workspaces create <thread> --base main\n<workspace>\nworkspace thread-<thread> from main (${workspace.repos.length} repositories: ${workspace.repos.map(repo => repo.name).join(', ')}); \`notre workspaces remove <thread> --yes\` undoes it.\n`,
        ].join('\n')
        yield* recordOutput({
          // Beside its plugin, where `plugins/workspace/features.json` declares it.
          directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'workspace', 'artifacts'),
          name: 'workspaces-multirepo',
          command: 'notre workspaces project <folder>; notre workspaces create <thread> --base main',
          text: transcript,
          replace: [],
        })

        yield* run(['workspaces', 'remove', thread, '--yes', '--json'])
        assert.isFalse(yield* fs.exists(workspace.path))
      }),
    90_000,
  )
})

/** The rendered `workspaces project` output, kept for the recorded artifact. */
const projectLines = (project: { kind: string; source: string; repos: ReadonlyArray<{ name: string; vcs: string }> }) =>
  `${project.kind}\t${project.source}\n${project.repos.map(repo => `${repo.name}\t${repo.vcs}`).join('\n')}\n`
