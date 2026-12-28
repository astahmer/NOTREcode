import { pageCode } from '@notrecode/web-plugin/page-part'
import { accountsList } from '@notrecode/ai-accounts/contracts'
import {
  agentBackgroundCommands,
  agentEvents,
  agentInterrupt,
  agentRun,
  agentSteer,
  agentSteerDeliver,
  agentsList,
  agentsOfThread,
} from '@notrecode/agent-loop/contracts'
import { agentPrompt, PromptParts } from '@notrecode/agent-loop/prompt'
import type { MessagePart } from '@notrecode/threads/follow-contracts'
import { agentReading, type AgentReads, type QueuedAttachment, type QueuedRow } from '@notrecode/web-plugin/agent-reads'
import { Effect, Schema, Stream } from 'effect'

/**
 * The page half of `@notrecode/web-plugin/agent-reads`: the agent-loop and ai-accounts contracts the thread panel calls,
 * handed to the panel as the page's narrowed views. The panel moves into `plugins/threads`, and `agent-loop → threads` is
 * a workspace edge, so the panel may not name these modules itself; the page is an app and may, and it is where a
 * contract this module narrowed has to keep compiling.
 *
 * Every call goes through the plugin's own operation, so the transport's contract-drift check still compares the real
 * contract. The queue's contracts load with the first queued message, as they did in the panel (its own chunk).
 */

const queueContracts = () => pageCode(() => import('@notrecode/agent-loop/queue'))

/** One queued part as the page's view has it, narrowed back to the plugin's own message part. */
const messageParts = Schema.decodeUnknownEffect(PromptParts)

const attachmentsOf = (parts: ReadonlyArray<MessagePart>): ReadonlyArray<QueuedAttachment> =>
  parts.flatMap(part =>
    part._tag === 'AttachmentRef'
      ? [{ _tag: 'AttachmentRef', uri: part.uri, mediaType: part.mediaType, size: part.size, name: part.name, imageRef: part.imageRef }]
      : [],
  )

const queued = (row: { readonly id: string; readonly state: string; readonly text: string; readonly attachments: ReadonlyArray<MessagePart> }): QueuedRow => ({
  id: row.id,
  state: row.state,
  text: row.text,
  attachments: attachmentsOf(row.attachments),
})

const turnOf = (input: Parameters<AgentReads['run']>[1]) => ({
  threadId: input.threadId,
  ...(input.agent === undefined ? {} : { agent: input.agent }),
  ...(input.model === undefined ? {} : { model: input.model }),
  ...(input.route === undefined || input.route === null ? {} : { route: input.route }),
  ...(input.modelPicked === undefined ? {} : { modelPicked: input.modelPicked }),
  ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
  ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
})

const views: AgentReads = {
  run: (client, input, options) => client.invoke(agentRun, turnOf(input), options),
  prompt: (client, input, options) =>
    messageParts(input.parts).pipe(
      Effect.flatMap(parts =>
        client.invoke(agentPrompt, { ...turnOf(input), parts, ...(input.annotations === undefined ? {} : { annotations: input.annotations }) }, options),
      ),
      Effect.catchTag('TurnNotStarted', error => Effect.succeed({ refused: error.cause })),
    ),
  steer: (client, input, options) =>
    Effect.flatMap(input.attachments === undefined ? Effect.succeed([]) : messageParts(input.attachments), attachments =>
      client.invoke(
        agentSteer,
        {
          runId: input.runId,
          text: input.text,
          ...(input.mode === undefined ? {} : { mode: input.mode }),
          ...(attachments.length === 0 ? {} : { attachments }),
          ...(input.annotations === undefined ? {} : { annotations: input.annotations }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        options,
      ),
    ),
  interrupt: (client, input) => client.invoke(agentInterrupt, input),
  backgroundCommands: (client, input) => client.invoke(agentBackgroundCommands, input),
  deliver: (client, input) => client.invoke(agentSteerDeliver, input),
  // The offset is where this reader begins, not another read: the thread's other readers share its request, and a reader
  // without one wants what happens from now on, which the request in flight brings.
  events: (client, { after, ...input }, options) =>
    client.stream(agentEvents, input, { ...options, follow: after === undefined ? { late: true } : { after: String(after) } }).pipe(
      Stream.map(agentReading),
      Stream.filter(reading => reading !== undefined),
    ),
  agents: (client, input) => client.invoke(agentsList, input),
  ofThread: (client, input) => client.invoke(agentsOfThread, input),
  accounts: client => client.invoke(accountsList, {}),
  queue: {
    list: (client, input) =>
      Effect.flatMap(queueContracts(), queue => Effect.map(client.invoke(queue.agentQueueList, input), listed => listed.messages.map(queued))),
    find: (client, input) => Effect.flatMap(queueContracts(), queue => client.invoke(queue.agentQueueFind, input)),
    add: (client, input, options) =>
      Effect.flatMap(queueContracts(), queue =>
        Effect.flatMap(input.attachments === undefined ? Effect.succeed([]) : messageParts(input.attachments), attachments =>
          client.invoke(
            queue.agentQueueAdd,
            {
              threadId: input.threadId,
              text: input.text,
              ...(input.clientId === undefined ? {} : { clientId: input.clientId }),
              ...(attachments.length === 0 ? {} : { attachments }),
              ...(input.annotations === undefined ? {} : { annotations: input.annotations }),
              ...(input.place === undefined ? {} : { place: input.place }),
            },
            options,
          ),
        ),
      ),
    move: (client, input) => Effect.flatMap(queueContracts(), queue => client.invoke(queue.agentQueueMove, input)),
    remove: (client, input) =>
      Effect.flatMap(queueContracts(), queue =>
        Effect.map(client.invoke(queue.agentQueueRemove, input), answer => ({
          ...answer,
          removed:
            answer.removed === null
              ? null
              : {
                  text: answer.removed.text,
                  attachments: answer.removed.attachments.filter(part => part._tag === 'AttachmentRef' || part._tag === 'Extension'),
                },
        })),
      ),
    send: (client, input) => Effect.flatMap(queueContracts(), queue => client.invoke(queue.agentQueueSend, input)),
    sendAll: (client, input) => Effect.flatMap(queueContracts(), queue => client.invoke(queue.agentQueueSendAll, input)),
    pause: (client, input) => Effect.flatMap(queueContracts(), queue => client.invoke(queue.agentQueuePause, input)),
    resume: (client, input) => Effect.flatMap(queueContracts(), queue => client.invoke(queue.agentQueueResume, input)),
    transfer: (client, input) => Effect.flatMap(queueContracts(), queue => client.invoke(queue.agentQueueTransfer, input)),
  },
}

/** The page's views for every panel that reads them, loaded by the shell with the first call (`page-registry.ts`). */
export { views as agentReadViews }
