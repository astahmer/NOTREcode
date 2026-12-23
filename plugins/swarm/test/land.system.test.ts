import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape, Kernel as KernelTag } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import type { ScriptedStep } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { reviewsList } from '@notrecode/reviews/contracts'
import { runsGet, runsWatch, RunStates } from '@notrecode/runs/contracts'
import { SwarmLand, SwarmStart, SwarmStatusQuery } from '@notrecode/swarm/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { vcsLog } from '@notrecode/workspace/contracts'
import { Effect, Exit, FileSystem, Option, Path, Stream } from 'effect'
import { baseOf, initRepo, scratch, session } from './harness.ts'

const alice = human('alice', { correlationId: 'test' })

/** Every task answers at once; what it does in its workspace is what makes the tasks differ. */
const answer = (_request: ModelRequest) => ({ text: ['done'], usage: { inputTokens: 1_000, outputTokens: 5 } })
const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 20 }, () => answer)

/** Waits for a run's own lifecycle event in a terminal state, replaying the journal first: no polling and no sleep. */
const whenTerminal = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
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

const tasksOf = (tasks: ReadonlyArray<StartTask>): StartInput['tasks'] => {
  const [first, ...rest] = tasks
  if (first === undefined) throw new Error('a packet needs at least one task')
  return [first, ...rest]
}

/** A packet on one landing, with tasks that may depend on each other and an optional final join. */
const packetOf = (
  root: string,
  base: string,
  tasks: ReadonlyArray<{ key: string; own: readonly string[]; dependsOn?: readonly string[] }>,
  join?: { prompt: string; own: readonly string[] },
): StartInput => {
  const startTasks = tasksOf(
    tasks.map((task): StartTask => {
      const start = { key: task.key, prompt: `Change ${task.own[0] ?? 'a file'} and prove it.`, own: [...task.own] }
      return task.dependsOn === undefined ? start : { ...start, dependsOn: [...task.dependsOn] }
    }),
  )
  const packet = { version: 1 as const, repository: root, landing: 'main', base, spec, tasks: startTasks }
  return join === undefined ? packet : { ...packet, join: { prompt: join.prompt, own: [...join.own] } }
}

const coordinator = (kernel: KernelShape, project: string) => kernel.invoke(threadsCreate, { title: 'swarm land e2e', project })

/** The landing bookmark's live commit: what "nothing lands" and "lands once" are both read from. */
const mainTip = (kernel: KernelShape, project: string) =>
  kernel.invoke(vcsLog, { root: project, revset: 'main', limit: 1 }).pipe(Effect.map(read => read.revisions[0]?.commitId ?? ''))

/** A write in a task's workspace: the services are bound outside `session`, so the callbacks only need the kernel. */
const write = (fs: FileSystem.FileSystem, path: Path.Path, workspace: string, name: string, content: string) =>
  fs.writeFileString(path.join(workspace, name), content)

const finished = (kernel: KernelShape, runId: string) =>
  Effect.gen(function* () {
    yield* whenTerminal(kernel, runId)
    return yield* kernel.invoke(runsGet, { runId })
  })

