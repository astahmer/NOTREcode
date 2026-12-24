import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { agentQueueAdd } from '@notrecode/agent-loop/queue'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { runsGet, runsList, runsPause, runsRecord, runsResume, runsRetry, runsWatch } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Duration, Effect, Fiber, Option, Ref, Schedule, Schema, Stream, type Scope } from 'effect'
import { ExternalReceipt, ExternalTurnReceipt } from '../src/external-receipt.ts'
import { ExternalTurnOutput } from '@notrecode/agent-runtime-contracts/turn'
import { vibeProtocol } from '../src/index.ts'
import { leasedAs, messagesOf, scratch, session, textOf, type Scratch, type SessionOptions } from './harness.ts'
import { RunStates } from '@notrecode/runs/contracts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The volatile half of a turn — the session the CLI opened, how many tools it called, the failure it reported — is
 * committed only if the turn journals it beside the process outcome: `activity` answers a replay from the journal and
 * never re-runs the effect, so the refs it filled the first time are empty the second. These cases stop a drive at the
 * two boundaries a lost worker leaves behind, restart the installation on the same home, and read the run back.
 *
 * Nothing here doubles the engine: the runs plugin, SQLite, the protocol and the fake Vibe CLI are the real ones. A stop
 * is a real stop of the drive (a pause at its next boundary, an interrupted fiber), never a simulated one.
 */
const timeout = 30_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/** One installation lifetime on `dirs.home`: a fresh kernel, SQLite connection and plugin generation. */
const lifetime = <A, E>(
  dirs: Scratch,
  mode: 'vibe' | 'vibe-hang' | 'vibe-finished-hang',
  plugins: NonNullable<SessionOptions['plugins']>,
  use: Effect.Effect<A, E, Kernel>,
) => session({ ...dirs, mode, plugins }, use)

const post = (threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }))

/** The run's own event feed, up to its first terminal state, then its detail: no case sleeps on a timer. */
const settled = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
      Effect.andThen(kernel.invoke(runsGet, { runId })),
    ),
  )

const detailOf = (runId: string) => Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsGet, { runId }))

/** Waits for the thread to show a line the CLI itself wrote: proof the process ran, without a sleep. */
const untilThreadShows = (threadId: string, needle: string) =>
  messagesOf(threadId).pipe(Effect.repeat({ until: messages => textOf(messages).includes(needle), schedule: Schedule.spaced('20 millis') }), Effect.map(textOf))

const outputOf = (detail: { readonly output: typeof Schema.Json.Type }) =>
  Option.getOrThrowWith(Schema.decodeUnknownOption(ExternalTurnOutput)(detail.output), () => new Error('the turn run carries no output'))

const countOf = (text: string, needle: string) => text.split(needle).length - 1

