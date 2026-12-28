import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation } from '@notrecode/kernel/operation'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { RunState } from '@notrecode/runs/follow-contracts'
import { MessageAttachmentFailed, MessagePart, ThreadArchived, ThreadNotFound, ThreadsStorageFailure } from '@notrecode/threads/follow-contracts'
import { Schema } from 'effect'
import { ThreadModelRoute } from './contracts.ts'

/** What refused the start of a turn, as the refusing side said it: a surface words it and offers its next step from these. */
const StartRefusal = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  by: Schema.optionalKey(Schema.String),
  /** The error inside an `OperationFailed`, which has no words of its own. */
  error: Schema.optionalKey(
    Schema.Struct({ _tag: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String), reason: Schema.optionalKey(Schema.String) }),
  ),
})

/** The message is in the thread and no turn reads it yet: the caller keeps it shown as sent, and only the start is tried again. */
export class TurnNotStarted extends Schema.TaggedError<TurnNotStarted>()('TurnNotStarted', {
  thread: Schema.String,
  messageId: Schema.String,
  cause: StartRefusal,
  hint: Schema.String,
}) {}

/** What a message holds, as the caller sends it: a surface with loosely typed parts decodes them with this first. */
export const PromptParts = Schema.Array(MessagePart)

/**
 * A person's send in one trip to the server: the page waited for `messages.send` before it asked for the turn, so a server
 * that answers late made the person wait for two answers (measured 2026-12-25: 6.7 s with every answer 3 s late).
 */
export const agentPrompt = defineOperation({
  id: 'agent.prompt',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    'Posts a message to a thread as the caller and starts the turn that answers it (messages.send, then agent.run), in one call. The message stays when the turn cannot start: `TurnNotStarted` names it and says why, and agent.run starts the turn later. The same call again with its `idempotencyKey` posts nothing twice and starts no second turn. Spends model tokens: runs only when the user asked.',
  input: Schema.Struct({
    threadId: Schema.String,
    parts: PromptParts,
    annotations: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: "Ids of the caller's own draft annotations the message carries as quotes, as in messages.send.",
    }),
    agent: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'provider/model, or a bare id one CLI runtime lists, as in agent.run.' }),
    route: Schema.optionalKey(ThreadModelRoute).annotate({ description: 'Run this model on this exact account with this effort, as in agent.run.' }),
    modelPicked: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'The person chose this model here.',
    }),
    reasoningEffort: Schema.optionalKey(ReasoningEffort),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Schema.Struct({
    messageId: Schema.String,
    /** The message's place in the thread, as `messages.send` answers it. */
    seq: Schema.Int,
    runId: Schema.String,
    /** False when the message joined a running turn, or was sent before and has its turn. */
    started: Schema.Boolean,
    state: RunState,
    /** Where this turn's events begin (`agent.run`); absent for a turn that began in an earlier call. */
    eventsFrom: Schema.optionalKey(Schema.Int),
  }),
  error: Schema.Union([TurnNotStarted, ThreadNotFound, ThreadArchived, ThreadsStorageFailure, MessageAttachmentFailed]),
  idempotencyKey: input => input.idempotencyKey,
})

/** The send operation in a list: what `notre ops list` shows for this module. */
export const operations = [agentPrompt] as const
