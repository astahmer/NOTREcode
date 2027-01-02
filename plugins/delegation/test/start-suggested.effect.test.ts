import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { messagesList, threadsCreate, threadsGet, threadsList, threadsTree } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { makeGit } from '@notrecode/workspace/git'
import { workspacePlugin } from '@notrecode/workspace'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { delegationStartSuggested, delegationSuggestTasks, delegationSuggestedState } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

/**
 * `delegation.startSuggested` starts suggested tasks on a person's press: each in its own workspace under the thread
 * (a real git checkout), or with `here` as the person's message in the same thread. Started task ids live in a small
 * store keyed by the message, so a second press does nothing, and an agent caller is refused.
 */

const database = temporaryDatabase('delegation-start-suggested.db')
const services = Layer.mergeAll(NodeServices.layer, database, Layer.succeed(HostLifetime, {}))

const alice = human('alice', { correlationId: 'test-start-suggested' })
const lead: Invocation = { participant: { id: 'lead', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } }, scope: {}, correlationId: 'lead' }

const gitEnvironment = {
  JJ_USER: 'Notrecode Test',
  JJ_EMAIL: 'test@notrecode.local',
  JJ_CONFIG: '/dev/null',
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
}

const executable = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const directory of (globalThis.process.env.PATH ?? '').split(':')) {
      if (directory.length === 0) continue
      const candidate = path.join(directory, name)
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
    }
    return yield* Effect.die(new Error(`${name} is not installed on PATH`))
  }).pipe(Effect.provide(NodeServices.layer))