describe.concurrent('an external turn recovers a committed receipt without rerunning its CLI', () => {
  live('a stop between the CLI and its settle replays the receipt: the same session, the same tool count, one CLI', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // The stop: the first line the CLI posts pauses the run, and a pause applies at the next activity boundary — the one
      // between the committed `external` step and `settle`.
      const fired = yield* Ref.make(false)
      const pauseAtSettle = definePlugin({
        id: 'fixture-pause-at-settle',
        version: '1.0.0',
        operations: [],
        setup: Effect.succeed([
          contribute(messagesSend).finalize({
            name: 'pause-at-settle',
            map: (output, input) =>
              Effect.gen(function* () {
                const text = input.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')
                // Only the turn's own CLI lines, and only once: a second pause would outlive the run it parked.
                if (!text.startsWith('prompt:') || (yield* Ref.getAndSet(fired, true))) return output
                const kernel = yield* Kernel
                const running = yield* kernel.invoke(runsList, { states: ['running'], kind: 'agent.external.vibe' }).pipe(Effect.orElseSucceed(() => []))
                // A pause that cannot be recorded must not fail the post it rode in on: this is the fixture's lever, not
                // the operation's contract.
                yield* Effect.forEach(running, run => kernel.invoke(runsPause, { runId: run.runId }).pipe(Effect.ignore), { discard: true })

                return output
              }),
          }),
        ]),
      })
      const plugins = [pauseAtSettle]

      const parked = yield* lifetime(
        dirs,
        'vibe',
        plugins,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'receipt replay' })
          yield* post(thread.id, 'read the readme')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'vibe', wait: true })

          return { threadId: thread.id, runId: run.runId, state: run.state }
        }),
      )
      assert.strictEqual(parked.state, 'paused', 'the pause landed at the boundary after the CLI committed, not before it')

      // A second lifetime holds the same run and the same journal: the body replays every committed step.
      const replayed = yield* lifetime(
        dirs,
        'vibe',
        plugins,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const resumed = yield* Effect.timeoutOption(kernel.invoke(runsResume, { runId: parked.runId }), Duration.seconds(15))
          assert.isTrue(Option.isSome(resumed), 'runs.resume drives the parked run from its journal')
          const done = yield* settled(parked.runId)
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
          const record = yield* kernel.invoke(runsRecord, { runId: parked.runId })

          return { done, usage, record, messages: yield* messagesOf(parked.threadId) }
        }),
      )
      assert.strictEqual(replayed.done.state, 'completed', replayed.done.reason ?? '')
      // The turn's own result, read from the receipt it committed: the CLI's session, and the one tool it called.
      assert.deepInclude(outputOf(replayed.done), { sessionId: 'vibe-sess-1', toolCalls: 1, exitCode: 0 })
      const text = textOf(replayed.messages)
      assert.strictEqual(countOf(text, 'prompt:read the readme'), 1, 'the replayed turn started no second CLI')
      assert.strictEqual(countOf(text, 'done'), 1, 'the CLI answered once')
      // One usage row: the report is read by the activity that ran, never again by the one that replays it.
      assert.deepInclude(
        replayed.usage.groups.find(group => group.key === parked.threadId),
        { calls: 1, inputTokens: 100, outputTokens: 20 },
      )
      // The dispatch was journaled before the CLI started, beside the receipt it belongs to.
      assert.include(
        replayed.record.entries.map(entry => entry.name),
        'external-intent',
      )
    }),
  )

  live('a drive lost after its dispatch reports the uncertainty instead of starting a second CLI', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const runId = WallClock.randomId()

      const crashed = yield* lifetime(
        dirs,
        'vibe-hang',
        [],
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'lost dispatch' })
          yield* post(thread.id, 'read the readme')
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'vibe', wait: true, runId }))
          // The CLI printed its own line: the dispatch exists and the `external` step is in flight, uncommitted.
          yield* untilThreadShows(thread.id, 'working')
          const record = yield* kernel.invoke(runsRecord, { runId })
          yield* Fiber.interrupt(drive)

          return { threadId: thread.id, record, detail: yield* detailOf(runId) }
        }),
      )
      // The intent outlived the drive; the step it belongs to never committed.
      assert.include(
        crashed.record.entries.map(entry => entry.name),
        'external-intent',
      )
      assert.notInclude(
        crashed.detail.activities.map(activity => activity.name),
        'external',
      )

      const restarted = yield* lifetime(
        dirs,
        'vibe-hang',
        [],
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const resumed = yield* Effect.timeoutOption(kernel.invoke(runsResume, { runId }), Duration.seconds(15))
          assert.isTrue(Option.isSome(resumed), 'the run a lost drive left is resumed, not dispatched again')
          const done = yield* detailOf(runId)
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })

          return { done, usage, messages: yield* messagesOf(crashed.threadId) }
        }),
      )
      assert.strictEqual(restarted.done.state, 'failed')
      const reason = restarted.done.reason ?? ''
      // Typed uncertainty with the way out: the turn names its dispatch, says a CLI may have run, and never claims it did not.
      assert.include(reason, 'was dispatched')
      assert.include(reason, 'agent.run')
      assert.include(reason, 'freshSession')
      // A `notre ops run` that does not wait ends its process, and the turn it forked, before the CLI starts (qs-2026-12-11b A).
      assert.include(reason, '"freshSession":true,"wait":true}')
      // The failure names the dispatch the journal recorded, so a person can tie the refusal to the attempt it fences.
      const intent = Option.getOrThrowWith(
        ExternalReceipt.readIntent(crashed.record.entries.find(entry => entry.name === 'external-intent')?.data ?? null),
        () => new Error('the run record holds no dispatch intent'),
      )
      assert.include(reason, intent.nonce)
      assert.strictEqual(countOf(textOf(restarted.messages), 'working'), 1, 'the resumed turn started no second CLI')
      assert.lengthOf(restarted.usage.groups, 0, 'a killed CLI recorded no usage')
    }),
  )

  // Run 61dc5a6c, thread 64a70294 (2026-12-20): the CLI answered and wrote its report, the drive died before it committed
  // the receipt, and the thread read `delivery uncertain` although the turn was done. The report the CLI itself wrote is
  // the proof the receipt would have carried: the session, the usage, and no failure.
  live('a report the CLI wrote for a lost drive settles the turn with what it names, and starts no second CLI', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const runId = WallClock.randomId()

      const crashed = yield* lifetime(
        dirs,
        'vibe-finished-hang',
        [leasedAs('first')],
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'finished before its drive died' })
          yield* post(thread.id, 'read the readme')
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'vibe', wait: true, runId }))
          // The CLI wrote its answer and then its report: the drive is killed with the `external` step still in flight.
          yield* untilThreadShows(thread.id, 'report written')
          yield* Fiber.interrupt(drive)

          return { threadId: thread.id, record: yield* kernel.invoke(runsRecord, { runId }) }
        }),
      )
      const named = ExternalReceipt.readReportFile(crashed.record.entries.findLast(entry => entry.name === 'external-report')?.data ?? null)
      assert.isTrue(Option.isSome(named), 'the turn journals where its CLI writes the report, so a later drive can read it')

      const restarted = yield* lifetime(
        dirs,
        'vibe-finished-hang',
        // Another account is first in line by now: what the CLI spent stays with the one it ran as.
        [leasedAs('second')],
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const resumed = yield* Effect.timeoutOption(kernel.invoke(runsResume, { runId }), Duration.seconds(15))
          assert.isTrue(Option.isSome(resumed), 'the run a lost drive left is resumed, not dispatched again')
          const done = yield* detailOf(runId)
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
          const accounts = yield* kernel.invoke(usageReport, { groupBy: 'account' })

          return { done, usage, accounts, messages: yield* messagesOf(crashed.threadId) }
        }),
      )
      assert.strictEqual(restarted.done.state, 'completed', restarted.done.reason ?? '')
      // The report stands in for the receipt: the session it names, and nothing a resume could not re-read.
      assert.deepInclude(outputOf(restarted.done), { sessionId: 'vibe-sess-1', exitCode: 0, account: 'first' })
      assert.deepStrictEqual(
        restarted.accounts.groups.map(group => group.key),
        ['first'],
      )
      assert.deepInclude(
        restarted.usage.groups.find(group => group.key === crashed.threadId),
        { calls: 1, inputTokens: 100, outputTokens: 20 },
      )
      assert.strictEqual(countOf(textOf(restarted.messages), 'prompt:read the readme'), 1, 'the resumed turn started no second CLI')
      assert.strictEqual(countOf(textOf(restarted.messages), 'done'), 1, 'the answer the CLI wrote stands once')
    }),
  )
})

