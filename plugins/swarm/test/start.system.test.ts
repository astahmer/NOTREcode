import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape, Kernel as KernelTag } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import type { ScriptedStep } from '@notrecode/models'
import { type ModelRequest } from '@notrecode/models/contracts'
import { runsChildren, runsGet, RunStates, runsWatch } from '@notrecode/runs/contracts'
import { SwarmStart, SwarmStatusQuery } from '@notrecode/swarm/contracts'
import { messagesList, threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { workspacesPaths } from '@notrecode/workspace/contracts'
import { Effect, Exit, FileSystem, Option, Path, Stream } from 'effect'
import { baseOf, initRepo, scratch, session } from './harness.ts'

const alice = human('alice', { correlationId: 'test' })

/** Every task answers at once with countable usage: what it does in its workspace is what makes the tasks differ. */
const answer = (_request: ModelRequest) => ({ text: ['done'], usage: { inputTokens: 1_000, outputTokens: 5 } })
const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 20 }, () => answer)

/** Waits for a run's own lifecycle event in a terminal state, replaying the journal first: no polling and no sleep. */
const whenTerminal = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(event => event.event._tag === 'Lifecycle' && ['completed', 'failed', 'cancelled'].includes(event.event.state)),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  )

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a failure')
  const error = exit.cause.reasons.find(reason => reason._tag === 'Fail')
  return error?._tag === 'Fail' ? error.error : assert.fail('expected a typed failure')
}

const spec = 'The repository context every task of this swarm shares, written once and sent byte for byte to each task.'

type StartInput = typeof SwarmStart.input.Type
type StartTask = StartInput['tasks'][number]

/** The Schema's tuple: a packet always holds at least one task, so a scenario passes a list and this names the first. */
const tasksOf = (tasks: ReadonlyArray<StartTask>): StartInput['tasks'] => {
  const [first, ...rest] = tasks
  if (first === undefined) throw new Error('a packet needs at least one task')
  return [first, ...rest]
}

/** A packet on one landing with one layer of disjoint tasks, one per file the fixture holds. */
const packetOf = (root: string, base: string, tasks: ReadonlyArray<{ key: string; own: readonly string[] }>): StartInput => ({
  version: 1,
  repository: root,
  landing: 'main',
  base,
  spec,
  tasks: tasksOf(tasks.map((task): StartTask => ({ key: task.key, prompt: `Change ${task.own[0] ?? 'a file'} and prove it.`, own: [...task.own] }))),
})

/** The coordinator thread a start records, so the run tree has a root the caller owns. */
const coordinator = (kernel: KernelShape, project: string) => kernel.invoke(threadsCreate, { title: 'swarm e2e', project })

