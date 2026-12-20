import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { projectChecksPlugin } from '@notrecode/project-checks'
import type { CheckDefinition } from '@notrecode/project-checks/contracts'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { Effect, Fiber, FileSystem, Layer, Path, Ref, Schema } from 'effect'
import { type IntegrationQueueOptions, integrationsEnqueue } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { asThread, collect, database, initRepo, platform, preparedThread } from './harness.ts'

/**
 * The refusal advice (`integration-queue.refusalAdvice: 'decide'`): an entry the gate refuses is put to the `decide.ask`
 * seam as "did this change cause the failure, or is it unrelated (a known baseline, a flake)?", and the answer is recorded
 * on the refused entry. The refusal stands either way: nothing here requeues or lands.
 */

/**
 * A rules judge standing in for `decide.ask`: no model, one deterministic answer per test. It is a real implementation of
 * the seam, loaded instead of `@notrecode/decide`, which is why the queue reaches the judge by operation id and depends on
 * no decide package.
 */
const RulesAsk = defineOperation({
  id: 'decide.ask',
  kind: 'mutation',
  description: 'A rules judge: answers what the test told it to, and records the questions it read.',
  input: Schema.Struct({
    question: Schema.String,
    criteria: Schema.String,
    evidence: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({
    /** A `decide.ask` answer is `pass` or `fail`; this judge can also say nothing, which the advice reads as abstain. */
    verdict: Schema.String,
    reason: Schema.String,
    decidedBy: Schema.String,
    model: Schema.NullOr(Schema.String),
    costMicros: Schema.Int,
  }),
})

/** The three fields of one question, as the judge saw them. */
interface Asked {
  readonly question: string
  readonly criteria: string
  readonly evidence: string
}

/** Answers `verdict` with `reason` and appends every question it was handed, so a test can read the wires. */
const rulesJudge = (options: { readonly asked: Ref.Ref<ReadonlyArray<Asked>>; readonly verdict: string; readonly reason: string }) =>
  definePlugin({
    id: 'integration-queue-test-refusal-judge',
    version: '0.0.0',
    operations: [RulesAsk],
    setup: Effect.succeed([
      contribute(RulesAsk).impl({
        name: 'rules',
        strength: 'default',
        run: input =>
          Ref.update(options.asked, previous => [...previous, { question: input.question, criteria: input.criteria, evidence: input.evidence ?? '' }]).pipe(
            Effect.as({ verdict: options.verdict, reason: options.reason, decidedBy: 'integration-queue-test/rules-judge', model: null, costMicros: 0 }),
          ),
      }),
    ]),
  })

/** The jj and git identity every spawned command gets: a fresh repository configures none of its own. */
const environment = {
  JJ_USER: 'Notrecode Test',
  JJ_EMAIL: 'test@notrecode.local',
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  GIT_ALLOW_PROTOCOL: 'file',
}

/** The absolute path of an installed binary: a spawned command gets one, which keeps these tests fast on Nix. */
const binary = (name: string) =>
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

/**
 * The fixture kernel: the queue's own suite (`boot` in the harness) plus a judge, since the advice is the one thing that
 * needs a `decide.ask` implementation the queue does not ship.
 */
const boot = (
  input: {
    readonly filename: string
    readonly declared: ReadonlyArray<CheckDefinition>
    readonly asked: Ref.Ref<ReadonlyArray<Asked>>
    readonly verdict: string
    readonly reason: string
  } & IntegrationQueueOptions,
) =>
  Effect.gen(function* () {
    const { filename, declared, asked, verdict, reason, ...options } = input
    const command = yield* binary('jj')
    const git = yield* binary('git')
    // Built for the whole test, not around this effect: a layer provided to the kernel closes its connection when it returns.
    const services = yield* Layer.build(SqlitePlatform.node({ filename }))
    return yield* makeKernelWithBus([
      runsPlugin(),
      threadsPlugin,
      workspacePlugin({ command, git: { command: git }, environment }),
      toolsCorePlugin(),
      projectChecksPlugin({ checks: [...declared] }),
      rulesJudge({ asked, verdict, reason }),
      integrationQueuePlugin(options),
    ]).pipe(Effect.provideContext(services))
  })

/** A declared check that always fails and prints one line naming what broke. */
const alwaysRed: CheckDefinition = {
  id: 'red',
  command: '/bin/sh',
  args: ['-c', 'echo "AssertionError: expected 1 to be 2"; exit 1'],
}

/** One thread enqueued, watched until its entry settled: the entry and the questions the judge read. */
const refuseOneThread = (input: { readonly verdict: string; readonly reason: string } & IntegrationQueueOptions) =>
  Effect.gen(function* () {
    const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
    const { root } = yield* initRepo
    const kernel: KernelShape = yield* boot({ filename: yield* database, declared: [alwaysRed], asked, ...input })
    const thread = yield* preparedThread(kernel, { root, title: 'red', file: 'broken.txt', content: 'b\n', message: 'adds broken.txt' })
    const watched = yield* collect(kernel, 1)
    yield* kernel.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)))
    const outcome = yield* Fiber.join(watched)

    return { asked: yield* Ref.get(asked), entry: [...outcome.latest.values()][0] }
  })