describe('a turn whose CLI never started', () => {
  /**
   * 2026-12-17, six times on the live server: `notre ops run agent.run` without `wait` returned, its process exited and
   * took the drive with it between the dispatch and the launch; recovery redrove the run and failed it as "dispatched …
   * but its CLI never started", leaving the person to Retry by hand.
   */
  live('a drive lost between its dispatch and its launch is redriven into a turn that runs, once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const runId = WallClock.randomId()
      const held = yield* Deferred.make<void>()
      const fired = yield* Ref.make(false)
      // The lever: the launch reads the run record back first; the first drive stops there once, intent written, no launch.
      // Both lifetimes load it, so the redrive runs on the plugins the run was pinned to.
      const holdBeforeLaunch = definePlugin({
        id: 'fixture-hold-before-launch',
        version: '1.0.0',
        operations: [],
        setup: Effect.succeed([
          contribute(runsRecord).finalize({
            name: 'hold-before-launch',
            map: output =>
              Effect.gen(function* () {
                const names = output.entries.map(entry => entry.name)
                if (!names.includes('external-intent') || names.includes('external-launch') || (yield* Ref.getAndSet(fired, true))) return output
                yield* Deferred.succeed(held, undefined)

                return yield* Effect.never
              }),
          }),
        ]),
      })

      const lost = yield* session(
        { ...dirs, mode: 'claude', keepers: true, plugins: [holdBeforeLaunch] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'lost before launch' })
          yield* post(thread.id, 'read the readme')
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true, runId }))
          yield* Deferred.await(held)
          yield* Fiber.interrupt(drive)

          return { threadId: thread.id }
        }),
      )

      const redriven = yield* session(
        { ...dirs, mode: 'claude', keepers: true, plugins: [holdBeforeLaunch] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsResume, { runId })
          const done = yield* settled(runId)

          return { done, record: yield* kernel.invoke(runsRecord, { runId }), messages: yield* messagesOf(lost.threadId) }
        }),
      )
      assert.strictEqual(redriven.done.state, 'completed', redriven.done.reason ?? '')
      const names = redriven.record.entries.map(entry => entry.name)
      assert.include(names, 'external-launch', 'the redrive launched the CLI')
      assert.strictEqual(countOf(textOf(redriven.messages), 'prompt:read the readme'), 1, 'the CLI answered the pending message once')
    }),
  )

  live('Retry starts it again as a new run on the same thread, instead of refusing on its own dispatch', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // A keeper that cannot listen within 1 ms: the server gives up on it (as on a host at load 27) and nothing ran.
      const failed = yield* session(
        { ...dirs, mode: 'claude', keepers: true, runtimeOptions: { keeperAttachTimeoutMs: 1 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'never launched' })
          yield* post(thread.id, 'read the readme')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })

          return { threadId: thread.id, runId: run.runId, detail: yield* detailOf(run.runId), record: yield* kernel.invoke(runsRecord, { runId: run.runId }) }
        }),
      )
      assert.strictEqual(failed.detail.state, 'failed')
      assert.include(failed.detail.reason ?? '', 'did not start listening')
      const names = failed.record.entries.map(entry => entry.name)
      assert.include(names, 'external-intent')
      assert.notInclude(names, 'external-launch', 'no launch was committed: the CLI never started')

      const retried = yield* session(
        { ...dirs, mode: 'claude', keepers: true },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const summary = yield* kernel.invoke(runsRetry, { runId: failed.runId })
          const done = yield* settled(summary.runId)

          return { summary, done, record: yield* kernel.invoke(runsRecord, { runId: summary.runId }), messages: yield* messagesOf(failed.threadId) }
        }),
      )
      assert.notStrictEqual(retried.summary.runId, failed.runId, 'a new run, not a re-drive of the failed one')
      assert.strictEqual(retried.done.state, 'completed', retried.done.reason ?? '')
      assert.include(
        retried.record.entries.map(entry => entry.name),
        'external-launch',
      )
      assert.strictEqual(countOf(textOf(retried.messages), 'prompt:read the readme'), 1, 'the CLI answered the pending message once')
    }),
  )

  /**
   * qs-2026-12-11b row A: the fresh turn a failure hint prints re-sends a message an earlier turn already answered, so a
   * retry that dropped `freshSession` found nothing pending and printed "starting it again as a new run failed:" with an
   * empty reason.
   */
  live('Retry of a fresh-session turn that never started sends the last message again in a new session', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const failed = yield* session(
        { ...dirs, mode: 'claude', keepers: true, runtimeOptions: { keeperAttachTimeoutMs: 1 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'fresh never launched' })
          yield* post(thread.id, 'read the readme')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', freshSession: true, wait: true })

          return { threadId: thread.id, runId: run.runId, detail: yield* detailOf(run.runId) }
        }),
      )
      assert.strictEqual(failed.detail.state, 'failed')
      const answered = yield* session(
        { ...dirs, mode: 'claude' },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // Another turn answers the message: nothing is pending any more, as after the keeper death the QA hit.
          return yield* kernel.invoke(agentRun, { threadId: failed.threadId, agent: 'claude-code', wait: true })
        }),
      )
      assert.strictEqual(answered.state, 'completed')
      const failedAgain = yield* session(
        { ...dirs, mode: 'claude', keepers: true, runtimeOptions: { keeperAttachTimeoutMs: 1 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(agentRun, { threadId: failed.threadId, agent: 'claude-code', freshSession: true, wait: true })
          return yield* detailOf(run.runId)
        }),
      )
      assert.strictEqual(failedAgain.state, 'failed')

      const retried = yield* session(
        { ...dirs, mode: 'claude', keepers: true },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const summary = yield* kernel.invoke(runsRetry, { runId: failedAgain.runId })

          return { done: yield* settled(summary.runId), messages: yield* messagesOf(failed.threadId) }
        }),
      )
      assert.strictEqual(retried.done.state, 'completed', retried.done.reason ?? '')
      assert.strictEqual(countOf(textOf(retried.messages), 'prompt:read the readme resume:none'), 2, 'the retry sent the last message again without --resume')
    }),
  )
})

