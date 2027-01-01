import { agentQueueAdd, agentQueueRemove, QueueFailure } from '@notrecode/agent-loop/queue'
import { AgentLoopFailure, agentSteer } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { type Message, MessageAttachmentFailed, messagesList, messagesSend, Quotes } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { EventBus } from '@notrecode/events-bus'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  annotationsAdd,
  annotationsDiscuss,
  annotationsList,
  annotationsRemove,
  annotationsReveal,
  annotationsSend,
  annotationsSent,
  annotationsUpdate,
  annotationsWatch,
  AnnotationStorageFailure,
  AnnotationThreadUnknown,
  operations,
} from './contracts.ts'
import { makeDrafts } from './drafts.ts'
import { exposures } from './exposures.ts'
import { makeStore, migrations } from './store.ts'
import { annotationsCard, annotationsPanel, composerChip, pageCommands, replyMenuItem, selectionLayer } from './ui-metadata.ts'

/** The step stamp an agent message carries: the prompt it answered read the thread through `promptThrough`. */
const StepStamp = Schema.Struct({ promptThrough: Schema.Number })
const decodeStepStamp = Schema.decodeUnknownOption(StepStamp)

/** The text a person reads in `message`, whitespace collapsed, cut at 160 characters. */
const excerptOf = (message: Message) =>
  message.parts
    .flatMap(part => (part._tag === 'Text' && part.audience !== 'agent' ? [part.text] : []))
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 160)

/**
 * Whether `message` can have read the message at `seq`: an agent step says the prompt it answered read that far, and a
 * message without a stamp cannot be ruled out (a hand-written or older agent message).
 */
const readThrough = (message: Message, seq: number) => {
  const stamps = message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === 'agent.step' ? Option.toArray(decodeStepStamp(part.data)) : []))
  return stamps.length === 0 || stamps.some(stamp => stamp.promptThrough >= seq)
}

/** For the person who pressed Send: the database's own words go to the log. */
const attachHint = 'try again in a moment; the annotations are still in the composer'

/**
 * Annotations, ported from DSH's chat annotations (`@dshfiles/chat`, MIT): draft quotes with comments on a thread, in
 * this plugin's SQLite table, that ride with the person's next message as quote parts. The send path is a contribution
 * to `messages.send`: `prepare` adds the caller's drafts the message lists (`annotations`) to it, `finalize` settles them once it is written, so a
 * send that fails keeps them. The timeline layer, the composer chip and the list are its islands (`./ui/*`).
 */
