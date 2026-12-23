import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { NotificationAudienceUnsupported, notificationsAudience } from '@notrecode/runtime-contracts/notifications'
import { threadsPlugin } from '@notrecode/threads'
import { type MessagePart, messagesSend, threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { Effect, Queue, Stream } from 'effect'
import { type MembersPluginOptions, makeMembersPlugin } from '../src/plugin.ts'

/** A fresh SQLite file per test. */
export const database = temporaryDatabase('members.db')

/** A person with that id. */
const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** `root` owns the installation (the configured local participant); the others reach it with server tokens. */
export const root = as('root')
export const alice = as('alice')
export const bob = as('bob')
export const carol = as('carol')
export const dave = as('dave')

export const text = (value: string): MessagePart => ({ _tag: 'Text', text: value })

/** The runtime's part of `notifications.audience` (its core plugin): an audience no roster plugin decides is refused. */
const undecidedAudience = definePlugin({
  id: 'notifications-audience-base',
  version: '0.0.0',
  operations: [notificationsAudience],
  setup: Effect.succeed([
    contribute(notificationsAudience).impl({
      name: 'undecided',
      run: request =>
        Effect.fail(
          new NotificationAudienceUnsupported({
            audience: request.audience._tag,
            message: `no loaded plugin decides the ${request.audience._tag} audience`,
            hint: 'Turn on the plugin that decides it.',
          }),
        ),
    }),
  ]),
})

export const membersKernel = (options: MembersPluginOptions = {}) =>
  makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'], ...options }), undecidedAudience])

export const createThread = (kernel: KernelShape, who: Invocation, title = 'Fix login') => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(who))

export const send = (kernel: KernelShape, thread: string, who: Invocation, value = 'hello') =>
  kernel.invoke(messagesSend, { thread, parts: [text(value)] }).pipe(withInvocation(who))

/** More people than the members plugin remembers the sent threads of (128), each reading the thread list once. */
export const crowdLists = (kernel: KernelShape) =>
  Effect.forEach(
    Array.from({ length: 130 }, (_, index) => as(`visitor-${index}`)),
    who => kernel.invoke(threadsList, {}).pipe(withInvocation(who)),
    { discard: true },
  )

/** Opens a subscription that lives until the test scope closes; a stream failure fails the next `take`. */
export const open = <A, E>(stream: Stream.Stream<A, E>, who: Invocation) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<A, E>()
    yield* stream.pipe(
      Stream.provideService(CurrentInvocation, who),
      Stream.runForEach(event => Queue.offer(events, event)),
      Effect.catch(error => Queue.fail(events, error)),
      Effect.forkScoped,
    )

    return { take: Queue.take(events) }
  })
