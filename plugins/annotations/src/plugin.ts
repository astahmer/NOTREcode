import { agentQueueAdd, agentQueueRemove, QueueFailure } from '@notrecode/agent-loop/queue'
import { AgentLoopFailure, agentSteer } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { MessageAttachmentFailed, messagesSend, Quotes } from '@notrecode/threads/contracts'
import { EventBus } from '@notrecode/events-bus'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  annotationsAdd,
  annotationsDiscuss,
  annotationsList,
  annotationsRemove,
  annotationsReveal,
  annotationsSend,
  annotationsUpdate,
  annotationsWatch,
  operations,
} from './contracts.ts'
import { makeDrafts } from './drafts.ts'
import { exposures } from './exposures.ts'
import { makeStore, migrations } from './store.ts'
import { annotationsCard, annotationsPanel, composerChip, pageCommands, selectionLayer } from './ui-metadata.ts'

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

      return [
        contribute(annotationsList).impl({ name: 'sqlite', strength: 'default', run: drafts.list }),
        contribute(annotationsAdd).impl({ name: 'sqlite', strength: 'default', run: drafts.add }),
        contribute(annotationsUpdate).impl({ name: 'sqlite', strength: 'default', run: drafts.update }),
        contribute(annotationsRemove).impl({ name: 'sqlite', strength: 'default', run: drafts.remove }),
        contribute(annotationsReveal).impl({ name: 'sqlite', strength: 'default', run: drafts.reveal }),
        contribute(annotationsSend).impl({ name: 'sqlite', strength: 'default', run: drafts.send }),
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
                : drafts.restore(output.removed.threadId, Quotes.of(output.removed.attachments)).pipe(
                    Effect.catchCause(cause => Effect.logWarning('the annotations of a removed queued message were not given back', cause)),
                    Effect.as(output),
                  ),
          }),
        ),
        exposures,
        contributeUi({ plugin: 'annotations', entries: [selectionLayer, composerChip, annotationsPanel, annotationsCard, ...pageCommands] }),
      ]
    }),
  })
