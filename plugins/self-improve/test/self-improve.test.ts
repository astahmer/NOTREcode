import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { memoryList, memoryPlugin } from '@notrecode/memory'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { awaitApproval, runKind, runsGet, runsPlugin, runsReject, runsRetry, runsStart } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Clock, Effect, Fiber, FileSystem, Layer, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { improveApply, improveDismiss, improveProposals, improveRecord, improveReview, improveSignals, improveVerdict, operations } from '../src/contracts.ts'
import { makeSelfImprovePlugin, selfImprovePlugin } from '../src/index.ts'
import { defaultIgnoredSlow } from '../src/settings.ts'
import { Friction } from '../src/signals.ts'
import { database, demoClaim, demoFlaky, demoLookup, demoPlugin, inThread } from './harness.ts'

const failIn = (kernel: KernelShape, thread: string) => Effect.ignore(kernel.invoke(demoFlaky, { fail: true }).pipe(withInvocation(inThread(thread))))

const failKey = 'failure:demo.flaky:DemoFailure'

describe('collectors', () => {
  it.effect('records failed calls per operation and error tag, never successes or its own operations', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, selfImprovePlugin])
      yield* kernel.invoke(demoFlaky, { fail: false })
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const result = yield* kernel.invoke(improveSignals, {})
      assert.strictEqual(result.events, 3)
      assert.deepStrictEqual(
        result.signals.map(signal => [signal.key, signal.kind, signal.operationId, signal.hits, signal.threads, signal.recurring]),
        [[failKey, 'failure', 'demo.flaky', 3, 3, true]],
      )
      const sample = result.signals[0]?.samples[0] ?? ''
      assert.include(sample, 'DemoFailure: disk <path> is full')
      assert.include(sample, 'hint: free space and retry')
    }).pipe(Effect.provide(database)),
  )

  // Dogfooding F16: `workspaces.get WorkspaceNotFound` (a probe) topped the signals, sampled as the tag three times.
  it.effect('leaves queries alone by default (probes, and the direct path), and describes a message-less error by its fields', () =>
    Effect.gen(function* () {
      const probe = (kernel: KernelShape) =>
        Effect.forEach(['t1', 't2', 't3'], thread => Effect.ignore(kernel.invoke(demoLookup, { thread }).pipe(withInvocation(inThread(thread)))), {
          discard: true,
        })
      const quiet = yield* makeKernelWithBus([demoPlugin, selfImprovePlugin])
      yield* probe(quiet)
      yield* Effect.ignore(quiet.invoke(demoClaim, { thread: 'abc' }).pipe(withInvocation(inThread('abc'))))
      const recorded = yield* quiet.invoke(improveSignals, {})
      assert.deepStrictEqual(
        recorded.signals.map(signal => [signal.key, signal.samples]),
        [['failure:demo.claim:DemoNotFound', ['DemoNotFound: thread=abc — thread=abc']]],
      )

      assert.isTrue((yield* quiet.explain(demoLookup)).direct, 'an unwrapped query keeps the kernel fast path')

      const counting = yield* makeKernelWithBus([demoPlugin, makeSelfImprovePlugin({ collectors: { queries: true } })])
      yield* probe(counting)
      assert.include(
        (yield* counting.invoke(improveSignals, {})).signals.map(signal => signal.key),
        'failure:demo.lookup:DemoNotFound',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('records calls slower than slowMs, measured on the kernel clock', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, makeSelfImprovePlugin({ slowMs: 1_000 })])
      const fast = yield* Effect.forkChild(kernel.invoke(demoFlaky, { fail: false, waitMs: 10 }))
      yield* TestClock.adjust(10)
      yield* Fiber.join(fast)
      const slow = yield* Effect.forkChild(kernel.invoke(demoFlaky, { fail: false, waitMs: 2_000 }))
      yield* TestClock.adjust(2_000)
      yield* Fiber.join(slow)
      const result = yield* kernel.invoke(improveSignals, { kind: 'slow' })
      assert.deepStrictEqual(
        result.signals.map(signal => [signal.key, signal.hits, signal.samples]),
        [['slow:demo.flaky', 1, ['demo.flaky took 2000 ms']]],
      )
    }).pipe(Effect.provide(database)),
  )

  // Overnight 2026-12-19: runs.start/drive/body (one turn each, by design) took the top three slow signals with ~3 300 hits.
  it.effect('never counts an operation that lasts a whole turn by design as slow', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, makeSelfImprovePlugin({ slowMs: 1_000, ignoreSlow: ['demo.flaky'] })])
      const slow = yield* Effect.forkChild(kernel.invoke(demoFlaky, { fail: false, waitMs: 2_000 }))
      yield* TestClock.adjust(2_000)
      yield* Fiber.join(slow)
      assert.deepStrictEqual((yield* kernel.invoke(improveSignals, { kind: 'slow' })).signals, [])
      assert.includeMembers([...defaultIgnoredSlow], ['agent.run', 'runs.start', 'runs.resume', 'runs.drive', 'runs.body', 'runs.recover'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('records a human correction only right after an agent message', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, selfImprovePlugin])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'fix the build' })
      const say = (kind: 'human' | 'agent', text: string) =>
        kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(inThread(thread.id, kind)))
      yield* say('human', 'no, start with the tests')
      yield* say('agent', 'Done: I rewrote the parser.')
      yield* say('human', 'No, that is not what I asked. Revert it.')
      yield* say('human', 'no really, revert it')
      const result = yield* kernel.invoke(improveSignals, { kind: 'correction' })
      assert.deepStrictEqual(result.signals.map(signal => [signal.key, signal.hits]).sort(), [
        ['correction:messages.send:misunderstood-requirement', 1],
        ['correction:messages.send:unwanted-change', 1],
      ])
    }).pipe(Effect.provide(database)),
  )

  it.effect('looks past a mail between an answer and the complaint about it, and never counts the mail itself', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, selfImprovePlugin])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'fix the build' })
      const say = (kind: 'human' | 'agent' | 'mcp' | 'automation', text: string) =>
        kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(inThread(thread.id, kind)))
      yield* say('agent', 'Done: the menu closes now.')
      yield* say('mcp', 'Mail from another agent: the nightly report looks horrible.')
      yield* say('automation', 'Wake: the timer you set has ended.')
      yield* say('human', 'the menu is still open')
      const result = yield* kernel.invoke(improveSignals, { kind: 'correction' })
      assert.deepStrictEqual(
        result.signals.map(signal => [signal.key, signal.hits]),
        [['correction:messages.send:incomplete-or-unfixed', 1]],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('skips missing run probes but records short ids and failed retries', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), makeSelfImprovePlugin({ collectors: { queries: true } })])
      const runId = '12345678-1234-4321-8123-123456789abc'
      const missing = yield* Effect.flip(kernel.invoke(runsGet, { runId }))
      assert.strictEqual(missing._tag, 'RunNotFound')
      assert.strictEqual((yield* kernel.invoke(improveSignals, {})).events, 0)
      yield* Effect.flip(kernel.invoke(runsGet, { runId: 'abc' }))
      yield* Effect.flip(kernel.invoke(runsRetry, { runId }))
      const report = yield* kernel.invoke(improveSignals, {})
      assert.strictEqual(report.signals.find(signal => signal.key === 'failure:runs.get:RunNotFound')?.hits, 1)
      assert.strictEqual(report.signals.find(signal => signal.key === 'failure:runs.retry:RunNotFound')?.hits, 1)
    }).pipe(Effect.provide(database)),
  )

  it.effect('excludes spent accounts from run failures but keeps genuine errors in the same report', () =>
    Effect.gen(function* () {
      const failing = definePlugin({
        id: 'failing',
        version: '1.0.0',
        setup: Effect.succeed(
          runKind({
            kind: 'fixture.fail',
            description: 'Fails with the supplied reason.',
            input: Schema.String,
            output: Schema.String,
            run: reason => Effect.fail(new Error(reason)),
          }),
        ),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), failing, selfImprovePlugin])
      for (const input of ['Account is spent', 'Disk full']) {
        const run = yield* kernel.invoke(runsStart, { kind: 'fixture.fail', input })
        assert.strictEqual(run.state, 'failed')
      }
      const report = yield* kernel.invoke(improveSignals, {})
      const failure = report.signals.find(signal => signal.key === 'failure:runs.body:RunBodyFailed')
      assert.strictEqual(failure?.hits, 1)
      assert.include(failure?.samples[0] ?? '', 'Disk full')
    }).pipe(Effect.provide(database)),
  )

  it.effect('records rejected approvals and retried runs by run kind', () =>
    Effect.gen(function* () {
      const gated = definePlugin({
        id: 'gated',
        version: '1.0.0',
        setup: Effect.succeed(
          runKind({
            kind: 'fixture.deploy',
            description: 'Waits for a human approval, then completes.',
            input: Schema.Struct({}),
            output: Schema.Struct({}),
            run: input => Effect.as(awaitApproval('deploy to production'), input),
          }),
        ),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), gated, selfImprovePlugin])
      const run = yield* kernel.invoke(runsStart, { kind: 'fixture.deploy', input: {} })
      assert.strictEqual(run.state, 'waitingApproval')
      yield* kernel.invoke(runsReject, { runId: run.runId, reason: 'wrong environment' })
      yield* kernel.invoke(runsRetry, { runId: run.runId })
      const result = yield* kernel.invoke(improveSignals, {})
      assert.deepStrictEqual(result.signals.map(signal => [signal.key, signal.hits, signal.samples]).sort(), [
        ['approval-rejected:runs.reject:fixture.deploy', 1, ['wrong environment']],
        ['run-retried:runs.retry:fixture.deploy', 1, ['fixture.deploy is waitingApproval after runs.retry']],
      ])
    }).pipe(Effect.provide(database)),
  )

  it.effect('keeps at most maxEvents events, dropping the oldest', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeSelfImprovePlugin({ maxEvents: 10 })])
      yield* Effect.forEach(
        Array.from({ length: 15 }, (_, index) => index),
        index =>
          Effect.andThen(TestClock.adjust(1), kernel.invoke(improveRecord, { kind: 'reported', key: `reported:${index}`, excerpt: `friction ${index}` })),
        { discard: true },
      )
      const result = yield* kernel.invoke(improveSignals, { limit: 200 })
      assert.strictEqual(result.events, 10)
      assert.strictEqual(result.oldestEventAt, Math.min(...result.signals.map(signal => signal.firstAt)))
      assert.isFalse(result.signals.some(signal => signal.key === 'reported:0'))
      assert.isTrue(result.signals.some(signal => signal.key === 'reported:14'))
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-23: one refused `agent.run` held 4,747 of the 5,000 events, and the week's other failures were gone.
  it.effect('a flood of one signal drops its own oldest events, never a rare older signal', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeSelfImprovePlugin({ maxEvents: 10 })])
      const report = (key: string) => Effect.andThen(TestClock.adjust(1), kernel.invoke(improveRecord, { kind: 'reported', key, excerpt: key }))
      yield* report('reported:rare')
      const rareAt = yield* Clock.currentTimeMillis
      yield* Effect.forEach(
        Array.from({ length: 30 }, () => 'reported:flood'),
        report,
        { discard: true },
      )
      const result = yield* kernel.invoke(improveSignals, { limit: 200 })
      const limited = yield* kernel.invoke(improveSignals, { limit: 1, recurring: true })
      assert.strictEqual(limited.oldestEventAt, rareAt)
      assert.strictEqual(limited.events, 10)
      assert.deepStrictEqual(limited.daily, [{ day: 0, operationId: null, outcome: 'reported', count: 31 }])
      const recent = yield* kernel.invoke(improveSignals, { since: rareAt + 1 })
      assert.strictEqual(recent.oldestEventAt, rareAt + 22)
      assert.isNull((yield* kernel.invoke(improveSignals, { kind: 'slow' })).oldestEventAt)
      assert.deepStrictEqual(
        result.signals.map(signal => [signal.key, signal.hits]),
        [
          ['reported:flood', 9],
          ['reported:rare', 1],
        ],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('counts evicted and raw events by operation and outcome for 14 UTC days', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeSelfImprovePlugin({ maxEvents: 10 })])
      const day = 86_400_000
      const start = Math.floor((yield* Clock.currentTimeMillis) / day) * day
      const empty = yield* kernel.invoke(improveSignals, {})
      assert.isNull(empty.oldestDailyAt)
      assert.deepStrictEqual(empty.daily, [])
      const record = (operationId: string, kind: 'failure' | 'slow') =>
        kernel.invoke(improveRecord, { kind, operationId, key: `${kind}:${operationId}`, excerpt: 'sample' })
      yield* record('demo.a', 'failure')
      yield* TestClock.adjust(day)
      yield* record('demo.a', 'slow')
      yield* record('demo.b', 'failure')
      yield* Effect.forEach(Array.from({ length: 12 }), () => record('demo.a', 'failure'), { discard: true })
      const result = yield* kernel.invoke(improveSignals, { limit: 1 })
      assert.strictEqual(result.events, 10)
      assert.strictEqual(result.oldestDailyAt, start)
      assert.deepStrictEqual(result.daily, [
        { day: start, operationId: 'demo.a', outcome: 'failure', count: 1 },
        { day: start + day, operationId: 'demo.a', outcome: 'failure', count: 12 },
        { day: start + day, operationId: 'demo.a', outcome: 'slow', count: 1 },
        { day: start + day, operationId: 'demo.b', outcome: 'failure', count: 1 },
      ])
      const filtered = yield* kernel.invoke(improveSignals, { kind: 'slow', since: start + day + 1 })
      assert.isNull(filtered.oldestEventAt)
      assert.deepStrictEqual(filtered.daily, result.daily.slice(2, 3))
      const review = yield* kernel.invoke(improveReview, {})
      assert.strictEqual(review.oldestEventAt, result.oldestEventAt)
      assert.strictEqual(review.oldestDailyAt, start)
      assert.deepStrictEqual(review.daily, result.daily)
      yield* TestClock.adjust(12 * day)
      assert.strictEqual((yield* kernel.invoke(improveSignals, {})).oldestDailyAt, start)
      yield* TestClock.adjust(day)
      assert.deepStrictEqual((yield* kernel.invoke(improveSignals, {})).daily, result.daily.slice(1))
      yield* TestClock.adjust(day)
      assert.isNull((yield* kernel.invoke(improveSignals, {})).oldestDailyAt)
    }).pipe(Effect.provide(database)),
  )

  it.effect('redacts credential shapes and clips excerpts', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([selfImprovePlugin])
      const event = yield* kernel.invoke(improveRecord, {
        kind: 'reported',
        key: 'reported:auth',
        excerpt: `the call sent Bearer abcdefghijklmnopqrstuvwxyz and api_key=sk-live-1234567890abcdef ${'x'.repeat(400)}`,
      })
      assert.notInclude(event.excerpt, 'abcdefghijklmnop')
      assert.notInclude(event.excerpt, '1234567890abcdef')
      assert.isAtMost(event.excerpt.length, 240)
    }).pipe(Effect.provide(database)),
  )
})

