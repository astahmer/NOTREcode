import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { modelsInvoke } from '@notrecode/models/contracts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { agentTurnPerson } from '@notrecode/runtime-contracts/turn-admission'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { type Message, messagesList } from '@notrecode/threads/contracts'
import { Duration, Effect, Stream } from 'effect'
import { nextPromptRead, operations } from './contracts.ts'
import { instruction, offerable } from './offerable.ts'

export interface NextPromptOptions {
  /** The model that predicts (`plugins.builtin.next-prompt.config.model`); without one nothing is predicted. */
  readonly model?: string
  /** Character budget of the thread excerpt the model reads. Default 12000. */
  readonly maxExcerptChars?: number
}

const defaultMaxExcerptChars = 12_000
/** A prediction is under 20 words: this bounds a model that ignores it. */
const maxOutputTokens = 80
/** A prediction that takes longer is not worth waiting for: the person is typing by then. */
const timeout = Duration.seconds(20)

/** One message as the model reads it: who wrote it and its text; tool work is left out. */
const lineOf = (message: Message): string => {
  const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')
  if (text.trim() === '') return ''
  return `${message.author.kind === 'human' ? 'User' : 'Assistant'}: ${text}`
}

/** The newest messages that fit `maxChars`, oldest first, whole messages only. */
const excerptOf = (messages: ReadonlyArray<Message>, maxChars: number): string => {
  const kept: Array<string> = []
  let used = 0
  for (const message of messages) {
    const line = lineOf(message)
    if (line === '') continue
    if (used + line.length > maxChars) break
    kept.push(line)
    used += line.length
  }
  return kept.toReversed().join('\n\n')
}

/**
 * Whether the thread's newest turn is worth a prediction for this caller: it answered (its newest message is not the
 * person's own), a person started it with only their own words, and that person is the caller. A delegated, scheduled
 * or agent-sent turn runs for an agent, an automation or a bot, so it gets none (t3code's `canSuggestPrompt`).
 */
const forTheCaller = Effect.fn('next prompt for the caller')(function* (kernel: KernelShape, threadId: string, newest: Message) {
  if (newest.author.kind === 'human') return false
  const caller = (yield* CurrentInvocation).participant
  const turn = yield* kernel.invoke(agentTurnPerson, { threadId })
  if (turn._tag !== 'Person' || !turn.onlyPerson || turn.person.kind !== 'human') return false

  return caller.kind === 'human' && caller.id === turn.person.id
})

const predict = Effect.fn('next prompt predict')(function* (kernel: KernelShape, model: string, excerpt: string) {
  const parts = yield* kernel
    .stream(modelsInvoke, { model, system: instruction, messages: [{ role: 'user', content: excerpt }], maxOutputTokens })
    .pipe(Stream.runCollect)

  return offerable(parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''))
})

/**
 * Predicts the person's next message after a turn they started (t3code's "suggest next prompt", MIT, T3 Tools Inc.).
 * One prediction per thread, keyed by its newest message: a newer turn replaces it, and every read of the same turn
 * answers from memory, so the composer asking again costs nothing. A failure or a timeout answers null: a prediction is
 * a hint, never a reason for the composer to show an error.
 */
export const nextPromptPlugin = (options: NextPromptOptions = {}) => {
  const latest = new Map<string, { readonly key: string; readonly answer: Effect.Effect<string | null> }>()
  const read = (input: typeof nextPromptRead.input.Type) =>
    Effect.gen(function* () {
      const model = options.model
      if (model === undefined) return { text: null }
      const kernel = yield* Kernel
      const page = yield* kernel.invoke(messagesList, { thread: input.threadId, order: 'desc', limit: 30 })
      const newest = page.messages[0]
      if (newest === undefined || !(yield* forTheCaller(kernel, input.threadId, newest))) return { text: null }
      const kept = latest.get(input.threadId)
      if (kept !== undefined && kept.key === newest.id) return { text: yield* kept.answer }
      const excerpt = excerptOf(page.messages, options.maxExcerptChars ?? defaultMaxExcerptChars)
      const answer = yield* Effect.cached(
        predict(kernel, model, excerpt).pipe(
          Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(null) }),
          // Provider errors can carry response text, so only the tag is logged.
          Effect.catchCause(cause => Effect.as(Effect.logDebug('next prompt was not predicted', { cause: cause.toString().slice(0, 200) }), null)),
        ),
      )
      latest.set(input.threadId, { key: newest.id, answer })

      return { text: yield* answer }
    }).pipe(
      Effect.catchCause(() => Effect.succeed({ text: null })),
      Effect.withSpan('next prompt read', { attributes: { threadId: input.threadId } }),
    )

  return definePlugin({
    id: 'next-prompt',
    version: '1.0.0',
    operations,
    setup: Effect.sync(() => [
      contribute(nextPromptRead).impl({ name: 'next-prompt', run: read }),
      contributeUi({
        plugin: 'next-prompt',
        entries: [
          {
            _tag: 'ComposerSuggestion',
            plugin: 'next-prompt',
            id: 'next',
            offers: 'empty',
            query: { operation: nextPromptRead.id, input: { threadId: '{threadId}', runId: '{runId}' } },
            text: 'text',
          },
        ],
      }),
      ...[exposeTools({ name: 'next-prompt', entries: [{ _tag: 'Tool', operation: nextPromptRead.id, cli: { path: ['next-prompt'] } }] })].map(whenLoaded),
    ]),
  })
}
