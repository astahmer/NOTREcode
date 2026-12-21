import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { awaitApproval, runKind, runsApprove, runsStart } from '@notrecode/runs'
import { type MessagePart, messagesSend, type MessagesEvent, messagesWatch, type ParticipantRef, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Queue, Schema, Stream } from 'effect'
import { type AttentionKind, type InboxEvent, inboxCounts, inboxList, inboxWatch, notificationsSend } from '../src/contracts.ts'

/** A fresh SQLite file per test. */
export const database = temporaryDatabase('inbox.db')

export const alice = human('alice')
export const bob = human('bob')
export const claude = agent('claude')

export const aliceRef: ParticipantRef = { id: 'alice', kind: 'human', installation: null }
export const bobRef: ParticipantRef = { id: 'bob', kind: 'human', installation: null }

const text = (value: string): MessagePart => ({ _tag: 'Text', text: value })

export const createThread = (kernel: KernelShape, input: { readonly title: string; readonly project?: string } = { title: 'Fix login' }) =>
  kernel.invoke(threadsCreate, input).pipe(withInvocation(alice))

export const send = (kernel: KernelShape, thread: string, value: string, as: Invocation = alice) =>
  kernel.invoke(messagesSend, { thread, parts: [text(value)] }).pipe(withInvocation(as))

export const startRun = (kernel: KernelShape, input: typeof runsStart.input.Type, as: Invocation = alice) =>
  kernel.invoke(runsStart, input).pipe(withInvocation(as))

export const approve = (kernel: KernelShape, runId: string, as: Invocation = alice) => kernel.invoke(runsApprove, { runId }).pipe(withInvocation(as))

export const listInbox = (kernel: KernelShape, input: typeof inboxList.input.Type = {}, as: Invocation = alice) =>
  kernel.invoke(inboxList, input).pipe(withInvocation(as))

export const countsInbox = (kernel: KernelShape, as: Invocation = alice) => kernel.invoke(inboxCounts, {}).pipe(withInvocation(as))

export const notify = (
  kernel: KernelShape,
  input: { readonly participant: ParticipantRef; readonly title: string; readonly body: string; readonly url?: string; readonly thread?: string },
  as: Invocation = alice,
) => kernel.invoke(notificationsSend, input).pipe(withInvocation(as))

/** Opens a subscription that lives until the test scope closes; returns its first event and a way to take the next ones. */
const open = <A>(stream: Stream.Stream<A, unknown>, as: Invocation) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<A, unknown>()
    yield* stream.pipe(
      Stream.provideService(CurrentInvocation, as),
      Stream.runForEach(event => Queue.offer(events, event)),
      // A stream failure must reach the queue, or a test would hang instead of reporting the error.
      Effect.catch(error => Queue.fail(events, error)),
      Effect.forkScoped,
    )

    return { first: yield* Queue.take(events), next: Queue.take(events) }
  })

export const watchInbox = (kernel: KernelShape, input: typeof inboxWatch.input.Type = {}, as: Invocation = alice) =>
  open<InboxEvent>(kernel.stream(inboxWatch, input), as)

export const watchMessages = (kernel: KernelShape, thread: string, as: Invocation = alice) => open<MessagesEvent>(kernel.stream(messagesWatch, { thread }), as)

/** Takes events until one matches; a missing event fails the test by timing out on the test's own clock. */
export const takeUntil = <A, E>(take: Effect.Effect<A, E>, predicate: (value: A) => boolean): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    while (true) {
      const value = yield* take
      if (predicate(value)) return value
    }
  })

export const upsertedByKind = (kind: AttentionKind) => (event: InboxEvent) => event._tag === 'Upserted' && event.item.kind === kind

/**
 * Run kinds the tests drive. `fixture.approval` parks on an approval, `fixture.finish` completes at once and
 * `fixture.fail` fails at once: one of each outcome an attention row is derived from.
 */
export const fixtureKinds = () =>
  definePlugin({
    id: 'fixture-kinds',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: 'fixture.approval',
        description: 'Waits for a human approval, then completes.',
        input: Schema.Struct({ label: Schema.String }),
        output: Schema.Struct({ label: Schema.String }),
        run: input =>
          Effect.gen(function* () {
            yield* awaitApproval(`approve ${input.label}`)

            return input
          }),
      }),
      ...runKind({
        kind: 'fixture.finish',
        description: 'Completes without waiting.',
        input: Schema.Struct({ label: Schema.String }),
        output: Schema.Struct({ label: Schema.String }),
        run: input => Effect.succeed(input),
      }),
      ...runKind({
        kind: 'fixture.fail',
        description: 'Fails at once.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        run: () => Effect.fail(new Error('the build broke')),
      }),
    ]),
  })
