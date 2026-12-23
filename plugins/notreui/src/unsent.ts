import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { type MessagePart, messagesSend } from '@notrecode/threads/contracts'
import { Effect, type Schema } from 'effect'
import { openCards } from './closed.ts'
import { replyPartKind, type ScopeState } from './contracts.ts'
import { programCheck } from './lazy-check.ts'
import type { makeStore } from './store.ts'

/** The send with `added` after its own parts. Every other field is named, so the other prepare steps still see theirs. */
const extendParts = (input: typeof messagesSend.input.Type, added: ReadonlyArray<MessagePart>): typeof messagesSend.input.Type => ({
  thread: input.thread,
  parts: [...input.parts, ...added],
  ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
  ...(input.watch === undefined ? {} : { watch: input.watch }),
  ...(input.annotations === undefined ? {} : { annotations: input.annotations }),
})

/**
 * What a person set on a card and never sent. Their next own message closes every open card, and the agent never saw
 * the card's state, so the toggles they flipped and the fields they filled were lost. That message now carries one
 * line per open, unanswered card whose `$` values differ from the program's initial ones (`[NOTREui card "Book seats",
 * changed but not sent: n = 3]`), in the message itself, so the person sees what the agent got. Password fields are
 * never stored, so never listed. A card's own reply (it carries `notreui.reply`) and an agent's message add nothing.
 * Never blocks a send: a failure to read leaves the message as it was.
 */

/** The part kind marking a message that already carries the lines (a retried send adds them once). */
const unsentPartKind = 'notreui.unsent'

const maxValue = 120
const maxLine = 600

const shown = (value: Schema.Json): string => {
  const raw = JSON.stringify(value)
  return raw.length > maxValue ? `${raw.slice(0, maxValue - 1)}…` : raw
}

/** The names whose value moved off its initial one, in the program's own order. */
const changed = (scope: ScopeState): ReadonlyArray<string> =>
  Object.keys(scope.vars).filter(name => JSON.stringify(scope.vars[name] ?? null) !== JSON.stringify(scope.initials[name] ?? null))

const lineOf = (title: string, scope: ScopeState): string | null => {
  const names = changed(scope)
  if (names.length === 0) return null
  const values = names.map(name => `${name} = ${shown(scope.vars[name] ?? null)}`).join(', ')
  const line = `[NOTREui card "${title}", changed but not sent: ${values}]`
  return line.length > maxLine ? `${line.slice(0, maxLine - 2)}…]` : line
}

const skips = (parts: ReadonlyArray<MessagePart>): boolean =>
  parts.some(part => part._tag === 'Extension' && (part.kind === replyPartKind || part.kind === unsentPartKind))

export const attachUnsent =
  (store: ReturnType<typeof makeStore>) =>
  (input: typeof messagesSend.input.Type): Effect.Effect<typeof messagesSend.input.Type, never, Kernel | typeof CurrentInvocation.Identifier> =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (invocation.participant.kind !== 'human' || skips(input.parts)) return input
      const states = yield* store.unanswered(input.thread)
      if (states.size === 0) return input
      const open = yield* openCards(input.thread)
      const checker = yield* programCheck
      const lines = open.flatMap(({ key, program }) => {
        const scope = states.get(key)
        const line = scope === undefined ? null : lineOf(checker.summary(program).title, scope)
        return line === null ? [] : [{ key, line }]
      })
      if (lines.length === 0) return input

      return extendParts(input, [
        { _tag: 'Text', audience: 'agent', text: lines.map(entry => entry.line).join('\n') },
        { _tag: 'Extension', kind: unsentPartKind, data: { cards: lines.map(entry => entry.key) } },
      ])
    }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning('the unsent NOTREui card state was not attached', cause), input)))