describe('integration queue refusal advice', () => {
  it.live(
    'off (the default) refuses as before and asks no judge',
    () =>
      Effect.gen(function* () {
        const { asked, entry } = yield* refuseOneThread({ verdict: 'pass', reason: 'this would be recorded if anyone asked' })
        assert.strictEqual(entry?.status, 'refused', entry?.note ?? undefined)
        assert.include(entry?.note ?? '', 'red failed alone: AssertionError: expected 1 to be 2')
        assert.notInclude(entry?.note ?? '', 'judge', 'off records no advice')
        assert.lengthOf(asked, 0, 'off spends no tokens: decide.ask is never called')
      }).pipe(Effect.provide(platform)),
    // One real jj repository, a rebase and a gate run: the budget of the spawned commands, not a sleep.
    60_000,
  )

  it.live(
    'a judge that blames the change records it on the refused entry',
    () =>
      Effect.gen(function* () {
        const { asked, entry } = yield* refuseOneThread({ refusalAdvice: 'decide', verdict: 'pass', reason: 'broken.txt is what the assertion reads' })
        assert.strictEqual(entry?.status, 'refused', 'advice never reopens the verdict')
        assert.deepStrictEqual([...(entry?.failedChecks ?? [])], ['red'])
        assert.include(entry?.note ?? '', 'red failed alone: AssertionError: expected 1 to be 2', 'the refusal line stays first')
        assert.include(entry?.note ?? '', 'A judge read the failure and called it caused by this change: broken.txt is what the assertion reads')
        assert.lengthOf(asked, 1, 'asked once, for the one refused entry')
        assert.include(asked[0]?.question ?? '', 'cause this failing check', 'the question is the refusal one')
        assert.include(asked[0]?.evidence ?? '', 'red', 'the judge reads the check that failed')
        assert.include(asked[0]?.evidence ?? '', 'AssertionError: expected 1 to be 2', 'and the line it printed')
        assert.include(asked[0]?.evidence ?? '', 'broken.txt', 'and the paths the change touched')
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a judge that calls it unrelated records that, and the entry stays refused',
    () =>
      Effect.gen(function* () {
        const { asked, entry } = yield* refuseOneThread({ refusalAdvice: 'decide', verdict: 'fail', reason: 'the check fails on main too' })
        assert.strictEqual(entry?.status, 'refused', 'a judge cannot requeue or land a refused entry')
        assert.include(
          entry?.note ?? '',
          'A judge read the failure and called it unrelated to this change (a known baseline or a flake): the check fails on main too',
        )
        assert.lengthOf(asked, 1)
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'an abstaining judge records nothing and the refusal note stands alone',
    () =>
      Effect.gen(function* () {
        const { asked, entry } = yield* refuseOneThread({ refusalAdvice: 'decide', verdict: 'not sure', reason: 'ask me again later' })
        assert.strictEqual(entry?.status, 'refused')
        assert.notInclude(entry?.note ?? '', 'judge', 'an answer no verdict can be read from adds nothing')
        assert.lengthOf(asked, 1, 'the judge was asked and abstained')
      }).pipe(Effect.provide(platform)),
    60_000,
  )
})
