import * as NodeServices from '@effect/platform-node/NodeServices'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { runKind, runsStart } from '@notrecode/runs'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { fsRead, fsWrite } from '@notrecode/tools-core/contracts'
import { ShellJobs, Workspace } from '@notrecode/tools-core'
import { readyFolder, withoutMaintenance } from '@notrecode/kernel-test/ready-folder'
import { Effect, FileSystem, Layer, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** A fresh SQLite file per test. */
const database = temporaryDatabase('checkpoints.db')

/** Services for a test whose installation root is a real temp directory. */
export const servicesAt = (root: string) => Layer.mergeAll(NodeServices.layer, database, Workspace.layer(root), ShellJobs.layer)

export const asThread = (thread: string): Invocation => human('alice', { scope: { thread }, correlationId: `corr-${thread}` })

const text = (value: string) => ({ _tag: 'Text' as const, text: value })

const installation = human('alice', { correlationId: 'corr-installation' })

export const createThread = (kernel: KernelShape, title: string, project?: string) =>
  kernel.invoke(threadsCreate, project === undefined ? { title } : { title, project }).pipe(withInvocation(installation))

export const send = (kernel: KernelShape, thread: string, value: string) =>
  kernel.invoke(messagesSend, { thread, parts: [text(value)] }).pipe(withInvocation(asThread(thread)))

/** Every message of a thread, oldest first. */
export const messagesOf = (kernel: KernelShape, thread: string) => Effect.map(kernel.invoke(messagesList, { thread, limit: 500 }), page => page.messages)

export const textsOf = (messages: ReadonlyArray<Message>): ReadonlyArray<string> =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))

/** The turn body of the fixture kind: edits one file inside the calling thread's workspace, through the real tools. */
const turnBody = (input: { readonly threadId: string; readonly path: string; readonly content: string }) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* kernel.invoke(fsRead, { path: input.path }).pipe(Effect.catchTag('FileNotFound', () => Effect.void))
    yield* kernel.invoke(fsWrite, { path: input.path, content: input.content })

    return { path: input.path }
  })

/**
 * A real `agent.turn` run kind a test drives directly instead of paying for a model: the checkpoint seam
 * (`runs.start`) and the turn body are the same ones @notrecode/agent-loop uses.
 */
export const turnPlugin = definePlugin({
  id: 'fixture-turn',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'agent.turn',
      description: 'A test turn that writes one file in the calling thread workspace.',
      input: Schema.Struct({ threadId: Schema.String, path: Schema.String, content: Schema.String }),
      output: Schema.Struct({ path: Schema.String }),
      run: turnBody,
    }),
  ),
})

export const runTurn = (kernel: KernelShape, input: { readonly threadId: string; readonly path: string; readonly content: string }) =>
  kernel.invoke(runsStart, { kind: 'agent.turn', threadId: input.threadId, runId: WallClock.randomId(), input }).pipe(withInvocation(asThread(input.threadId)))

export const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

/** A git child needs a committer identity in its environment; nothing global is written. */
const gitEnvironment = {
  ...jjEnvironment,
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
}

/** Runs `git` in a directory for test setup only (the plugin has its own adapter). */
const git = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make('git', [...args], { cwd, env: gitEnvironment, extendEnv: true }))
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )
        if (exitCode !== 0) return yield* Effect.fail(new Error(`git ${args.join(' ')} failed in ${cwd}: ${stderr}`))

        return stdout
      }),
    )
  })

/** A plain git repository with one commit on `main`. */
export const initGitRepoAt = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(root, { recursive: true })
    yield* git(['init', '-b', 'main'], root)
    yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
    yield* git(['add', '-A'], root)
    yield* git(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'base'], root)
  })

/** Runs `jj` in a directory for test setup only (the plugin has its own adapter). */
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

const copyRepository = readyFolder(
  root =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* jj(['git', 'init'], root)
      yield* withoutMaintenance(path.join(root, '.git', 'config'))
      yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
      yield* jj(['describe', '-m', 'base'], root)
      yield* jj(['bookmark', 'create', 'main', '-r', '@'], root)
      yield* jj(['new'], root)
    }),
  { onFirstUse: true },
)

/** A real JJ repository with a `main` bookmark on its base revision and an empty working copy on top. */
export const initRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectory()
  yield* initRepoAt(root)

  return root
})

/** A JJ repository at `root`: the layout `initRepo` makes, for a folder of repositories. */
export const initRepoAt = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(root, { recursive: true })
    yield* copyRepository(root)
  })