/** A drive interrupted while its keeperless CLI runs (a serve drain past its cap), then redriven into `delivery uncertain`. */
const interruptedTurn = (dirs: Scratch) =>
  Effect.gen(function* () {
    const runId = WallClock.randomId()
    const threadId = yield* lifetime(
      dirs,
      'vibe-hang',
      [],
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'uncertain then retried' })
        yield* post(thread.id, 'read the readme')
        const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'vibe', wait: true, runId }))
        yield* untilThreadShows(thread.id, 'working')
        yield* Fiber.interrupt(drive)

        return thread.id
      }),
    )

    return { runId, threadId }
  })

/** The lost CLI printed no prompt (it hung first), so the one prompt on the thread is the new turn's, carrying the last message. */
const assertSentOnce = (text: string) => {
  assert.strictEqual(countOf(text, 'prompt:'), 1, `one CLI got a prompt: ${text}`)
  assert.include(text.slice(text.indexOf('prompt:')), 'read the readme', 'it carried the last message')
}

const uncertainTurn = (dirs: Scratch) =>
  Effect.gen(function* () {
    const { runId, threadId } = yield* interruptedTurn(dirs)
    const failed = yield* lifetime(
      dirs,
      'vibe',
      [],
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* kernel.invoke(runsResume, { runId })
        return yield* detailOf(runId)
      }),
    )
    assert.strictEqual(failed.state, 'failed')
    assert.include(failed.reason ?? '', 'delivery uncertain')

    return { runId, threadId }
  })

