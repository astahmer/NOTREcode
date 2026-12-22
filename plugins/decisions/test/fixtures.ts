import { contribute } from '@notrecode/kernel/contribution'
import { invoke } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import { usageRecord } from '@notrecode/runtime-contracts/usage'

class ChatFailed extends Schema.TaggedError<ChatFailed>()('ChatFailed', { reason: Schema.String }) {}

export const chatInvoke = defineOperation({
  id: 'chat.invoke',
  kind: 'mutation',
  description: 'Send a prompt to a scripted model. Runs only when the user or an agent turn asked for it.',
  input: Schema.Struct({ prompt: Schema.String, costMicros: Schema.Number }),
  output: Schema.String,
  error: ChatFailed,
})

/** A scripted model that records what each call consumed through `usage.record`, like a real model plugin would. */
export const chatPlugin = definePlugin({
  id: 'chat',
  version: '1.0.0',
  operations: [chatInvoke],
  setup: Effect.succeed([
    contribute(chatInvoke).impl({
      name: 'scripted',
      run: input =>
        input.prompt === 'fail'
          ? Effect.fail(new ChatFailed({ reason: 'scripted failure' }))
          : invoke(usageRecord, {
              provider: 'scripted',
              model: 'scripted-1',
              inputTokens: input.prompt.length,
              outputTokens: 3,
              cachedTokens: 0,
              cacheWriteTokens: 0,
              costMicros: input.costMicros,
              measured: true,
            }).pipe(
              Effect.catchTag('UsageStoreError', error => Effect.fail(new ChatFailed({ reason: error.reason }))),
              Effect.as(`answer to: ${input.prompt}`),
            ),
    }),
  ]),
})
