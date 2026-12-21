import type { Message, messagesList } from './contracts.ts'
import { quotePartKind } from './quotes.ts'

/** How much of a tool call's input or result the text view keeps. */
const toolBytes = 240

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Cut on a code-point boundary: a character the byte cut split in half decodes to U+FFFD, which is dropped. */
const clip = (text: string) => {
  const bytes = encoder.encode(text)
  if (bytes.length <= toolBytes) return text
  return `${decoder.decode(bytes.subarray(0, toolBytes - 3)).replace(/\uFFFD$/u, '')}…`
}

type ToolJson = Extract<Message['parts'][number], { readonly _tag: 'ToolCall' }>['input']

const flat = (value: ToolJson) => clip(typeof value === 'string' ? value : JSON.stringify(value))

/**
 * A message as a reader catching up on the thread needs it: its text, quotes and attachments whole, a tool call's input
 * and a result clipped to one line, and the other extensions (reasoning, step stamps, markers) left out. A page of 500
 * messages of an agent's work weighed 1.3 MB in full, too much for an agent reading back what it did; a message left with
 * no part is left out.
 */
const text = (message: Message): Message | null => {
  const parts = message.parts.flatMap((part): Message['parts'] => {
    if (part._tag === 'ToolCall') return [{ ...part, input: flat(part.input) }]
    if (part._tag === 'ToolResult') return [{ ...part, output: flat(part.output) }]
    if (part._tag === 'Extension') return part.kind === quotePartKind ? [part] : []
    return [part]
  })
  return parts.length === 0 ? null : { ...message, parts }
}

/** One page of `messages.list`: the messages it carries and the cursor the next one starts at. */
type MessagePage = typeof messagesList.output.Type

export class MessageViews {
  static readonly text = text

  /**
   * `page` cut to `maxBytes`: it always keeps one message, and the last one kept is where the reader continues, so a
   * thread read in bounded pages holds nothing twice and skips nothing.
   */
  static readonly bounded = (page: MessagePage, maxBytes: number): MessagePage => {
    let used = 0
    let kept = 0
    for (const message of page.messages) {
      const bytes = encoder.encode(JSON.stringify(message)).length
      if (kept > 0 && used + bytes > maxBytes) break
      used += bytes
      kept += 1
    }
    if (kept === page.messages.length) return page
    const messages = page.messages.slice(0, kept)
    return { messages, next: messages.at(-1)?.seq ?? page.next }
  }
}