describe('swarm.land', () => {
  it.live(
    'accepts a layer, starts the next on its stacked tip, and takes a dependent’s claim against its input revision',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        const base = yield* baseOf(root.project)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session(
          { home: root.home, project: root.project, turns, swarm: { maxAgents: 3, executor: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const thread = yield* coordinator(kernel, root.project)
            const started = yield* kernel.invoke(SwarmStart, {
              ...packetOf(root.project, base, [
                { key: 'one', own: ['one.txt', 'shared.txt'] },
                { key: 'two', own: ['two.txt'], dependsOn: ['one'] },
              ]),
              threadId: thread.id,
              agent: 'worker',
            })
            const first = started.tasks[0]
            assert.isNotNull(first, 'the first layer starts at once')
            assert.isTrue(
              (first?.threadId ?? '').length > 0 && (first?.workspace ?? '').length > 0,
              'its thread and workspace are recorded before start returns',
            )
            yield* finished(kernel, first?.runId ?? '')
            // The predecessor writes its own files, one of which the dependent does not claim.
            yield* write(fs, path, first?.workspace ?? '', 'one.txt', 'one changed\n')
            yield* write(fs, path, first?.workspace ?? '', 'shared.txt', 'shared by the predecessor\n')

            const afterFirst = yield* kernel.invoke(SwarmLand, { runId: started.runId, confirm: true })
            assert.strictEqual(afterFirst.stage, 'layer-started')
            assert.isTrue(afterFirst.layers[0]?.accepted ?? false, 'layer 0 is accepted: claim-checked and stacked')
            assert.isNotNull(afterFirst.layers[0]?.topCommit, 'the stacked tip is recorded on the layer')
            const second = afterFirst.started.find(task => task.key === 'two')
            assert.isNotNull(second, 'the dependent layer starts once its predecessor is accepted')
            assert.strictEqual(second?.base, afterFirst.layers[0]?.topCommit, 'the dependent branches from the stacked tip, not the packet base')

            yield* finished(kernel, second?.runId ?? '')
            // The dependent's workspace holds the predecessor's file (it branched from its stacked tip), and it writes
            // only its own: its claim diff is taken against its input revision, so shared.txt is not its escape.
            yield* write(fs, path, second?.workspace ?? '', 'two.txt', 'two changed\n')
            const status = yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })
            const dependent = status.tasks.find(task => task.key === 'two')
            assert.deepStrictEqual(
              dependent?.changedPaths.map(change => change.path),
              ['two.txt'],
            )
            assert.deepStrictEqual(dependent?.escaped, [], 'a predecessor’s file is below the input revision, never the dependent’s escape')
            assert.strictEqual(dependent?.inputRevision, afterFirst.layers[0]?.topCommit)

            const landed = yield* kernel.invoke(SwarmLand, { runId: started.runId, confirm: true })
            assert.strictEqual(landed.stage, 'landed')
            assert.strictEqual(landed.landing.state, 'landed')
            assert.isNotNull(landed.landing.reviewId, 'one review gate opened on what landed')
            assert.strictEqual(landed.layers.length, 2)
            const tip = yield* mainTip(kernel, root.project)
            assert.strictEqual(tip, landed.landing.landedCommit, 'the landing bookmark moved once, to the assembled chain')
            const files = yield* kernel.invoke(vcsLog, { root: root.project, revset: `${base}..main`, limit: 10 })
            assert.strictEqual(files.revisions.length, 2, 'two task revisions landed in one move')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    90_000,
  )

  it.live(
    'keeps a sibling’s file out of an accepted task’s claim once the layer stacked',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        const base = yield* baseOf(root.project)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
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
            yield* Effect.forEach(started.tasks, task => finished(kernel, task.runId), { discard: true, concurrency: 2 })
            const [first, second] = started.tasks
            yield* write(fs, path, first?.workspace ?? '', 'one.txt', 'one changed\n')
            yield* write(fs, path, second?.workspace ?? '', 'two.txt', 'two changed\n')

            const landed = yield* kernel.invoke(SwarmLand, { runId: started.runId, confirm: true })
            assert.strictEqual(landed.stage, 'landed')
            const status = yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })
            const [one, two] = status.tasks
            assert.isTrue(one?.accepted ?? false)
            assert.isTrue(two?.accepted ?? false)
            // The stack rebased `two` onto `one`'s tip: a live diff from the layer's input would now read one.txt as
            // `two`'s change. The claim receipt freezes what each task itself changed, so the sibling stays out.
            assert.deepStrictEqual(
              one?.changedPaths.map(change => change.path),
              ['one.txt'],
            )
            assert.deepStrictEqual(
              two?.changedPaths.map(change => change.path),
              ['two.txt'],
            )
            assert.deepStrictEqual(two?.escaped, [])
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'refuses a claim escape with the paths named, and nothing lands',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        const base = yield* baseOf(root.project)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session(
          { home: root.home, project: root.project, turns, swarm: { maxAgents: 3, executor: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const thread = yield* coordinator(kernel, root.project)
            const started = yield* kernel.invoke(SwarmStart, {
              ...packetOf(root.project, base, [{ key: 'one', own: ['one.txt'] }]),
              threadId: thread.id,
              agent: 'worker',
            })
            const first = started.tasks[0]
            assert.isTrue((first?.workspace ?? '').length > 0, 'each task has its own workspace')
            yield* finished(kernel, first?.runId ?? '')
            yield* write(fs, path, first?.workspace ?? '', 'one.txt', 'one changed\n')
            yield* write(fs, path, first?.workspace ?? '', 'stray.txt', 'outside the claim\n')

            const refused = failureOf(yield* Effect.exit(kernel.invoke(SwarmLand, { runId: started.runId, confirm: true })))
            assert.strictEqual(refused._tag, 'SwarmClaimEscaped', 'refusal: ' + refused.message)
            assert.include(refused._tag === 'SwarmClaimEscaped' ? refused.message : '', 'claim-escaped')
            assert.include(refused._tag === 'SwarmClaimEscaped' ? refused.message : '', 'stray.txt')
            assert.deepStrictEqual(
              refused._tag === 'SwarmClaimEscaped' ? refused.tasks : [],
              [{ key: 'one', paths: ['stray.txt'] }],
              'the refusal names the task and every path outside its own',
            )
            assert.strictEqual(yield* mainTip(kernel, root.project), base, 'nothing landed')
            const status = yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })
            assert.strictEqual(status.landing.state, 'open')
            assert.strictEqual(status.layerStates[0]?.accepted, false, 'the layer is not accepted: its claim was not inside own')

            // The dependent's side of the same rule: an edit outside its own does escape, against its input revision.
            const layered = yield* kernel.invoke(SwarmStart, {
              ...packetOf(root.project, base, [
                { key: 'one', own: ['one.txt'] },
                { key: 'two', own: ['two.txt'], dependsOn: ['one'] },
              ]),
              threadId: thread.id,
              agent: 'worker',
            })
            const predecessor = layered.tasks[0]
            yield* finished(kernel, predecessor?.runId ?? '')
            yield* write(fs, path, predecessor?.workspace ?? '', 'one.txt', 'one changed\n')
            const accepted = yield* kernel.invoke(SwarmLand, { runId: layered.runId, confirm: true })
            assert.strictEqual(accepted.stage, 'layer-started')
            const follower = accepted.started.find(task => task.key === 'two')
            yield* finished(kernel, follower?.runId ?? '')
            yield* write(fs, path, follower?.workspace ?? '', 'two.txt', 'two changed\n')
            yield* write(fs, path, follower?.workspace ?? '', 'stray2.txt', 'outside the dependent claim\n')

            const escaped = failureOf(yield* Effect.exit(kernel.invoke(SwarmLand, { runId: layered.runId, confirm: true })))
            assert.strictEqual(escaped._tag, 'SwarmClaimEscaped', 'refusal: ' + escaped.message)
            assert.deepStrictEqual(
              escaped._tag === 'SwarmClaimEscaped' ? escaped.tasks : [],
              [{ key: 'two', paths: ['stray2.txt'] }],
              'the dependent’s own edit outside own is the escape, its input revision excluded',
            )
            assert.strictEqual(yield* mainTip(kernel, root.project), base, 'nothing landed')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    90_000,
  )

  it.live(
    'runs a writing join as its own claimed task on the assembled candidate, then lands once and opens one review gate',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        const base = yield* baseOf(root.project)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session(
          { home: root.home, project: root.project, turns, swarm: { maxAgents: 3, executor: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const thread = yield* coordinator(kernel, root.project)
            const started = yield* kernel.invoke(SwarmStart, {
              ...packetOf(
                root.project,
                base,
                [
                  { key: 'one', own: ['one.txt'] },
                  { key: 'two', own: ['two.txt'], dependsOn: ['one'] },
                ],
                { prompt: 'Assemble both files and report.', own: ['join.txt'] },
              ),
              threadId: thread.id,
              agent: 'worker',
            })
            const first = started.tasks[0]
            assert.isTrue((first?.workspace ?? '').length > 0, 'each task has its own workspace')
            yield* finished(kernel, first?.runId ?? '')
            yield* write(fs, path, first?.workspace ?? '', 'one.txt', 'one changed\n')
            const layerOne = yield* kernel.invoke(SwarmLand, { runId: started.runId, confirm: true })
            assert.strictEqual(layerOne.stage, 'layer-started')
            const second = layerOne.started.find(task => task.key === 'two')
            yield* finished(kernel, second?.runId ?? '')
            yield* write(fs, path, second?.workspace ?? '', 'two.txt', 'two changed\n')

            const joinStage = yield* kernel.invoke(SwarmLand, { runId: started.runId, confirm: true })
            assert.strictEqual(joinStage.stage, 'join-started')
            const join = joinStage.started.find(task => task.key === 'join')
            assert.isNotNull(join, 'the writing join is its own task, started on the assembled candidate')
            assert.strictEqual(join?.base, joinStage.layers[1]?.topCommit, 'the join starts on the assembled candidate, not a task')
            yield* finished(kernel, join?.runId ?? '')
            // The join's own file is its claim: it may touch only what it declared.
            yield* write(fs, path, join?.workspace ?? '', 'join.txt', 'assembled\n')

            const beforeLanding = yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })
            assert.strictEqual(beforeLanding.landing.state, 'open')
            assert.strictEqual(beforeLanding.join?.writing, true)
            assert.deepStrictEqual(beforeLanding.join?.changedPaths, ['join.txt'])

            const landed = yield* kernel.invoke(SwarmLand, { runId: started.runId, confirm: true })
            assert.strictEqual(landed.stage, 'landed')
            assert.isNotNull(landed.review, 'one review gate')
            assert.strictEqual(landed.review?.files, 3, 'the gate covers every file the swarm landed, the join included')
            const tip = yield* mainTip(kernel, root.project)
            assert.strictEqual(tip, landed.landing.landedCommit)
            const landedFiles = yield* kernel.invoke(vcsLog, { root: root.project, revset: `${base}..main`, limit: 10 })
            assert.strictEqual(landedFiles.revisions.length, 3, 'two task revisions and the join landed in one move')
            const reviews = yield* kernel.invoke(reviewsList, { runId: started.runId })
            assert.strictEqual(reviews.length, 1, 'exactly one review gate, never one per task')
            assert.strictEqual(reviews[0]?.status, 'pending')
            assert.strictEqual((yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })).landing.reviewId, reviews[0]?.id)

            // Every scratch bookmark is gone; the landed chain stays reachable from the landing bookmark.
            const status = yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })
            assert.isTrue(status.layerStates.every(layer => layer.accepted))
            // A resumed call moves nothing twice: the base stays where the first landing put it.
            const again = yield* kernel.invoke(SwarmLand, { runId: started.runId, confirm: true })
            assert.strictEqual(again.stage, 'already-landed')
            assert.strictEqual(yield* mainTip(kernel, root.project), tip)
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'starts a read-only join after the landing and reports it, writing nothing',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        const base = yield* baseOf(root.project)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session(
          { home: root.home, project: root.project, turns, swarm: { maxAgents: 3, executor: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const thread = yield* coordinator(kernel, root.project)
            const started = yield* kernel.invoke(SwarmStart, {
              ...packetOf(root.project, base, [{ key: 'one', own: ['one.txt'] }], { prompt: 'Report what landed.', own: [] }),
              threadId: thread.id,
              agent: 'worker',
            })
            const first = started.tasks[0]
            assert.isTrue((first?.workspace ?? '').length > 0, 'the task has its own workspace')
            yield* finished(kernel, first?.runId ?? '')
            yield* write(fs, path, first?.workspace ?? '', 'one.txt', 'one changed\n')

            const landed = yield* kernel.invoke(SwarmLand, { runId: started.runId, confirm: true })
            assert.strictEqual(landed.stage, 'landed')
            const report = landed.started.find(task => task.key === 'join')
            assert.isNotNull(report, 'the read-only join starts after the landing')
            assert.strictEqual(report?.base, landed.landing.base, 'it reads the landed tree, not the candidate')
            assert.strictEqual(yield* mainTip(kernel, root.project), landed.landing.landedCommit, 'the landing happened before the report')
            const status = yield* kernel.invoke(SwarmStatusQuery, { runId: started.runId })
            assert.strictEqual(status.join?.writing, false)
            assert.strictEqual(status.landing.readOnlyJoinRunId, report?.runId)
            yield* finished(kernel, report?.runId ?? '')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    90_000,
  )
})