describe('Retry of a turn whose delivery is uncertain', () => {
  /**
   * 2026-12-21, serve handover: a re-drive of such a run reads the same dispatch intent and refuses again, so Retry left
   * it failed forever and only the hint's hand-typed `agent.run` got the thread moving.
   */
  live('starts a new turn on the same thread that answers the last message, instead of refusing on its own dispatch', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const lost = yield* uncertainTurn(dirs)

      const retried = yield* lifetime(
        dirs,
        'vibe',
        [],
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const summary = yield* kernel.invoke(runsRetry, { runId: lost.runId })

          return { summary, done: yield* settled(summary.runId), messages: yield* messagesOf(lost.threadId) }
        }),
      )
      assert.notStrictEqual(retried.summary.runId, lost.runId, 'a new run, not a re-drive that refuses on the same intent')
      assert.strictEqual(retried.done.state, 'completed', retried.done.reason ?? '')
      assertSentOnce(textOf(retried.messages))
    }),
  )

  live('refuses once a later turn ran on the thread, so the message that turn answered is not sent twice', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const lost = yield* uncertainTurn(dirs)

      const refused = yield* lifetime(
        dirs,
        'vibe',
        [],
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* post(lost.threadId, 'and the license')
          const later = yield* kernel.invoke(agentRun, { threadId: lost.threadId, agent: 'vibe', wait: true })
          assert.strictEqual(later.state, 'completed')

          return yield* kernel.invoke(runsRetry, { runId: lost.runId }).pipe(Effect.flip)
        }),
      )
      assert.strictEqual(refused._tag, 'RunStateConflict')
      assert.include(refused.message, 'a later turn')
    }),
  )

  live('with handoverRetry auto, the lost turn resumes once on its own and answers the last message', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const lost = yield* interruptedTurn(dirs)

      const resumed = yield* session(
        { ...dirs, mode: 'vibe', runtimeOptions: { handoverRetry: 'auto' } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsResume, { runId: lost.runId })
          const failed = yield* detailOf(lost.runId)
          const resumeId = `handover-resume-${lost.runId}`
          // The resume starts once the lost run settled: wait for its row, then for its end.
          yield* detailOf(resumeId).pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 400 }))

          return { failed, done: yield* settled(resumeId), messages: yield* messagesOf(lost.threadId) }
        }),
      )
      assert.include(resumed.failed.reason ?? '', 'delivery uncertain', 'the lost run itself stays failed with its reason')
      assert.strictEqual(resumed.done.state, 'completed', resumed.done.reason ?? '')
      assertSentOnce(textOf(resumed.messages))
    }),
  )

  live('with handoverRetry auto, a mail queued behind the lost turn goes after its resume, not before', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const lost = yield* interruptedTurn(dirs)

      const text = yield* session(
        { ...dirs, mode: 'vibe', runtimeOptions: { handoverRetry: 'auto' } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel
            .invoke(agentQueueAdd, { threadId: lost.threadId, text: 'and the license' })
            .pipe(withInvocation({ participant: { id: 'agent-a', kind: 'agent' }, scope: {}, correlationId: 'mail-behind-lost' }))
          yield* kernel.invoke(runsResume, { runId: lost.runId })

          return yield* messagesOf(lost.threadId).pipe(
            Effect.map(textOf),
            Effect.repeat({ until: shown => countOf(shown, 'prompt:') === 2, schedule: Schedule.spaced('50 millis') }),
            Effect.timeout('20 seconds'),
          )
        }),
      )
      const [resumed, mailed] = [text.indexOf('prompt:'), text.indexOf('and the license')]
      assert.isTrue(resumed !== -1 && resumed < mailed, `the resume answered first: ${text}`)
    }),
  )
})

