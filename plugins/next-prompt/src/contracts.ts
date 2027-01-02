import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export const nextPromptRead = defineOperation({
  id: 'nextPrompt.read',
  kind: 'query',
  // The thread's own person reads it from the composer of their web page or terminal: no guest, agent or MCP client.
  exposure: ['ui'],
  description:
    'The message the person will likely send next on a thread, predicted from its newest messages after a turn they started themselves; null when there is no clear follow-up, when the turn was delegated, scheduled or sent by an agent, or when the caller is not that person. The first read after each turn spends one small model request; later reads of the same turn answer from memory.',
  input: Schema.Struct({
    threadId: Schema.String,
    /** The running turn the composer names; empty once it ended. The prediction always follows the newest message. */
    runId: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({ text: Schema.NullOr(Schema.String) }),
})

export const operations = [nextPromptRead] as const
