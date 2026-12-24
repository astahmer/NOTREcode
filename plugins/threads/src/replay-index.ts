import { Kernel } from '@notrecode/kernel/kernel-service'
import { MessagePages } from './message-pages.ts'
import { Effect, Schema } from 'effect'
import { type Message, messagesList, type ReplayMarker, type ThreadReplay } from './contracts.ts'
import { ModelChanges } from './model-changes.ts'

/** An index is a bounded read: at most this many pages of 500 messages, newest kept. */
const pages = 40
const pageSize = 500
const labelLength = 120

type Draft = { -readonly [K in keyof ReplayMarker]: ReplayMarker[K] } & { files: Array<string> }

const Pathed = Schema.Struct({ path: Schema.String })
const Changes = Schema.Struct({ changes: Schema.Array(Pathed) })
const isPathed = Schema.is(Pathed)
const isChanges = Schema.is(Changes)

/** The files a value names the generic way: a `path`, or `changes[].path` (a patch's answer). Redacted values name none. */
const filesOf = (value: Schema.Json): ReadonlyArray<string> => {
  if (isPathed(value)) return [value.path]
  if (isChanges(value)) return value.changes.map(change => change.path)
  return []
}

const firstLine = (text: string): string => {
  const line = text.split('\n').find(candidate => candidate.trim() !== '') ?? ''
  const trimmed = line.trim()
  return trimmed.length > labelLength ? `${trimmed.slice(0, labelLength - 1)}…` : trimmed
}

/**
 * The fold: one marker per text message, model change and tool call, oldest first. A call is a span from its message to
 * its result's; a call whose result is not in the log yet stays open (`endAt: null`), so a replay never shows it done.
 * `edits` names the tools that change what they point at (the mutations); one of them naming a file is an edit marker.
 */
const fold = (input: { readonly messages: ReadonlyArray<Message>; readonly edits: (tool: string) => boolean }): ReadonlyArray<ReplayMarker> => {
  const markers: Array<Draft> = []
  const open = new Map<string, Draft>()
  for (const message of input.messages) {
    const base = { seq: message.seq, at: message.at, endAt: null, actor: message.author.id, actorKind: message.author.kind, failed: false }
    let turned = false
    for (const part of message.parts) {
      if (part._tag === 'Extension') {
        const change = ModelChanges.changeOf({ seq: message.seq, at: message.at, parts: [part] })
        if (change !== undefined)
          markers.push({ ...base, id: `${message.id}:model`, kind: 'model', label: ModelChanges.label(change.to), files: [], callId: null })
        continue
      }
      if (part._tag === 'Text') {
        if (turned || part.text.trim() === '') continue
        turned = true
        const text = message.parts.flatMap(each => (each._tag === 'Text' ? [each.text] : [])).join('\n')
        markers.push({ ...base, id: message.id, kind: 'turn', label: firstLine(text), files: [], callId: null })
        continue
      }
      if (part._tag === 'ToolCall') {
        const files = input.edits(part.tool) ? [...filesOf(part.input)] : []
        const draft: Draft = {
          ...base,
          id: `${message.id}:${part.callId}`,
          kind: files.length > 0 ? 'edit' : 'tool',
          label: part.tool,
          files,
          callId: part.callId,
        }
        open.set(part.callId, draft)
        markers.push(draft)
        continue
      }
      if (part._tag === 'ToolResult') {
        const draft = open.get(part.callId)
        if (draft === undefined) continue
        open.delete(part.callId)
        draft.endAt = message.at
        draft.failed = part.isError
        if (!input.edits(draft.label)) continue
        for (const file of filesOf(part.output)) if (!draft.files.includes(file)) draft.files.push(file)
        if (draft.files.length > 0) draft.kind = 'edit'
      }
    }
  }
  return markers
}

/**
 * Reads through the kernel, as the caller: every `messages.list` guard and redaction applies, and a shared thread is
 * answered by the installation hosting it. Newest first, then reversed, so a thread past the bound keeps its end.
 */
const read = Effect.fn('threads replay read')(function* (input: { readonly thread: string; readonly through?: number }) {
  const kernel = yield* Kernel
  const { messages: newestFirst, next } = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
    query: { thread: input.thread, order: 'desc', limit: pageSize },
    after: input.through === undefined ? undefined : input.through + 1,
    atMost: pages * pageSize,
  })
  const truncated = next !== null
  const operations = yield* kernel.operations

  const mutations = new Set(operations.flatMap(operation => (operation.kind === 'mutation' ? [operation.id] : [])))
  const messages = newestFirst.toReversed()
  return {
    thread: input.thread,
    markers: fold({ messages, edits: tool => mutations.has(tool) }),
    through: messages.at(-1)?.seq ?? input.through ?? 0,
    truncated,
  } satisfies ThreadReplay
})

export const ReplayIndex = { read } as const