export const annotationsPlugin = () =>
  definePlugin({
    id: 'annotations',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'annotations', migrations })
      const drafts = makeDrafts({ store: makeStore(sql), bus: yield* EventBus })

      /**
       * The annotations the caller already sent, derived from the thread's messages through `messages.list` as the
       * caller, so the thread's own access rules decide it. A reply is the first later agent message with words whose step had
       * read this message (a turn already running when it was queued had not), and is left null whenever another person came
       * between: a wrong link is worse than none.
       */
      const sent = Effect.fn('annotations sent')(function* (request: typeof annotationsSent.input.Type) {
        const invocation = yield* CurrentInvocation
        const caller = invocation.participant.id
        const kernel = yield* Kernel
        const readPage = (input: typeof messagesList.input.Type) =>
          kernel.invoke(messagesList, input).pipe(
            Effect.catchTag('ThreadNotFound', () =>
              Effect.fail(
                new AnnotationThreadUnknown({
                  message: `no thread ${input.thread} to read sent annotations from`,
                  hint: 'Check the id: `notre threads list` prints the threads this installation holds.',
                }),
              ),
            ),
            Effect.catchTag('ThreadsStorageFailure', error =>
              Effect.fail(
                new AnnotationStorageFailure({
                  message: `the sent annotations could not be read: ${error.message}`,
                  hint: error.hint === '' ? 'Try again in a moment; if it keeps failing, check the thread with `notre threads list`.' : error.hint,
                }),
              ),
            ),
          )
        const limit = request.limit ?? 100
        const { messages } = yield* MessagePages.upTo(readPage, {
          query: {
            thread: request.threadId,
            extension: 'quote',
            order: 'desc',
            limit: Math.min(limit, 500),
          },
          atMost: Math.min(10_000, Math.max(500, limit * 10)),
          enough: found => found.filter(message => message.author.id === caller).length >= limit,
        })
        const mine = messages
          .filter(message => message.author.id === caller)
          .slice(0, limit)
          .reverse()
        const items = yield* Effect.forEach(
          mine,
          message =>
            Effect.gen(function* () {
              const quotes = Quotes.of(message.parts)
              if (quotes.length === 0) return undefined
              const found = yield* MessagePages.upTo(readPage, {
                query: { thread: request.threadId, order: 'asc', limit: 8 },
                after: message.seq,
                atMost: 800,
                until: later => (later.author.kind === 'agent' ? excerptOf(later) !== '' && readThrough(later, message.seq) : later.author.id !== caller),
              })
              const answer = Option.getOrUndefined(found.found)
              const reply = answer === undefined || answer.author.kind !== 'agent' ? null : { messageId: answer.id, excerpt: excerptOf(answer) }

              return {
                messageId: message.id,
                seq: message.seq,
                at: message.at,
                quotes,
                reply,
              }
            }),
          { concurrency: 4 },
        )

        return { items: items.filter(item => item !== undefined) }
      })

      return [
        contribute(annotationsList).impl({ name: 'sqlite', strength: 'default', run: drafts.list }),
        contribute(annotationsAdd).impl({ name: 'sqlite', strength: 'default', run: drafts.add }),
        contribute(annotationsUpdate).impl({ name: 'sqlite', strength: 'default', run: drafts.update }),
        contribute(annotationsRemove).impl({ name: 'sqlite', strength: 'default', run: drafts.remove }),
        contribute(annotationsReveal).impl({ name: 'sqlite', strength: 'default', run: drafts.reveal }),
        contribute(annotationsSend).impl({ name: 'sqlite', strength: 'default', run: drafts.send }),
        contribute(annotationsSent).impl({ name: 'messages', strength: 'default', run: sent }),
        contribute(annotationsDiscuss).impl({ name: 'comments', strength: 'default', run: drafts.discuss }),
        contribute(annotationsWatch).impl({ name: 'events-bus', strength: 'default', run: drafts.watch }),
        whenLoaded(
          contribute(messagesSend).prepare({
            name: 'annotations-attach',
            map: input =>
              drafts.quotesFor(input.thread, input.annotations ?? [], Quotes.of(input.parts)).pipe(
                Effect.map(quotes => (quotes.length === 0 ? input : { ...input, parts: [...input.parts, ...quotes] })),
                // Never a send that silently drops the person's annotations: it fails, and the drafts wait for a retry.
                Effect.tapError(error => Effect.logWarning('the annotations could not be read', error)),
                Effect.mapError(() => new MessageAttachmentFailed({ message: 'the annotations could not be attached', hint: attachHint })),
              ),
          }),
        ),
        whenLoaded(
          contribute(messagesSend).finalize({
            name: 'annotations-sent',
            // The message is written: a draft that could not be settled stays in the list, where its × removes it.
            map: output =>
              drafts.sent(output.thread, Quotes.of(output.parts)).pipe(
                Effect.catchCause(cause => Effect.logWarning('the sent annotations stayed in the drafts', cause)),
                Effect.as(output),
              ),
          }),
        ),
        // A message queued while a turn runs takes the drafts with it, so the queue row is what carries them and the
        // composer's chip empties when the queue answers (owner 2026-12-11: the row showed the words, the chip kept the 4
        // annotations). Taken out of the queue, it gives them back.
        whenLoaded(
          contribute(agentQueueAdd).prepare({
            name: 'annotations-queue',
            map: input =>
              drafts.quotesFor(input.threadId, input.annotations ?? [], Quotes.of(input.attachments ?? [])).pipe(
                Effect.map(quotes => (quotes.length === 0 ? input : { ...input, attachments: [...(input.attachments ?? []), ...quotes] })),
                Effect.tapError(error => Effect.logWarning('the annotations could not be read', error)),
                Effect.mapError(() => new QueueFailure({ message: 'the annotations could not be queued', hint: attachHint })),
              ),
          }),
        ),
        whenLoaded(
          contribute(agentQueueAdd).finalize({
            name: 'annotations-queued',
            map: output =>
              drafts.sent(output.queued.threadId, Quotes.of(output.queued.attachments)).pipe(
                Effect.catchCause(cause => Effect.logWarning('the queued annotations stayed in the drafts', cause)),
                Effect.as(output),
              ),
          }),
        ),
        // A message sent into the running turn takes its drafts the same way (owner 2026-12-24: it left without them, and
        // they stayed in the composer).
        whenLoaded(
          contribute(agentSteer).prepare({
            name: 'annotations-steer',
            map: input =>
              drafts.quotesOf(input.annotations ?? [], Quotes.of(input.attachments ?? [])).pipe(
                Effect.map(quotes => (quotes.length === 0 ? input : { ...input, attachments: [...(input.attachments ?? []), ...quotes] })),
                Effect.tapError(error => Effect.logWarning('the annotations could not be read', error)),
                Effect.mapError(() => new AgentLoopFailure({ message: 'the annotations could not be sent', hint: attachHint })),
              ),
          }),
        ),
        whenLoaded(
          contribute(agentSteer).finalize({
            name: 'annotations-steered',
            // By id, not by the answer's quotes: a steer another server took answers no message to read them from.
            map: (output, input) =>
              drafts.delivered(input.annotations ?? []).pipe(
                Effect.catchCause(cause => Effect.logWarning('the steered annotations stayed in the drafts', cause)),
                Effect.as(output),
              ),
          }),
        ),
        whenLoaded(
          contribute(agentQueueRemove).finalize({
            name: 'annotations-unqueued',
            map: output =>
              output.removed === null
                ? Effect.succeed(output)
                : drafts.restore(output.removed.threadId, output.removed.attachments).pipe(Effect.map(restoredQuotes => ({ ...output, restoredQuotes }))),
          }),
        ),
        exposures,
        contributeUi({ plugin: 'annotations', entries: [selectionLayer, composerChip, annotationsPanel, annotationsCard, ...pageCommands, replyMenuItem] }),
      ]
    }),
  })
