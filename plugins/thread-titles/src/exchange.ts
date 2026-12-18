import type { Message } from '@notrecode/threads/contracts'

/** How far into a thread the first answer may come: a first turn longer than this is not titled. */
export const firstExchangeMessages = 50

export const textOf = (message: Message): string =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

/**
 * The first message a person wrote and the first answer after it, read from the start of the thread. A thread with no
 * message from a person (a subagent's own) is read from its first message with text and the first agent text from it.
 */
export const firstExchangeOf = (messages: ReadonlyArray<Message>) => {
  const spoke = (message: Message) => textOf(message) !== ''
  const person = messages.find(message => message.author.kind === 'human' && spoke(message))
  if (person !== undefined) {
    const answer = messages.find(message => message.seq > person.seq && message.author.kind === 'agent' && spoke(message))
    return { prompt: person, answer }
  }
  const first = messages.find(spoke)
  if (first === undefined) return undefined
  const answer =
    messages.find(message => message.seq > first.seq && message.author.kind === 'agent' && spoke(message)) ??
    (first.author.kind === 'agent' ? first : undefined)
  return { prompt: first, answer }
}