describe('review', () => {
  // Dogfooding F16: at 3 threads or 10 hits, one person's session never proposed anything.
  it.effect('proposes once the same failure comes back three times in one thread (defaults: 2 threads or 3 hits)', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, selfImprovePlugin])
      yield* Effect.forEach([1, 2, 3], () => failIn(kernel, 'solo'), { discard: true })
      const reviewed = yield* kernel.invoke(improveReview, {})
      assert.deepStrictEqual(
        reviewed.proposals.map(item => [item.key, item.hits, item.threads]),
        [[failKey, 3, 1]],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('turns recurring signals into one rule proposal per key, re-proposing a dismissed key only on new evidence', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, selfImprovePlugin, modelsPlugin({ usage: false }), scriptedModels({ turns: [] })])
      yield* failIn(kernel, 'once')
      const quiet = yield* kernel.invoke(improveReview, {})
      assert.deepStrictEqual(quiet.proposals, [], 'one failure in one thread is an incident, not a recurring signal')
      assert.deepStrictEqual(quiet.warnings, [
        'no signal is recurring yet: 1 key(s) were seen in fewer than 2 threads and fewer than 3 times. `improve.signals` lists them; plugins.builtin.self-improve.config.recurring lowers the bar.',
      ])

      yield* Effect.forEach(['t1', 't2'], thread => failIn(kernel, thread), { discard: true })
      const first = yield* kernel.invoke(improveReview, {})
      assert.strictEqual(first.model, null, 'the model review is off by default: an exhausted script would have failed')
      assert.deepStrictEqual(first.warnings, [])
      const [proposal] = first.proposals
      assert.deepStrictEqual(
        first.proposals.map(item => [item.key, item.target, item.source, item.status, item.hits, item.threads, item.patch]),
        [[failKey, 'test', 'rules', 'open', 3, 3, null]],
      )
      assert.include(proposal?.title ?? '', 'demo.flaky')

      yield* failIn(kernel, 't4')
      const second = yield* kernel.invoke(improveReview, {})
      assert.deepStrictEqual(
        second.proposals.map(item => [item.id, item.hits]),
        [[proposal?.id, 4]],
        'an open proposal is refreshed, not duplicated',
      )

      yield* TestClock.adjust(1)
      const dismissed = yield* kernel.invoke(improveDismiss, { id: proposal?.id ?? '', reason: 'the disk was full on a CI runner' })
      assert.strictEqual(dismissed.status, 'dismissed')
      yield* TestClock.adjust(1)
      yield* failIn(kernel, 't5')
      assert.deepStrictEqual((yield* kernel.invoke(improveReview, {})).proposals, [], 'no new evidence, no new attempt')

      yield* Effect.forEach(
        Array.from({ length: 10 }, (_, index) => `n${index}`),
        thread => failIn(kernel, thread),
        { discard: true },
      )
      const reopened = yield* kernel.invoke(improveReview, {})
      assert.strictEqual(reopened.proposals.length, 1)
      assert.notStrictEqual(reopened.proposals[0]?.id, proposal?.id)

      const all = yield* kernel.invoke(improveProposals, { status: 'all' })
      assert.deepStrictEqual(all.proposals.map(item => item.status).sort(), ['dismissed', 'open'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('lets an opt-in model refine proposals, keeping only known keys and guidance-only patches', () =>
    Effect.gen(function* () {
      const patch = ['*** Begin Patch', '*** Update File: AGENTS.md', '@@', ' # Rules', '+1. Check free disk space before a long build.', '*** End Patch'].join(
        '\n',
      )
      const answer = JSON.stringify({
        proposals: [
          { key: failKey, target: 'agents-md', title: 'Check disk space first', rationale: 'Every sample is a full disk.', patch },
          { key: 'failure:made.up:Nope', target: 'test', title: 'Invented', rationale: 'Not a real key.', patch: null },
        ],
      })
      const kernel = yield* makeKernelWithBus([
        demoPlugin,
        makeSelfImprovePlugin({ review: { enabled: true, model: 'scripted/default' } }),
        modelsPlugin({ usage: false }),
        scriptedModels({ turns: [{ text: ['Here you go:\n```json\n', answer, '\n```'] }] }),
      ])
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const reviewed = yield* kernel.invoke(improveReview, {})
      assert.strictEqual(reviewed.model, 'scripted/default')
      assert.deepStrictEqual(
        reviewed.proposals.map(item => [item.key, item.target, item.title, item.source, item.patch]),
        [[failKey, 'agents-md', 'Check disk space first', 'model', patch]],
      )
      assert.strictEqual(reviewed.warnings.length, 1)
      assert.include(reviewed.warnings[0] ?? '', 'unknown key')
    }).pipe(Effect.provide(database)),
  )

  it.effect('keeps rule proposals and warns when the model fails', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        demoPlugin,
        makeSelfImprovePlugin({ review: { enabled: true, model: 'scripted/default' } }),
        modelsPlugin({ usage: false }),
        scriptedModels({ turns: [{ fail: 'auth' }] }),
      ])
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const reviewed = yield* kernel.invoke(improveReview, {})
      assert.strictEqual(reviewed.model, null)
      assert.deepStrictEqual(
        reviewed.proposals.map(item => item.source),
        ['rules'],
      )
      assert.include(reviewed.warnings[0] ?? '', 'review.enabled')
    }).pipe(Effect.provide(database)),
  )
})