describe('swarm.start', () => {
  it.live(
    'starts every task of one layer on its own thread and workspace, journaled under one swarm run',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        const base = yield* baseOf(root.project)
        yield* session(
          { home: root.home, project: root.project, turns, swarm: { maxAgents: 3, executor: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const thread = yield* coordinator(kernel, root.project)
            const started = yield* kernel.invoke(SwarmStart, {
              ...packetOf(root.project, base, [
                { key: 'one', own: ['one.txt'] },
                { key: 'two', own: ['two.txt'] },
                { key: 'three', own: ['three.txt'] },
              ]),
              threadId: thread.id,
              agent: 'worker',
            })
            assert.strictEqual(started.tasks.length, 3)
            const workspaces = started.tasks.map(task => task.workspace)
            assert.isTrue(
              workspaces.every(workspace => workspace !== null),
              'each task has its own workspace',
            )
            assert.strictEqual(new Set(workspaces).size, 3, 'three tasks, three workspaces')
            assert.isTrue(
              started.tasks.every(task => task.base === started.tasks[0]?.base),
              'every task branched from the packet base, not from another task',
            )

            // The run tree: one swarm run, three child turns, each on its own thread.
            const children = yield* kernel.invoke(runsChildren, { runId: started.runId })
            assert.deepStrictEqual(
              children.map(child => child.threadId).sort(),
              started.tasks.map(task => task.threadId).sort(),
              'each task’s turn is a child run of the swarm run, with its own thread',
            )
            assert.isTrue(children.every(child => child.kind === 'agent.turn'))
            assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).kind, 'swarm.run')
            // Each task's thread is a sub-thread of the coordinator, as a delegated child's is: the thread list nests it
            // under the coordinator's row instead of drawing it as a root.
            const nested = yield* kernel.invoke(threadsList, { parent: thread.id })
            assert.deepStrictEqual(
              nested.threads.map(each => each.id).sort(),
              started.tasks.map(task => task.threadId).sort(),
              'every task thread is listed under the coordinator thread',
            )

            yield* Effect.forEach(children, child => whenTerminal(kernel, child.runId), { discard: true, concurrency: 3 })
            for (const task of started.tasks) {
              const run = yield* kernel.invoke(runsGet, { runId: task.runId })
              assert.isTrue(RunStates.isTerminal(run.state), `task ${task.key}'s turn settled`)
            }
            // The swarm run waits on its children's settles, so it completes only when every task's wake reached it: the
            // run tree is one tree, not one run that parks forever beside N children nobody told it about.
            yield* whenTerminal(kernel, started.runId)
            const swarm = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(swarm.state, 'completed')
            const status = yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })
            assert.strictEqual(status.state, 'completed')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'the first message of every task is the packet’s spec, byte for byte, then its own tail',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        const base = yield* baseOf(root.project)
        yield* session(
          { home: root.home, project: root.project, turns, swarm: { maxAgents: 3, executor: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const thread = yield* coordinator(kernel, root.project)
            const started = yield* kernel.invoke(SwarmStart, {
              ...packetOf(root.project, base, [
                { key: 'one', own: ['one.txt'] },
                { key: 'two', own: ['two.txt'] },
              ]),
              threadId: thread.id,
              agent: 'worker',
            })
            const first = yield* Effect.forEach(started.tasks, task =>
              Effect.map(kernel.invoke(messagesList, { thread: task.threadId, limit: 5 }), page => page.messages[0]),
            )
            const texts = first.map(message => {
              const part = message?.parts[0]
              return part?._tag === 'Text' ? part.text : ''
            })
            assert.isTrue(
              texts.every(text => text.startsWith(spec)),
              'every first message starts with the shared spec',
            )
            const tails = texts.map(text => text.slice(spec.length))
            assert.deepStrictEqual(tails, ['\n\ntask one: Change one.txt and prove it.', '\n\ntask two: Change two.txt and prove it.'])
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'status reads every task’s changed paths, the escape outside its claim, and the shared prefix hash',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* scratch
        yield* initRepo(root.project)
        const base = yield* baseOf(root.project)
        yield* session(
          { home: root.home, project: root.project, turns, swarm: { maxAgents: 3, executor: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const thread = yield* coordinator(kernel, root.project)
            const started = yield* kernel.invoke(SwarmStart, {
              ...packetOf(root.project, base, [
                { key: 'one', own: ['one.txt'] },
                { key: 'two', own: ['two.txt'] },
              ]),
              threadId: thread.id,
              agent: 'worker',
            })
            yield* Effect.forEach(started.tasks, task => whenTerminal(kernel, task.runId), { discard: true, concurrency: 2 })

            // What the tasks actually wrote: one inside its claim, one outside it. A declared claim is not a sandbox
            // (§6.1): the status reports the escape, S3 refuses the landing.
            const [first, second] = started.tasks
            yield* fs.writeFileString(path.join(first?.workspace ?? '', 'one.txt'), 'changed\n')
            yield* fs.writeFileString(path.join(second?.workspace ?? '', 'two.txt'), 'changed\n')
            yield* fs.writeFileString(path.join(second?.workspace ?? '', 'stray.txt'), 'outside the claim\n')
            // A rename's two endpoints are both paths of the change: the old file the task removed, the new one it wrote.
            yield* fs.rename(path.join(second?.workspace ?? '', 'three.txt'), path.join(second?.workspace ?? '', 'three-renamed.txt'))

            const status = yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })
            assert.strictEqual(status.tasks.length, 2)
            const [one, two] = status.tasks
            assert.deepStrictEqual(
              one?.changedPaths.map(change => change.path),
              ['one.txt'],
            )
            assert.deepStrictEqual(one?.escaped, [])
            const twoPaths = two?.changedPaths.map(change => change.path).sort()
            assert.deepStrictEqual(twoPaths, ['stray.txt', 'three-renamed.txt', 'two.txt'])
            const renamed = two?.changedPaths.find(change => change.path === 'three-renamed.txt')
            assert.strictEqual(renamed?.previousPath, 'three.txt', 'the rename keeps both endpoints (G10)')
            assert.deepStrictEqual([...(two?.escaped ?? [])].sort(), ['stray.txt', 'three-renamed.txt', 'three.txt'], 'both endpoints outside the claim escape')

            // The claim read is exact, so a rename endpoint never hides in one display path.
            const exact = yield* kernel.invoke(workspacesPaths, { thread: second?.threadId ?? '' })
            assert.isTrue(exact.paths.some(change => change.path === 'three-renamed.txt' && change.previousPath === 'three.txt'))

            // The prefix proof: every task reports the same frozen prefix, and the second task's first call reports what
            // it was served from cache. The scripted model records no provider cache, so the proof is present as data and
            // its pass is the real run's to earn (never a `true` invented by a scripted call).
            assert.isNotNull(status.prefixProof)
            assert.isTrue(status.prefixProof?.shared ?? false, 'children in different workspaces report one prefix hash')
            assert.strictEqual(status.prefixProof?.hashes.length, 1)
            assert.isAbove(status.prefixProof?.atLeast ?? 0, 0, 'the proof names what the cached share must cover')
            assert.isNotNull(status.prefixProof?.secondCall, 'the second task’s first call is readable')
            assert.strictEqual(status.prefixProof?.secondCall?.cachedTokens, 0, 'the scripted provider served nothing from a cache')
            assert.strictEqual(status.prefixProof?.secondCall?.passes, false, 'no provider cache in a scripted run: the proof does not pass itself')
            assert.strictEqual(status.landing.state, 'open')
            assert.isNull(status.landing.reviewId)
            assert.strictEqual(status.join, null)
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'starts the first layer of a multi-layer packet and takes a join, leaving them to swarm.land',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        const base = yield* baseOf(root.project)
        yield* session(
          { home: root.home, project: root.project, turns, swarm: { maxAgents: 3, executor: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const thread = yield* coordinator(kernel, root.project)
            const twoLayers: StartInput = {
              ...packetOf(root.project, base, [
                { key: 'one', own: ['one.txt'] },
                { key: 'two', own: ['two.txt'] },
              ]),
              join: { prompt: 'Assemble the answers.', own: ['README.md'] },
              tasks: [
                { key: 'one', prompt: 'Change one.txt.', own: ['one.txt'] },
                { key: 'two', prompt: 'Change two.txt.', own: ['two.txt'], dependsOn: ['one'] },
              ],
            }
            const started = yield* kernel.invoke(SwarmStart, { ...twoLayers, threadId: thread.id, agent: 'worker' })
            // Only the first layer starts: a dependent waits for its predecessors to be accepted, on their stacked tip.
            assert.deepStrictEqual(
              started.tasks.map(task => task.key),
              ['one'],
            )
            const status = yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })
            assert.deepStrictEqual(status.layers, [['one'], ['two']])
            assert.strictEqual(status.layerStates.length, 2)
            assert.strictEqual(status.layerStates[1]?.accepted, false)
            assert.strictEqual(status.landing.state, 'open')
            assert.isNull(status.join?.threadId, 'the join waits for every layer and the landing it follows')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'status refuses a run that is not a swarm',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        yield* session(
          { home: root.home, project: root.project, turns, swarm: { maxAgents: 3, executor: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const failure = failureOf(yield* Effect.exit(kernel.invoke(SwarmStatusQuery, { runId: 'no-such-run' })))
            assert.strictEqual(failure._tag, 'SwarmRefused')
            assert.include(failure._tag === 'SwarmRefused' ? failure.hint : '', 'runs list')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