/**
 * The report shape a Mistral gateway failure reaches Vibe as (`{"error":{"raw_status_code":502,…}}`), synthetic here:
 * quota-wait.system.test.ts proves the runtime reads a real one, and this describe proves what a receipt keeps of it.
 */
const gatewayReport = (status: number) =>
  JSON.stringify({
    schema_version: 1,
    vibe_version: '3.1.5',
    exit_code: 1,
    outcome: 'infrastructure_failure',
    session_id: 'vibe-sess-gateway',
    usage: { input_tokens: 120, output_tokens: 8, cached_input_tokens: 0 },
    cost_usd: 0.0004,
    error: {
      message: `API error occurred: Status ${status}. Body: ${JSON.stringify({ error: { object: 'error', message: 'Internal server error', type: 'unreachable_backend', param: null, code: '1100', raw_status_code: status } })}`,
    },
  })

const gatewayPage = `<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head><body><p>token: sk-gateway-FAKE-0123456789</p></body></html>`

const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** One receipt through the journal's own JSON codec, exactly as `activity` stores and reads it back. */
const throughJournal = (receipt: ExternalTurnReceipt) => Schema.decodeUnknownSync(ExternalTurnReceipt)(Schema.encodeSync(ExternalTurnReceipt)(receipt))

describe('the receipt keeps what a replay could not re-read', () => {
  // The CLI's own stderr is the page itself in this failure (bounded by the runtime, and never part of the diagnostic);
  // the receipt's `failure` is what the turn reports, so that is what has to stay bounded and clean.
  const process = { exitCode: 1, signal: null, unhandledLines: 0, events: 3, stderr: '' }

  it('a normalized Vibe gateway failure survives the journal with its session, its usage and its retry hint', () => {
    const report = Option.getOrThrowWith(decodeReport(gatewayReport(502)), () => new Error('the fixture report is not JSON'))
    const events = vibeProtocol.report?.read(report) ?? []
    const failure = events.flatMap(event => (event._tag === 'Failure' ? [event.message] : [])).join('|')
    assert.include(failure, 'Vibe provider temporarily unavailable (HTTP 502)')

    const receipt = throughJournal(
      ExternalReceipt.of({
        intent: ExternalReceipt.dispatch({ agent: 'vibe', threadId: 'thread-1', fenced: false }),
        result: process,
        sessionId: 'vibe-sess-gateway',
        toolCalls: 2,
        failure,
      }),
    )
    const read = Option.getOrThrowWith(ExternalReceipt.read(receipt), () => new Error('the receipt the turn committed is not readable'))
    // The turn's own interpretation, from the receipt alone: the same diagnostic, the same session, the same tally.
    assert.strictEqual(read.failure, failure)
    assert.strictEqual(read.sessionId, 'vibe-sess-gateway')
    assert.strictEqual(read.toolCalls, 2)
    // Neither the page nor the credential a proxy would echo reaches the diagnostic: the report replaced them already.
    assert.notInclude(failure ?? '', 'DOCTYPE')
    assert.notInclude(failure ?? '', 'sk-gateway-FAKE')
    // A CLI whose stderr is the page still settles on the receipt's own diagnostic, not on that page.
    const withPage = throughJournal(
      ExternalReceipt.of({
        intent: ExternalReceipt.dispatch({ agent: 'vibe', threadId: 'thread-1', fenced: false }),
        result: { ...process, stderr: gatewayPage },
        sessionId: 'vibe-sess-gateway',
        toolCalls: 2,
        failure,
      }),
    )
    assert.strictEqual(Option.getOrThrow(ExternalReceipt.read(withPage)).failure, failure)
  })

  it('a receipt is bounded, and one over its bound is refused instead of half-trusted', () => {
    const intent = ExternalReceipt.dispatch({ agent: 'vibe', threadId: 'thread-1', fenced: false })
    const long = ExternalReceipt.of({
      intent,
      result: { ...process, exitCode: 0, stderr: '' },
      sessionId: 'x'.repeat(4_000),
      toolCalls: -3,
      failure: 'y'.repeat(4_000),
    })
    assert.strictEqual(long.failure?.length, ExternalReceipt.textLimit)
    assert.strictEqual(long.toolCalls, 0, 'a negative tally is a broken row, never a turn that un-called a tool')
    assert.isTrue(Option.isSome(ExternalReceipt.read(long)))
    // A row this runtime did not write is not settled from: the turn refuses rather than read half of it.
    assert.isTrue(Option.isNone(ExternalReceipt.read({ ...long, failure: 'y'.repeat(ExternalReceipt.textLimit + 1) })))
    assert.isTrue(Option.isNone(ExternalReceipt.read({ ...long, toolCalls: -1 })))
  })

  it('an intent is identities and a nonce: no profile, no environment, no credential', () => {
    const intent = ExternalReceipt.dispatch({ agent: 'vibe', threadId: 'thread-1', fenced: false })
    assert.deepStrictEqual(Object.keys(intent).toSorted(), ['agent', 'fenced', 'nonce', 'threadId'])
    assert.notStrictEqual(ExternalReceipt.dispatch({ agent: 'vibe', threadId: 'thread-1', fenced: false }).nonce, intent.nonce, 'two drives are two dispatches')
    assert.deepStrictEqual(ExternalReceipt.readIntent(intent).pipe(Option.getOrThrow), intent)
    // A record entry that is not an intent, or one with no nonce, is not a dispatch.
    assert.isTrue(Option.isNone(ExternalReceipt.readIntent({ nonce: '', agent: 'vibe', threadId: 'thread-1' })))
    assert.isTrue(Option.isNone(ExternalReceipt.readIntent('not an intent')))
  })
})