const dayMillis = 86_400_000

describe('retro ceiling', () => {
  /** The retro's own participant: what its model calls are charged to, whatever the caller. */
  const retro = 'self-improve:retro'
  /** How a trigger fire calls an operation (`plugins/triggers`): an automation, with no person behind it. */
  const asTrigger = (id: string): Invocation => ({
    participant: { id: `trigger:${id}`, kind: 'automation' },
    scope: {},
    correlationId: `trigger:${id}:1`,
  })

  it.effect('charges the retro model call to its own participant, not to the agent or trigger that asked', () =>
    Effect.gen(function* () {
      const answer = JSON.stringify({ proposals: [{ key: failKey, target: 'agents-md', title: 'Check disk space', rationale: 'Disks fill.', patch: null }] })
      const kernel = yield* makeKernelWithBus([
        demoPlugin,
        makeSelfImprovePlugin({ review: { enabled: true, model: 'scripted/default', dailyCeilingMicros: 1_000_000 } }),
        modelsPlugin(),
        scriptedModels({
          turns: [{ text: [answer], usage: { inputTokens: 1_000, outputTokens: 100 } }],
          price: { inputPerMillion: 1_000_000, outputPerMillion: 2_000_000 },
        }),
        usagePlugin,
      ]).pipe(Effect.provide(memoryUsageStore))
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const reviewed = yield* kernel.invoke(improveReview, {}).pipe(withInvocation(inThread('retro')))
      assert.strictEqual(reviewed.model, 'scripted/default', 'an agent acting for a person runs the paid retro when a ceiling is set')
      assert.isNull(reviewed.skipped)

      const byParticipant = yield* kernel.invoke(usageReport, { groupBy: 'participant' })
      assert.deepStrictEqual(
        byParticipant.groups.map(group => [group.key, group.calls]),
        [[retro, 1]],
        'the call is charged to the plugin’s own participant, never to the caller (coder) or the trigger',
      )
      assert.isAtLeast(byParticipant.groups[0]?.costMicros ?? 0, 1)
    }).pipe(Effect.provide(database)),
  )

  it.effect('skips the retro once the day is spent, recording why and when the ceiling resets', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        demoPlugin,
        makeSelfImprovePlugin({ review: { enabled: true, model: 'scripted/default', dailyCeilingMicros: 1_000 } }),
        modelsPlugin(),
        // An exhausted script: any model call would fail, so a skip is the only way the review still returns rules.
        scriptedModels({ turns: [] }),
        usagePlugin,
      ]).pipe(Effect.provide(memoryUsageStore))
      const now = yield* Clock.currentTimeMillis
      yield* kernel.invoke(usageRecord, {
        provider: 'scripted',
        model: 'scripted/default',
        participant: retro,
        inputTokens: 10,
        outputTokens: 10,
        cachedTokens: 0,
        costMicros: 1_000,
        measured: true,
      })
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })

      const reviewed = yield* kernel.invoke(improveReview, {}).pipe(withInvocation(inThread('retro')))
      assert.strictEqual(reviewed.model, null)
      assert.deepStrictEqual(
        reviewed.proposals.map(item => item.source),
        ['rules'],
        'the free half of the review still runs',
      )
      const skipped = reviewed.skipped
      assert.isNotNull(skipped)
      assert.include(skipped?.reason ?? '', 'self-improve:retro')
      assert.include(skipped?.reason ?? '', 'ceiling')
      assert.strictEqual(skipped?.spentMicros, 1_000)
      assert.strictEqual(skipped?.ceilingMicros, 1_000)
      assert.isAtLeast(skipped?.resetsAt ?? 0, now, 'the next reset is named, never a retry loop')
      assert.strictEqual((skipped?.resetsAt ?? 1) % dayMillis, 0, 'the ceiling window is one UTC day')
      assert.isTrue(reviewed.warnings.some(warning => warning.includes('ceiling')))
    }).pipe(Effect.provide(database)),
  )

  it.effect('runs no automatic retro when no ceiling is set: only a person spends', () =>
    Effect.gen(function* () {
      const answer = JSON.stringify({ proposals: [{ key: failKey, target: 'agents-md', title: 'Check disk space', rationale: 'Disks fill.', patch: null }] })
      const kernel = yield* makeKernelWithBus([
        demoPlugin,
        makeSelfImprovePlugin({ review: { enabled: true, model: 'scripted/default' } }),
        modelsPlugin({ usage: false }),
        scriptedModels({ turns: [{ text: [answer] }] }),
      ])
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })

      const automatic = yield* kernel.invoke(improveReview, {}).pipe(withInvocation(asTrigger('si-nightly')))
      assert.strictEqual(automatic.model, null)
      assert.isNotNull(automatic.skipped)
      assert.include(automatic.skipped?.reason ?? '', 'dailyCeilingMicros')
      assert.isNull(automatic.skipped?.ceilingMicros)
      assert.deepStrictEqual(
        automatic.proposals.map(item => item.source),
        ['rules'],
      )

      const byPerson = yield* kernel.invoke(improveReview, {})
      assert.strictEqual(byPerson.model, 'scripted/default', 'a person at the keyboard may still run the review')
      assert.isNull(byPerson.skipped)
    }).pipe(Effect.provide(database)),
  )
})

