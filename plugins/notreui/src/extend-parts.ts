import type { MessagePart, messagesSend } from '@notrecode/threads/contracts'

/** The send with `added` after its own parts. Every other field is named, so the other prepare steps still see theirs. */
export const extendParts = (input: typeof messagesSend.input.Type, added: ReadonlyArray<MessagePart>): typeof messagesSend.input.Type => ({
  thread: input.thread,
  parts: [...input.parts, ...added],
  ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
  ...(input.watch === undefined ? {} : { watch: input.watch }),
  ...(input.annotations === undefined ? {} : { annotations: input.annotations }),
})
