import type { Message, MessagePart } from '@notrecode/threads/contracts'
import { Option, Schema } from 'effect'
import { subagentPartKind } from '@notrecode/agent-runtime-contracts/ids'

/** Which message of its turn a message is, as its step stamp says. */
const decodeStep = Schema.decodeUnknownOption(Schema.Struct({ step: Schema.Int }))
const decodeText = Schema.decodeUnknownOption(Schema.Struct({ text: Schema.String }))
const decodeParent = Schema.decodeUnknownOption(Schema.Struct({ parent: Schema.String }))

/** What tells a part apart from another line's, whatever the store did with its size; undefined for the harness's own marks. */
const identityOf = (part: MessagePart): string | undefined => {
  if (part._tag === 'Text') return `text:${part.text}`
  if (part._tag === 'ToolCall') return `call:${part.callId}`
  if (part._tag === 'ToolResult') return `result:${part.callId}`
  if (part._tag !== 'Extension') return undefined
  if (part.kind === 'agent.reasoning') return Option.getOrUndefined(Option.map(decodeText(part.data), data => `reasoning:${data.text}`))
  if (part.kind === subagentPartKind) return Option.getOrUndefined(Option.map(decodeParent(part.data), data => `subagent:${data.parent}`))
  return undefined
}

const identitiesOf = (parts: ReadonlyArray<MessagePart>) => parts.flatMap(part => identityOf(part) ?? [])

/** Words a person may have edited since: only the last message has to say exactly what its line says. */
const isWords = (identity: string) => identity.startsWith('text:') || identity.startsWith('reasoning:')

/** The last line of a session a run stored a message from, and which message of the run the line's first one was. */
export interface LastStored {
  readonly seq: number
  readonly step: number | null
}

/**
 * Where a run that goes on after its server ended stopped working in the session's lines. A run applies its lines one after
 * the other and stores each message before the next line, so all it did for the lines before its last message is stored.
 *
 * None when that is not certain: the run stored no message, its last one is not what its line says (a message edited), or
 * a stored call is not on the line its message names (a file cut or replaced). Every line is then applied again, each
 * message still posted once.
 */
export const lastStoredLine = (input: {
  readonly runId: string
  /** What the run's keys put before a line's number: a session resumed after its keeper died counts from 1 again. */
  readonly prefix: string
  readonly messages: ReadonlyArray<Message>
  /** The session's lines since the turn started, each with the message parts it gives, as a turn posts them. */
  readonly lines: ReadonlyArray<{ readonly seq: number; readonly parts: ReadonlyArray<MessagePart> }>
}): Option.Option<LastStored> => {
  const start = `${input.runId}:${input.prefix}`
  const said = new Map(input.lines.map(line => [line.seq, new Set(identitiesOf(line.parts))]))
  const stored = input.messages.flatMap(message => {
    if (!message.correlationId.startsWith(start)) return []
    const seq = /^(\d+)\.\d+\/\d+$/.exec(message.correlationId.slice(start.length))?.[1]

    return seq === undefined ? [] : [{ seq: Number(seq), parts: message.parts, identities: identitiesOf(message.parts) }]
  })
  // A session marker names no words of its line: the last message that does is no later, so just as finished.
  const seqs = stored.flatMap(each => (each.identities.length === 0 ? [] : [each.seq]))
  if (seqs.length === 0) return Option.none()
  const last = seqs.reduce((a, b) => Math.max(a, b))
  const onItsLine = stored.every(each => {
    const line = said.get(each.seq)
    return each.identities.every(identity => line !== undefined && ((each.seq < last && isWords(identity)) || line.has(identity)))
  })
  if (!onItsLine) return Option.none()
  const steps = stored
    .filter(each => each.seq === last)
    .flatMap(each => each.parts)
    .flatMap(part => (part._tag === 'Extension' && part.kind === 'agent.step' ? Option.toArray(decodeStep(part.data)) : []))
    .map(stamp => stamp.step)

  return Option.some({ seq: last, step: steps.length === 0 ? null : Math.min(...steps) })
}
