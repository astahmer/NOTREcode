import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Match, Record, type Schema } from 'effect'
import { type Message, type MessagePart, type MessagesEvent, messagesList, messagesWatch, threadsSearch, threadsTurns } from './contracts.ts'

type Json = typeof Schema.Json.Type

const isJsonArray = (value: Json): value is Schema.JsonArray => Array.isArray(value)

const defaultPatterns: ReadonlyArray<RegExp> = [/\bsk-[A-Za-z0-9_-]{8,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g]

/**
 * Agents get a redacted view of every thread; humans keep the original. Matched on participant kind, so `explain`
 * shows it applied for an agent and skipped for a human. One projection covers `messages.list` pages, the watch
 * snapshot and every delta, so a catch-up view and a live view never disagree. The stored message is unchanged.
 */
export const agentRedactionPlugin = (options: { readonly patterns?: ReadonlyArray<RegExp>; readonly replacement?: string } = {}) => {
  const patterns = options.patterns ?? defaultPatterns
  const replacement = options.replacement ?? '[redacted]'
  const redactText = (text: string) => patterns.reduce((redacted, pattern) => redacted.replace(pattern, replacement), text)
  const redactJson = (value: Json): Json => {
    if (typeof value === 'string') return redactText(value)
    if (isJsonArray(value)) return value.map(redactJson)
    if (value !== null && typeof value === 'object') return Record.map(value, redactJson)
    return value
  }
  const redactPart = (part: MessagePart): MessagePart =>
    Match.valueTags(part, {
      Text: (text): MessagePart => ({ _tag: 'Text', text: redactText(text.text) }),
      ToolCall: (call): MessagePart => ({ _tag: 'ToolCall', callId: call.callId, tool: call.tool, input: redactJson(call.input) }),
      ToolResult: (result): MessagePart => ({ _tag: 'ToolResult', callId: result.callId, output: redactJson(result.output), isError: result.isError }),
      Extension: (extension): MessagePart => ({ _tag: 'Extension', kind: extension.kind, data: redactJson(extension.data) }),
      AttachmentRef: (attachment): MessagePart => attachment,
    })
  const redactMessage = (message: Message): Message => ({ ...message, parts: message.parts.map(redactPart) })
  const redactEvent = (event: MessagesEvent): MessagesEvent =>
    event._tag === 'Snapshot'
      ? { _tag: 'Snapshot', thread: event.thread, messages: event.messages.map(redactMessage), cursor: event.cursor }
      : { _tag: 'Delta', message: redactMessage(event.message), cursor: event.cursor }

  return definePlugin({
    id: 'threads-agent-redaction',
    version: '0.1.0',
    setup: Effect.succeed([
      contribute(messagesWatch).finalize({
        name: 'agents-see-redacted',
        band: 'policy',
        match: { participant: 'agent' },
        map: event => Effect.succeed(redactEvent(event)),
      }),
      contribute(messagesList).finalize({
        name: 'agents-see-redacted',
        band: 'policy',
        match: { participant: 'agent' },
        map: page => Effect.succeed({ ...page, messages: page.messages.map(redactMessage) }),
      }),
      contribute(threadsSearch).finalize({
        name: 'agents-see-redacted',
        band: 'policy',
        match: { participant: 'agent' },
        map: answer =>
          Effect.succeed({
            ...answer,
            hits: answer.hits.map(hit => ({
              ...hit,
              snippet: redactText(hit.snippet),
              ...(hit.messages ? { messages: hit.messages.map(message => ({ ...message, snippet: redactText(message.snippet) })) } : {}),
              ...(hit.outputs ? { outputs: hit.outputs.map(output => ({ ...output, snippet: redactText(output.snippet) })) } : {}),
            })),
          }),
      }),
      // A turn's label, preview and last words come from messages an agent may not read whole: its row goes the same way.
      contribute(threadsTurns).finalize({
        name: 'agents-see-redacted',
        band: 'policy',
        match: { participant: 'agent' },
        map: page =>
          Effect.succeed({
            ...page,
            turns: page.turns.map(turn => ({
              ...turn,
              label: redactText(turn.label),
              preview: redactText(turn.preview),
              ...(turn.work ? { work: { ...turn.work, last: redactText(turn.work.last) } } : {}),
            })),
          }),
      }),
    ]),
  })
}