const session = <A, E>(
  use: (context: {
    readonly kernel: KernelShape
    readonly root: string
    readonly otherRoot: string
    readonly fs: FileSystem.FileSystem
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-suggested-home-' })
    const gitExecutable = yield* executable('git')
    const jjExecutable = yield* executable('jj')
    const git = yield* makeGit({ command: gitExecutable, environment: gitEnvironment })
    const makeRepo = (prefix: string) =>
      Effect.gen(function* () {
        const dir = yield* fs.makeTempDirectoryScoped({ prefix })
        yield* Effect.addFinalizer(() => fs.remove(`${dir}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* fs.makeDirectory(dir, { recursive: true })
        yield* git.text(['init', '-b', 'main'], { cwd: dir })
        yield* fs.writeFileString(path.join(dir, 'README.md'), 'base\n')
        yield* git.text(['add', '-A'], { cwd: dir })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'base'], { cwd: dir })

        return dir
      })
    const root = yield* makeRepo('notrecode-suggested-repo-')
    const otherRoot = yield* makeRepo('notrecode-suggested-other-')
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      workspacePlugin({ command: jjExecutable, git: { command: gitExecutable }, environment: gitEnvironment, minFreeGb: 0, home }),
      delegationPlugin(),
      personOnlyPlugin,
    ])
    const configured = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))

    return yield* use({ kernel, root, otherRoot, fs }).pipe(Effect.provide(configured))
  }).pipe(Effect.provide(services), Effect.scoped)

const createParent = (kernel: KernelShape, project: string) => kernel.invoke(threadsCreate, { title: 'Parent thread', project }).pipe(withInvocation(alice))

const suggest = (
  kernel: KernelShape,
  thread: string,
  tasks: readonly [{ readonly title: string; readonly prompt: string; readonly folder?: string }, ...{ readonly title: string; readonly prompt: string; readonly folder?: string }[]],
) => kernel.invoke(delegationSuggestTasks, { thread, tasks }).pipe(withInvocation(lead))

const start = (
  kernel: KernelShape,
  input: {
    readonly thread: string
    readonly message: string
    readonly taskIds: readonly [string, ...string[]]
    readonly where: 'workspace' | 'here'
    readonly base?: string
  },
  as: Invocation = alice,
) => kernel.invoke(delegationStartSuggested, input).pipe(withInvocation(as))

const state = (kernel: KernelShape, thread: string, message: string) => kernel.invoke(delegationSuggestedState, { thread, message }).pipe(withInvocation(alice))

const textOf = (message: { readonly parts: ReadonlyArray<{ readonly _tag: string; readonly text?: string }> }) =>
  message.parts.flatMap(part => (part._tag === 'Text' && part.text !== undefined ? [part.text] : [])).join('\n')

const workspacePath = (kernel: KernelShape, thread: string) =>
  kernel.invokeEncoded('workspaces.get', { thread }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ path: Schema.String }))),
    Effect.map(found => found.path),
  )

describe('delegation.startSuggested', () => {
  it.effect('starts one task in its own workspace with its prompt sent, and suggestedState reads it', () =>
    session(({ kernel, root, otherRoot, fs }) =>
      Effect.gen(function* () {
        const parent = yield* createParent(kernel, root)
        const suggested = yield* suggest(kernel, parent.id, [
          { title: 'Write the docs', prompt: 'Write the docs.\nInclude every operation.', folder: otherRoot },
          { title: 'Run the checks', prompt: 'Run the checks.' },
        ])
        const [first, second] = suggested.tasks
        assert.isDefined(first)
        assert.isDefined(second)
        assert.deepStrictEqual(yield* state(kernel, parent.id, suggested.messageId), { started: {} })

        const started = yield* start(kernel, { thread: parent.id, message: suggested.messageId, taskIds: [first.id], where: 'workspace' })
        const newThread = started.started[first.id]
        assert.isDefined(newThread)
        assert.notStrictEqual(newThread, parent.id)
        assert.isUndefined(started.started[second.id])
        assert.deepStrictEqual(yield* state(kernel, parent.id, suggested.messageId), { started: { [first.id]: newThread } })
        // What started is read with the card's thread: another thread naming the same message reads nothing.
        assert.deepStrictEqual(yield* state(kernel, newThread, suggested.messageId), { started: {} })

        const created = yield* kernel.invoke(threadsGet, { thread: newThread }).pipe(withInvocation(alice))
        assert.strictEqual(created.project, otherRoot, 'the task folder decides the project')
        const tree = yield* kernel.invoke(threadsTree, { threadId: newThread }).pipe(withInvocation(alice))
        assert.strictEqual(tree.nodes.find(node => node.thread.id === newThread)?.parent?.threadId, parent.id, 'nested under the thread')
        const path = yield* workspacePath(kernel, newThread)
        assert.isTrue(yield* fs.exists(path), 'the workspace checkout exists')

        const stored = yield* kernel.invoke(messagesList, { thread: newThread }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          stored.messages.map(message => [textOf(message), message.author.kind, message.author.id]),
          [['Write the docs.\nInclude every operation.', 'human', 'alice']],
        )
      }),
    ),
  )

  it.effect('start all makes one thread per task, each with its own prompt, in the thread’s folder', () =>
    session(({ kernel, root }) =>
      Effect.gen(function* () {
        const parent = yield* createParent(kernel, root)
        const suggested = yield* suggest(kernel, parent.id, [
          { title: 'Count apples', prompt: 'Count the apples.' },
          { title: 'Count pears', prompt: 'Count the pears.' },
        ])
        const [firstTask, ...otherTasks] = suggested.tasks
        assert.isDefined(firstTask)
        const ids: [string, ...string[]] = [firstTask.id, ...otherTasks.map(task => task.id)]
        const started = yield* start(kernel, { thread: parent.id, message: suggested.messageId, taskIds: ids, where: 'workspace' })
        const threads = ids.map(id => started.started[id])
        assert.lengthOf(new Set(threads), 2)
        for (const [index, thread] of threads.entries()) {
          assert.isDefined(thread)
          const created = yield* kernel.invoke(threadsGet, { thread }).pipe(withInvocation(alice))
          assert.strictEqual(created.project, root, 'no task folder: the thread’s project')
          const stored = yield* kernel.invoke(messagesList, { thread }).pipe(withInvocation(alice))
          assert.deepStrictEqual(stored.messages.map(textOf), [suggested.tasks[index]?.prompt])
        }
        const all = yield* kernel.invoke(threadsList, {}).pipe(withInvocation(alice))
        assert.strictEqual(all.threads.length, 3)
      }),
    ),
  )

  it.effect('here sends the prompt into the same thread as the person’s message and starts no thread', () =>
    session(({ kernel, root }) =>
      Effect.gen(function* () {
        const parent = yield* createParent(kernel, root)
        const suggested = yield* suggest(kernel, parent.id, [{ title: 'Do it now', prompt: 'Do it now, here.' }])
        const taskId = suggested.tasks[0]?.id ?? ''
        const started = yield* start(kernel, { thread: parent.id, message: suggested.messageId, taskIds: [taskId], where: 'here' })
        assert.deepStrictEqual(started.started, { [taskId]: parent.id })
        const all = yield* kernel.invoke(threadsList, {}).pipe(withInvocation(alice))
        assert.strictEqual(all.threads.length, 1)
        const stored = yield* kernel.invoke(messagesList, { thread: parent.id }).pipe(withInvocation(alice))
        const messages = stored.messages.filter(message => textOf(message) === 'Do it now, here.')
        assert.lengthOf(messages, 1)
        assert.strictEqual(messages[0]?.author.kind, 'human')
        assert.strictEqual(messages[0]?.author.id, 'alice')
        assert.deepStrictEqual(yield* state(kernel, parent.id, suggested.messageId), { started: { [taskId]: parent.id } })
      }),
    ),
  )

  it.effect('a second press does nothing and returns the first result', () =>
    session(({ kernel, root }) =>
      Effect.gen(function* () {
        const parent = yield* createParent(kernel, root)
        const suggested = yield* suggest(kernel, parent.id, [{ title: 'Once', prompt: 'Run only once.' }])
        const taskId = suggested.tasks[0]?.id ?? ''
        const input = { thread: parent.id, message: suggested.messageId, taskIds: [taskId] as const, where: 'workspace' as const }
        const first = yield* start(kernel, input)
        const threadsAfterFirst = (yield* kernel.invoke(threadsList, {}).pipe(withInvocation(alice))).threads.length
        const second = yield* start(kernel, input)
        assert.deepStrictEqual(second, first)
        const threadsAfterSecond = (yield* kernel.invoke(threadsList, {}).pipe(withInvocation(alice))).threads.length
        assert.strictEqual(threadsAfterSecond, threadsAfterFirst, 'no second thread')
        const thread = first.started[taskId] ?? ''
        const stored = yield* kernel.invoke(messagesList, { thread }).pipe(withInvocation(alice))
        assert.lengthOf(stored.messages, 1, 'the prompt is sent once')
        assert.deepStrictEqual(yield* state(kernel, parent.id, suggested.messageId), { started: first.started })
      }),
    ),
  )

  it.effect('refuses an agent caller and starts nothing', () =>
    session(({ kernel, root }) =>
      Effect.gen(function* () {
        const parent = yield* createParent(kernel, root)
        const suggested = yield* suggest(kernel, parent.id, [{ title: 'Not for agents', prompt: 'Do not start this.' }])
        const taskId = suggested.tasks[0]?.id ?? ''
        const refused = yield* Effect.flip(start(kernel, { thread: parent.id, message: suggested.messageId, taskIds: [taskId], where: 'workspace' }, lead))
        assert.strictEqual(refused._tag, 'OperationDenied')
        assert.include(String('reason' in refused ? refused.reason : ''), 'on the suggested task card')
        assert.strictEqual((yield* kernel.invoke(threadsList, {}).pipe(withInvocation(alice))).threads.length, 1)
        assert.deepStrictEqual(yield* state(kernel, parent.id, suggested.messageId), { started: {} })
      }),
    ),
  )
})
