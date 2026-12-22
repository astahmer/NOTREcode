import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { diffstatOf } from '@notrecode/best-of'
import { bestofCancel, bestofCompare, bestofDiscard, bestofGet, bestofStart } from '@notrecode/best-of/contracts'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape, Kernel as KernelTag } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import type { ScriptedStep } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { checksRun } from '@notrecode/project-checks/contracts'
import { runsList, runsWatch, RunStates } from '@notrecode/runs/contracts'
import { threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { workspacesList } from '@notrecode/workspace/contracts'
import { Effect, Exit, FileSystem, Option, Path, Stream } from 'effect'
import { entries } from '../src/exposures.ts'
import { initRepo, scratch, session } from './harness.ts'

const alice = human('alice', { correlationId: 'test' })

/** Every attempt answers the same way: what each one does in its workspace is what makes the attempts differ. */
const answer = (_request: ModelRequest) => ({ text: ['done'] })
const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 20 }, () => answer)

/**
 * Waits for a run's own lifecycle event in a terminal state. `runs.watch` replays the journal first, so a run that
 * already finished is answered at once: no polling and no sleep.
 */
const whenTerminal = (kernel: KernelShape, runId: string, states: ReadonlyArray<string> = ['completed']) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(event => event.event._tag === 'Lifecycle' && states.includes(event.event.state)),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  )

/** The typed error an invocation failed with, for the refusal a guard answers instead of acting. */
const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a failure')
  const error = exit.cause.reasons.find(reason => reason._tag === 'Fail')
  return error?._tag === 'Fail' ? error.error : assert.fail('expected a typed failure')
}

/** The states a driver still holds: a cancelled fan-out must leave only settled runs behind. */
const drivingStates: ReadonlyArray<string> = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']

const startBatch = (project: string) =>
  Effect.flatMap(KernelTag, kernel =>
    Effect.gen(function* () {
      const coordinator = yield* kernel.invoke(threadsCreate, { title: 'fix the failing test', project })
      const started = yield* kernel.invoke(bestofStart, {
        threadId: coordinator.id,
        project,
        task: 'Fix the failing test in the parser.',
        candidates: [{ label: 'fast' }, { label: 'careful', agent: 'worker' }],
      })

      return started.batch
    }),
  )

