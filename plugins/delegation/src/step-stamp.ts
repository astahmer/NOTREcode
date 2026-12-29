import type { Message } from '@notrecode/threads/contracts'
import { Option, Schema } from 'effect'

/**
 * Every agent step (the loop's and an external runtime's) carries the run that wrote it under this extension kind. The one
 * reader of that stamp for delegation: the run a message belongs to, and for an external runtime the model that wrote it.
 */
const StepStamp = Schema.Struct({
  runId: Schema.String,
  /** The model that wrote the step (an external runtime stamps it on every message): what a subagent naming none runs on. */
  model: Schema.optionalKey(Schema.Struct({ model: Schema.String, provider: Schema.String })),
})
const decodeStamp = Schema.decodeUnknownOption(StepStamp)

/** The stamp of a message's agent step; none for a message without one (mail, a person's words). */
export const stepStampOf = (message: Message): Option.Option<typeof StepStamp.Type> => {
  for (const part of message.parts) if (part._tag === 'Extension' && part.kind === 'agent.step') return decodeStamp(part.data)
  return Option.none()
}