describe('apply', () => {
  it.effect('writes a proposal patch through fs.applyPatch only with confirm, once', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'self-improve-ws-' })
      yield* fs.writeFileString(path.join(root, 'AGENTS.md'), '# Rules\n')
      const patch = ['*** Begin Patch', '*** Update File: AGENTS.md', '@@', ' # Rules', '+1. Check free disk space before a long build.', '*** End Patch'].join(
        '\n',
      )
      const answer = JSON.stringify({ proposals: [{ key: failKey, target: 'agents-md', title: 'Check disk space first', rationale: 'Full disks.', patch }] })
      const services = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))
      const kernel = yield* makeKernelWithBus([
        demoPlugin,
        toolsCorePlugin(),
        makeSelfImprovePlugin({ review: { enabled: true, model: 'scripted/default' } }),
        modelsPlugin({ usage: false }),
        scriptedModels({ turns: [{ text: [answer] }] }),
      ]).pipe(Effect.provide(services))
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const [proposal] = (yield* kernel.invoke(improveReview, {})).proposals

      const unconfirmed = yield* Effect.flip(kernel.invokeEncoded(improveApply.id, { id: proposal?.id }))
      assert.strictEqual(unconfirmed._tag, 'InvalidInput', 'confirm has no default')
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'AGENTS.md')), '# Rules\n')

      const applied = yield* kernel.invoke(improveApply, { id: proposal?.id ?? '', confirm: true })
      assert.strictEqual(applied.status, 'applied')
      assert.include(applied.resolution ?? '', 'jj restore AGENTS.md')
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'AGENTS.md')), '# Rules\n1. Check free disk space before a long build.\n')

      const again = yield* Effect.flip(kernel.invoke(improveApply, { id: proposal?.id ?? '', confirm: true }))
      assert.strictEqual(again._tag, 'ProposalNotOpen')
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.effect('marks a proposal without a patch accepted, and names unknown ids', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, selfImprovePlugin])
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const [proposal] = (yield* kernel.invoke(improveReview, {})).proposals
      const accepted = yield* kernel.invoke(improveApply, { id: proposal?.id ?? '', confirm: true })
      assert.strictEqual(accepted.status, 'accepted')
      const missing = yield* Effect.flip(kernel.invoke(improveDismiss, { id: 'nope', reason: 'x' }))
      assert.strictEqual(missing._tag, 'ProposalNotFound')
      assert.include(missing._tag === 'ProposalNotFound' ? missing.hint : '', 'improve.proposals')
    }).pipe(Effect.provide(database)),
  )
})