describe('best-of-N', () => {
  it.live(
    'two attempts on one task land in two workspaces off one base and compare side by side',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* scratch
        yield* initRepo(root.project)
        yield* session(
          { home: root.home, project: root.project, turns },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const batch = yield* startBatch(root.project)
            assert.strictEqual(batch.candidates.length, 2)
            const [first, second] = batch.candidates
            assert.isNotNull(first?.base, 'the batch pins one base')
            assert.strictEqual(first?.base, second?.base, 'every attempt branches from the same revision')
            assert.notStrictEqual(first?.workspace, second?.workspace, 'each attempt has its own workspace')

            yield* whenTerminal(kernel, first?.runId ?? '')
            yield* whenTerminal(kernel, second?.runId ?? '')

            // Each attempt's own work: one writes a file and runs the project checks, the other leaves its workspace
            // untouched. That is the evidence the comparison has to show side by side.
            yield* fs.writeFileString(path.join(first?.workspace ?? '', 'fix.txt'), 'one\ntwo\n')
            yield* kernel.invoke(checksRun, { threadId: first?.threadId ?? '' })

            const comparison = yield* kernel.invoke(bestofCompare, { batch: batch.id })
            assert.strictEqual(comparison.candidates.length, 2)
            const winner = comparison.candidates[0]
            const loser = comparison.candidates[1]
            assert.deepEqual(
              winner === undefined || winner.diffstat === null ? null : winner.diffstat.files.map(file => file.path),
              ['fix.txt'],
              'the diffstat names the file the attempt wrote',
            )
            assert.strictEqual(winner === undefined ? null : (winner.diffstat?.added ?? null), 2)
            assert.strictEqual(winner === undefined ? null : (winner.diffstat?.removed ?? null), 0)
            assert.strictEqual(
              loser === undefined || loser.diffstat === null ? null : loser.diffstat.files.length,
              0,
              'the untouched attempt has an empty diffstat',
            )
            assert.isTrue(winner !== undefined && winner.checks !== null && winner.checks.done, 'the attempt that ran the checks passes them')
            assert.strictEqual(comparison.recommended, 0, 'the ranked winner is the one that passed its checks')
            assert.deepStrictEqual(
              comparison.ranking.map(entry => entry.index),
              [0, 1],
            )
            assert.include(comparison.note, 'Nothing is merged')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime, creates two JJ workspaces and runs two scripted agent turns.
    30_000,
  )

  it.live(
    'discarding refuses an attempt whose workspace holds a change nothing else keeps',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* scratch
        yield* initRepo(root.project)
        yield* session(
          { home: root.home, project: root.project, turns },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const batch = yield* startBatch(root.project)
            const [first, second] = batch.candidates
            yield* whenTerminal(kernel, first?.runId ?? '')
            yield* whenTerminal(kernel, second?.runId ?? '')
            yield* fs.writeFileString(path.join(first?.workspace ?? '', 'kept.txt'), 'work\n')

            // The clean attempt goes first: keeping attempt 0 removes attempt 1's workspace.
            const clean = yield* kernel.invoke(bestofDiscard, { batch: batch.id, keep: [0], confirm: true })
            const cleanLoser = clean.discarded[0]
            assert.deepStrictEqual(clean.kept, [0])
            assert.strictEqual(cleanLoser?.index, 1)
            assert.isTrue(cleanLoser?.removed, 'a workspace holding no change of its own is removed')

            // Keeping attempt 1 would drop the change nothing else keeps: the removal is refused, not forced.
            const refused = yield* kernel.invoke(bestofDiscard, { batch: batch.id, keep: [1], confirm: true })
            const held = refused.discarded[0]
            assert.strictEqual(held?.index, 0)
            assert.isFalse(held?.removed, 'the workspace holding an unkept change stays')
            // The refusal is only useful with its recovery: what holds the change and how to keep it or drop it.
            assert.include(held?.reason ?? '', 'notre landing enqueue --thread', 'the refusal names how to land the change it keeps')
            assert.include(held?.reason ?? '', 'force', 'the refusal names the explicit opt-out')
            assert.isTrue(yield* fs.exists(first?.workspace ?? ''), 'its directory is still on disk')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime, creates two JJ workspaces, runs two scripted turns and removes one workspace.
    30_000,
  )

  it.live(
    'unknown keeps leave the whole batch untouched',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* scratch
        yield* initRepo(root.project)
        yield* session(
          { home: root.home, project: root.project, turns },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const batch = yield* startBatch(root.project)
            const [first, second] = batch.candidates
            yield* whenTerminal(kernel, first?.runId ?? '')
            yield* whenTerminal(kernel, second?.runId ?? '')

            // An index no candidate row carries names no attempt: taking it as "keep nothing covered by it" would
            // discard the whole batch, so the call is refused before any loser is derived or removed.
            for (const keep of [[99], [0, 99]]) {
              const refused = failureOf(yield* Effect.exit(kernel.invoke(bestofDiscard, { batch: batch.id, keep, confirm: true })))
              assert.strictEqual(refused._tag, 'BestOfRefused')
              assert.include(refused._tag === 'BestOfRefused' ? refused.message : '', '99', 'the refusal names the index the batch does not have')
              assert.include(refused._tag === 'BestOfRefused' ? refused.hint : '', 'best-of.compare', 'the refusal names how to read the valid indices')
              // Nothing was derived from the unknown index: both workspaces and both candidate rows stay.
              assert.isTrue(yield* fs.exists(first?.workspace ?? ''), 'candidate 0 keeps its workspace directory')
              assert.isTrue(yield* fs.exists(second?.workspace ?? ''), 'candidate 1 keeps its workspace directory')
              const after = yield* kernel.invoke(bestofGet, { batch: batch.id })
              assert.deepStrictEqual(
                after.candidates.map(candidate => candidate.index),
                [0, 1],
                'both attempts are still recorded',
              )
            }

            // The control: a keep naming real candidates follows the existing path, zero indexed.
            const clean = yield* kernel.invoke(bestofDiscard, { batch: batch.id, keep: [0], confirm: true })
            const loser = clean.discarded[0]
            assert.deepStrictEqual(clean.kept, [0])
            assert.strictEqual(loser?.index, 1, 'keeping candidate 0 discards candidate 1')
            assert.isTrue(loser?.removed, 'and only candidate 1’s workspace goes')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime, creates two JJ workspaces, runs two scripted turns and removes one workspace.
    30_000,
  )

  it.live(
    'a cancelled fan-out leaves nothing driving: every attempt settles, and the batch records it',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        yield* session(
          { home: root.home, project: root.project, turns },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const batch = yield* startBatch(root.project)
            const cancelled = yield* kernel.invoke(bestofCancel, { batch: batch.id, reason: 'the user asked' })
            assert.isNotNull(cancelled.batch.cancelledAt, 'the batch records that it was cancelled')

            // Cancelling is idempotent: a second call changes nothing and still answers the record.
            const again = yield* kernel.invoke(bestofCancel, { batch: batch.id })
            assert.strictEqual(again.batch.id, batch.id)

            yield* Effect.forEach(batch.candidates, candidate => whenTerminal(kernel, candidate.runId, RunStates.terminal))
            const byThread = yield* Effect.forEach(batch.candidates, candidate => kernel.invoke(runsList, { threadId: candidate.threadId }))
            assert.deepStrictEqual(
              byThread.flat().filter(run => drivingStates.includes(run.state)),
              [],
              'no run the batch started is still driving',
            )
            const comparison = yield* kernel.invoke(bestofCompare, { batch: batch.id })
            assert.strictEqual(comparison.candidates.length, 2, 'the evidence is still readable after cancelling')
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime, creates two JJ workspaces and runs two scripted agent turns.
    30_000,
  )

  it.live(
    'a fan-out that fails half-way leaves no thread and no workspace behind',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* initRepo(root.project)
        yield* session(
          // No stagger: the second attempt is refused while the first one is already running.
          { home: root.home, project: root.project, turns, bestOf: { stagger: { enabled: false } } },
          Effect.gen(function* () {
            const kernel = yield* KernelTag
            const coordinator = yield* kernel.invoke(threadsCreate, { title: 'fix the failing test', project: root.project })
            const attempt = yield* Effect.exit(
              kernel.invoke(bestofStart, {
                threadId: coordinator.id,
                project: root.project,
                task: 'Fix the failing test in the parser.',
                // The harness registers no `ghost` agent: this attempt is refused after the first one started.
                candidates: [{ label: 'fast' }, { label: 'careful', agent: 'ghost' }],
              }),
            )
            assert.isTrue(Exit.isFailure(attempt), 'a fan-out whose attempt cannot start fails instead of returning a batch')

            const workspaces = yield* kernel.invoke(workspacesList, { project: root.project })
            assert.deepStrictEqual(workspaces, [], 'the aborted fan-out keeps no workspace, and no folder of one')
            const threads = yield* kernel.invoke(threadsList, { project: root.project, includeArchived: true })
            assert.deepStrictEqual(
              threads.threads.map(each => each.id),
              [coordinator.id],
              'only the coordinator thread survives the abort',
            )
          }),
        ).pipe(Effect.provideService(CurrentInvocation, alice))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime, creates one JJ workspace and runs one scripted agent turn.
    30_000,
  )
})

describe('diffstat', () => {
  it('counts files and lines, and reports a cut patch', () => {
    const patch = [
      'diff --git a/one.ts b/one.ts',
      '--- a/one.ts',
      '+++ b/one.ts',
      '@@ -1 +1,2 @@',
      '-old',
      '+new',
      '+more',
      'diff --git a/two.ts b/two.ts',
      '--- a/two.ts',
      '+++ b/two.ts',
      '@@ -1 +0,0 @@',
      '-gone',
    ].join('\n')
    const stat = diffstatOf(patch)
    assert.deepStrictEqual(stat.files, [
      { path: 'one.ts', added: 2, removed: 1 },
      { path: 'two.ts', added: 0, removed: 1 },
    ])
    assert.strictEqual(stat.added, 2)
    assert.strictEqual(stat.removed, 2)
    assert.isFalse(stat.truncated)
    assert.isTrue(diffstatOf(patch, true).truncated)
    assert.strictEqual(diffstatOf('').files.length, 0)
  })
})

describe('the comparison surface', () => {
  it('renders the attempts side by side, with the evidence that put one first', () => {
    const compare = entries.find(candidate => candidate.operation === 'bestof.compare')
    assert.isDefined(compare)
    const rendered = renderOutput({
      spec: compare?.render ?? { _tag: 'Text', lines: [] },
      output: {
        batch: { id: 'b1', threadId: 't0', project: '/repo', task: 'Fix it', base: 'main', createdAt: 0, cancelledAt: null, candidates: [] },
        candidates: [
          {
            batch: 'b1',
            index: 0,
            label: 'fast',
            threadId: 't1',
            runId: 'r1',
            agent: null,
            model: 'scripted/default',
            workspace: '/repo-threads/thread-t1',
            base: 'main',
            createdAt: 0,
            state: 'completed',
            reason: null,
            diffstat: { files: [{ path: 'fix.txt', added: 2, removed: 0 }], added: 2, removed: 0, truncated: false },
            checks: { done: true, freshness: 'current', reason: 'every required check passed' },
            usage: { calls: 2, inputTokens: 20, outputTokens: 5, cachedTokens: 0, costMicros: 12_000, estimatedCalls: 0 },
          },
          {
            batch: 'b1',
            index: 1,
            label: 'careful',
            threadId: 't2',
            runId: 'r2',
            agent: 'worker',
            model: null,
            workspace: '/repo-threads/thread-t2',
            base: 'main',
            createdAt: 0,
            state: 'completed',
            reason: null,
            diffstat: { files: [], added: 0, removed: 0, truncated: false },
            checks: null,
            usage: null,
          },
        ],
        ranking: [
          { index: 0, why: 'checks passed, run completed, 1 file +2/-0, 12000 micros over 2 calls' },
          { index: 1, why: 'checks not run, run completed, 0 files +0/-0, no usage recorded' },
        ],
        recommended: 0,
        note: '2 of 2 attempts finished; 1 passed their checks. Candidate 0 ranks first on that evidence.',
      },
    })
    assert.isDefined(rendered)
    assert.deepStrictEqual(rendered?.table?.columns, ['#', 'label', 'run', 'checks', 'files', '+/-', 'cost', 'model'])
    assert.deepStrictEqual(rendered?.table?.rows[0], ['0', 'fast', 'completed', 'every required check passed', '1', '2/0', '$0.01', 'scripted/default'])
    assert.deepStrictEqual(rendered?.table?.rows[1], ['1', 'careful', 'completed', 'not run', '0', '0/0', 'none', 'default'])
    const text = (rendered?.lines ?? []).map(line => line.text).join('\n')
    assert.include(text, 'recommended: 0')
    assert.include(text, 'Candidate 0 ranks first on that evidence')
  })
})
