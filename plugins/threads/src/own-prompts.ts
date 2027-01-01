import type { Participant } from '@notrecode/kernel/invocation'
import type { Message } from './follow-contracts.ts'
import { turnTriggerPartKind } from './turn-triggers.ts'

/** Whether `caller` wrote this message themselves: an agent working for them, a peer's namesake or a task's report did not. */
const wroteIt = (caller: Participant, message: Message): boolean =>
  message.author.kind === 'human' &&
  message.author.id === caller.id &&
  (message.author.installation ?? undefined) === caller.installation &&
  message.onBehalfOf === null &&
  !message.parts.some(part => part._tag === 'Extension' && part.kind === turnTriggerPartKind)

/** A message's text parts, joined and trimmed: what the message box would take back. */
const textOf = (message: Message): string =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

/** What a person wrote before, as the prompt history and the message box suggestions both read it. */
export const OwnPrompts = { wroteIt, textOf } as const