describe('proof and verdict', () => {
  it.effect('fills the target’s proof and the evidence ids, and refuses to apply a proposal stored without one', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, selfImprovePlugin])
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const [first] = (yield* kernel.invoke(improveReview, {})).proposals
      if (first === undefined) return assert.fail('expected one proposal')
      assert.deepStrictEqual(first.proof, { before: 'notre improve signals', after: 'pnpm exec vitest run plugins' })
      assert.strictEqual(first.target, 'test')
      assert.strictEqual(first.deletes, 0)
      assert.isNull(first.verdict)
      assert.strictEqual(first.evidence?.length, 3)
      assert.strictEqual(new Set(first.evidence ?? []).size, 3, 'each sample keeps the id of the event it came from')

      // A proposal stored before proofs existed still decodes: apply refuses it instead of changing a file blind.
      const sql = yield* SqlClient.SqlClient
      const body = JSON.stringify({
        ...first,
        id: 'legacy-proof',
        key: 'reported:legacy',
        proof: undefined,
        evidence: undefined,
        verdict: undefined,
        deletes: undefined,
      })
      yield* sql`INSERT INTO self_improve_proposals (id, key, status, body, updated_at) VALUES (${'legacy-proof'}, ${'reported:legacy'}, ${'open'}, ${body}, ${1})`
      assert.isTrue((yield* kernel.invoke(improveProposals, { status: 'all' })).proposals.some(item => item.id === 'legacy-proof'))
      const refused = yield* Effect.flip(kernel.invoke(improveApply, { id: 'legacy-proof', confirm: true }))
      assert.strictEqual(refused._tag, 'ProposalRejected')
      assert.include(refused._tag === 'ProposalRejected' ? refused.hint : '', 'improve.review')
    }).pipe(Effect.provide(database)),
  )

  it.effect('records a verdict on a landed proposal and files the why as a feedback note', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, selfImprovePlugin, memoryPlugin()])
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const [first] = (yield* kernel.invoke(improveReview, {})).proposals
      if (first === undefined) return assert.fail('expected one proposal')
      const early = yield* Effect.flip(kernel.invoke(improveVerdict, { id: first.id, verdict: 'helped' }))
      assert.strictEqual(early._tag, 'ProposalNotOpen')

      const accepted = yield* kernel.invoke(improveApply, { id: first.id, confirm: true })
      assert.strictEqual(accepted.status, 'accepted')
      const recorded = yield* kernel.invoke(improveVerdict, { id: first.id, verdict: 'helped', note: 'the case table caught it twice' })
      assert.strictEqual(recorded.proposal.verdict, 'helped')
      assert.include(recorded.proposal.resolution ?? '', 'the case table caught it twice')
      assert.deepStrictEqual(recorded.warnings, [])
      const notes = yield* kernel.invoke(memoryList, { kind: 'feedback' })
      assert.isTrue(notes.some(note => note.text.includes(failKey) && note.text.includes('helped')))

      const missing = yield* Effect.flip(kernel.invoke(improveVerdict, { id: 'nope', verdict: 'hurt' }))
      assert.strictEqual(missing._tag, 'ProposalNotFound')
    }).pipe(Effect.provide(database)),
  )

  it.effect('records a verdict without a memory note when the memory plugin is not loaded', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, selfImprovePlugin])
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const [first] = (yield* kernel.invoke(improveReview, {})).proposals
      if (first === undefined) return assert.fail('expected one proposal')
      yield* kernel.invoke(improveApply, { id: first.id, confirm: true })
      const recorded = yield* kernel.invoke(improveVerdict, { id: first.id, verdict: 'no-observed-effect' })
      assert.strictEqual(recorded.proposal.verdict, 'no-observed-effect')
      assert.deepStrictEqual(recorded.warnings, ['the memory plugin is not loaded, so the verdict was recorded without a note'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('demotes a helped verdict to confounded when the key does not fall within review.watchDays', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([demoPlugin, makeSelfImprovePlugin({ review: { enabled: false, watchDays: 1 } })])
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })
      const [first] = (yield* kernel.invoke(improveReview, {})).proposals
      if (first === undefined) return assert.fail('expected one proposal')
      yield* kernel.invoke(improveApply, { id: first.id, confirm: true })
      yield* TestClock.adjust(1)
      yield* Effect.forEach(['t4', 't5', 't6'], thread => failIn(kernel, thread), { discard: true })
      const recorded = yield* kernel.invoke(improveVerdict, { id: first.id, verdict: 'helped' })
      assert.strictEqual(recorded.proposal.verdict, 'helped')

      yield* TestClock.adjust(24 * 60 * 60 * 1_000 + 1)
      const reviewed = yield* kernel.invoke(improveReview, {})
      assert.deepStrictEqual(reviewed.proposals, [], 'a watched key with the same pressure is not re-proposed')
      assert.isTrue(reviewed.warnings.some(warning => warning.includes('demoted to confounded')))
      const [stored] = (yield* kernel.invoke(improveProposals, { status: 'all' })).proposals
      assert.strictEqual(stored?.verdict, 'confounded')
    }).pipe(Effect.provide(database)),
  )

  it.effect('bounds new proposals per review and says how many wait', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeSelfImprovePlugin({ review: { enabled: false, maxProposals: 1 } })])
      yield* Effect.forEach(
        ['a', 'b', 'c'],
        key =>
          Effect.forEach(
            ['t1', 't2', 't3'],
            thread =>
              kernel.invoke(improveRecord, { kind: 'reported', key: `reported:${key}`, excerpt: `${key} friction` }).pipe(withInvocation(inThread(thread))),
            { discard: true },
          ),
        { discard: true },
      )
      const first = yield* kernel.invoke(improveReview, {})
      assert.strictEqual(first.proposals.length, 1)
      assert.include(first.warnings[0] ?? '', 'review.maxProposals')
      assert.strictEqual((yield* kernel.invoke(improveReview, {})).proposals.length, 2)
      assert.strictEqual((yield* kernel.invoke(improveReview, {})).proposals.length, 3)
    }).pipe(Effect.provide(database)),
  )

  it.effect('drops a model patch that restates an existing AGENTS.md rule, and keeps an amendment that deletes lines', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'self-improve-rules-' })
      yield* fs.writeFileString(path.join(root, 'AGENTS.md'), '# Rules\n1. Check free disk space before a long build.\n')
      const answer = (patch: string) =>
        JSON.stringify({
          proposals: [{ key: failKey, target: 'agents-md', title: 'Check disk space first', rationale: 'Every sample is a full disk.', patch }],
        })
      const duplicate = [
        '*** Begin Patch',
        '*** Update File: AGENTS.md',
        '@@',
        ' # Rules',
        '+1. Check free disk space before a long build.',
        '*** End Patch',
      ].join('\n')
      const amendment = [
        '*** Begin Patch',
        '*** Update File: AGENTS.md',
        '@@',
        ' # Rules',
        '-1. Check free disk space before a long build.',
        '+1. Check free disk space before a long build, then retry once.',
        '*** End Patch',
      ].join('\n')
      const kernel = yield* makeKernelWithBus([
        demoPlugin,
        makeSelfImprovePlugin({ review: { enabled: true, model: 'scripted/default' } }),
        modelsPlugin({ usage: false }),
        scriptedModels({ turns: [{ text: [answer(duplicate)] }, { text: [answer(amendment)] }] }),
      ]).pipe(Effect.provide(Workspace.layer(root)))
      yield* Effect.forEach(['t1', 't2', 't3'], thread => failIn(kernel, thread), { discard: true })

      const first = yield* kernel.invoke(improveReview, {})
      const [proposal] = first.proposals
      assert.strictEqual(proposal?.target, 'agents-md')
      assert.isNull(proposal?.patch, 'a duplicate rule is not written again')
      assert.isTrue(first.warnings.some(warning => warning.includes('restates an AGENTS.md rule')))
      assert.include(proposal?.proof?.after ?? '', 'tooling/agents-md')

      const second = yield* kernel.invoke(improveReview, {})
      assert.strictEqual(second.proposals[0]?.deletes, 1, 'an amendment accounts for the line it removes')
      assert.include(second.proposals[0]?.patch ?? '', 'then retry once')
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})

describe('contracts and pure rules', () => {
  it('every operation input has a JSON Schema an agent tool can offer', () => {
    for (const operation of operations) {
      const document = Schema.toJsonSchemaDocument(operation.input)
      assert.isTrue(Schema.is(Schema.Record(Schema.String, Schema.Json))(document.schema), operation.id)
      assert.isAbove(operation.description?.length ?? 0, 20, operation.id)
      if (operation.kind === 'mutation') assert.include(operation.description ?? '', 'Runs only when', operation.id)
    }
  })

  it('detects a duplicate numbered rule and accounts for the lines a patch removes', () => {
    const rules = Friction.numberedRulesOf('# Rules\n1. Check disk space before a build.\n2. Never push without authorization.\n')
    assert.strictEqual(rules.length, 2)
    assert.isTrue(Friction.duplicateRuleOf({ existing: rules, candidate: '1. Check disk space before a build.' }))
    assert.isFalse(Friction.duplicateRuleOf({ existing: rules, candidate: 'Verify the typecheck gate before answering.' }))
    assert.strictEqual(Friction.deletedLinesOf('*** Begin Patch\n--- a\n-1. old\n+1. new\n*** End Patch'), 1)
  })

  it("proposes a fix of the shell's environment for a CLI's shell failures, not a test of an operation", () => {
    const rule = Friction.ruleProposalFor({
      key: 'failure:shell:no-matches-found',
      kind: 'failure',
      operationId: 'shell',
      hits: 12,
      threads: 3,
      firstAt: 1,
      lastAt: 2,
      recurring: true,
      samples: [],
      evidence: [],
    })
    assert.strictEqual(rule.target, 'plugin-fix')
    assert.strictEqual(rule.title, "Stop agents' shell commands failing with no-matches-found")
  })

  it('scores only pushback at the start of a message', () => {
    assert.deepStrictEqual(Friction.correctionThemesOf('Investigate again and confirm everything'), [])
    assert.deepStrictEqual(Friction.correctionThemesOf('still broken after your change'), ['incomplete-or-unfixed'])
    assert.deepStrictEqual(Friction.correctionThemesOf(`${'context '.repeat(80)} revert it`), [])
  })

  it('hears a complaint said in everyday words, and leaves a plain request alone', () => {
    for (const [text, theme] of [
      ['the export button is still not there', 'incomplete-or-unfixed'],
      ['the totals were never updated', 'incomplete-or-unfixed'],
      ['this page used to show the date', 'incomplete-or-unfixed'],
      ['this table looks horrible', 'poor-result'],
      ['opening a file takes forever', 'poor-result'],
      ['that is not ok', 'poor-result'],
      ['we said one report per day', 'process-complaint'],
    ] as const)
      assert.include(Friction.correctionThemesOf(text), theme, text)
    for (const text of ['please run the export again tomorrow', 'does the export still support csv?', 'show the totals in a table', 'is the slow query fixed?'])
      assert.deepStrictEqual(Friction.correctionThemesOf(text), [], text)
  })

  it('accepts only guidance paths in model patches and parses fenced JSON once', () => {
    assert.isTrue(Friction.patchTouchesOnlyGuidance('*** Begin Patch\n*** Add File: .agents/skills/x/SKILL.md\n+hi\n*** End Patch'))
    assert.isFalse(Friction.patchTouchesOnlyGuidance('*** Begin Patch\n*** Update File: packages/kernel/src/kernel.ts\n*** End Patch'))
    assert.isFalse(Friction.patchTouchesOnlyGuidance('*** Begin Patch\n*** Add File: docs/../src/x.ts\n*** End Patch'))
    assert.isUndefined(Friction.parseModelAnswer('no json here'))
    assert.deepStrictEqual(Friction.parseModelAnswer('```json\n{"proposals":[]}\n```'), [])
    assert.strictEqual(Friction.excerptOf('a\n\n  b'), 'a b')
  })
})
