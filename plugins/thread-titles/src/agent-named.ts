import { contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsRecommend } from '@notrecode/models/contracts'
import { type Message, messagesList, threadsGet, ThreadTitles } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import { type ThreadTitlesConfig, titlesAutomatically } from './config.ts'
import { firstExchangeMessages, firstExchangeOf, textOf } from './exchange.ts'

/**
 * The fallback for an installation with no model `threads.suggestTitle` can call (only CLI subscriptions, no API
 * account): the agent answering the thread names it itself, the way a coordinator names each subagent it starts
 * (`agent.delegate { title }`, the `Agent` call's description). While a thread a person started still carries the
 * title its first message gave it and has no answer yet, its turn carries a brief asking for one `threads.rename`.
 * It spends no model call of its own: a few words of the turn the thread already runs.
 *
 * Two seams, selected by id so the plugin depends on neither runtime: a CLI turn (`runs.start` of an `agent.external.*`
 * kind) gets the brief appended to its `instructions`, which the CLI adds to its system prompt; a native loop step gets
 * it as a `notification` entry of `agent.context.inject`.
 */

const source = '@notrecode/thread-titles'

/** The run kinds of CLI turns (`externalTurnKindOf` in `@notrecode/agent-runtime-contracts`). */
const externalTurnKindPrefix = 'agent.external.'

/** What the answering agent is asked: the same title rules the title model gets, and the call that applies it. */
const titleBrief = (threadId: string): string =>
  [
    `This thread (${threadId}) is still titled with the first words of the person's first message.`,
    'Name it once during this turn, as you name a subagent: call the threads.rename tool (`threads_rename`, or `notre threads rename <thread> <title>`)',
    `with thread "${threadId}" and a concise title of about 6 words (12 CJK characters) in the language of the person's message:`,
    'plain words saying what the thread is about, no quotes, Markdown or code. Do it silently; do not mention it in your answer.',
  ].join(' ')

/** Whether `threads.suggestTitle` can name threads here: then the after-first-answer observer does it, not the agent. */
const titleModelAvailable = (config: ThreadTitlesConfig) =>
  config.model !== undefined
    ? Effect.succeed(true)
    : Kernel.pipe(
        Effect.flatMap(kernel => kernel.invoke(modelsRecommend, {})),
        Effect.map(recommendation => recommendation.usable && recommendation.recommended !== null),
      )

/** The title each thread carried when it was found named or answered: under that title it is not read again. */
type Settled = Map<string, string>

/**
 * Whether the agent should name `threadId` now: a thread a person started, no title model, still its first-message
 * title, and no answer yet. Any failure reads as no: a title is never worth failing a turn for. Every turn asks, so the
 * first message alone answers for a renamed thread, and nothing is read for one `settled` holds.
 */
const needsAgentTitle = (config: ThreadTitlesConfig, settled: Settled, threadId: string) =>
  Effect.gen(function* () {
    if (!titlesAutomatically(config)) return false
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsGet, { thread: threadId })
    if (thread.temporary === true) return false
    if (thread.forkedFrom !== null || thread.importedFrom !== null || thread.createdBy.kind !== 'human') return false
    if (settled.get(thread.id) === thread.title) return false
    const [first] = (yield* kernel.invoke(messagesList, { thread: thread.id, order: 'asc', limit: 1 })).messages
    if (first === undefined) return false
    const titledBy = (prompt: Message) => thread.title === ThreadTitles.fromMessage(textOf(prompt)) || thread.title === ThreadTitles.fromParts(first.parts)
    const settle = () => {
      settled.set(thread.id, thread.title)
      return false
    }
    if (first.author.kind === 'human' && textOf(first) !== '' && !titledBy(first)) return settle()
    const page = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'asc', limit: firstExchangeMessages, view: 'text' })
    const exchange = firstExchangeOf(page.messages)
    if (exchange === undefined) return false
    if (exchange.answer !== undefined || !titledBy(exchange.prompt)) return settle()
    const modelCanTitle = yield* titleModelAvailable(config)

    return !modelCanTitle
  }).pipe(
    Effect.catchCause(cause => Effect.as(Effect.logDebug('the thread-title brief is left out of this turn', cause), false)),
    Effect.withSpan('thread title brief', { attributes: { thread: threadId } }),
  )

/** The fields of a CLI turn's input (`ExternalTurnInput`) the brief reads; every other field is kept as it came. */
const CliTurn = Schema.StructWithRest(Schema.Struct({ threadId: Schema.String, agent: Schema.String, instructions: Schema.optionalKey(Schema.String) }), [
  Schema.Record(Schema.String, Schema.Json),
])
const decodeCliTurn = Schema.decodeUnknownOption(CliTurn)

interface RunsStartInput {
  readonly kind: string
  readonly input: unknown
  readonly threadId?: string
}

/** A CLI turn of a thread that needs a title carries the brief after the profile's own instructions. */
const briefCliTurn = (config: ThreadTitlesConfig, settled: Settled): EachContribution =>
  contributeEach({
    select: operation => operation.id === 'runs.start',
    build: () => ({
      phase: 'prepare',
      name: 'thread-title-brief',
      map: (start: RunsStartInput) =>
        Effect.gen(function* () {
          if (!start.kind.startsWith(externalTurnKindPrefix) || start.threadId === undefined) return start
          const turn = decodeCliTurn(start.input)
          if (Option.isNone(turn) || turn.value.threadId !== start.threadId) return start
          const needed = yield* needsAgentTitle(config, settled, start.threadId)

          if (!needed) return start
          const own = turn.value.instructions === undefined || turn.value.instructions === '' ? '' : `${turn.value.instructions}\n\n`
          return { ...start, input: { ...turn.value, instructions: `${own}${titleBrief(start.threadId)}` } }
        }),
    }),
  })

interface InjectedEntry {
  readonly kind: string
  readonly key: string
  readonly text: string
  readonly source: string
}

/** A native loop step of a thread that needs a title hears the brief, until the thread is renamed or answered. */
const briefLoopStep = (config: ThreadTitlesConfig, settled: Settled): EachContribution =>
  contributeEach({
    select: operation => operation.id === 'agent.context.inject',
    build: () => ({
      phase: 'finalize',
      name: 'thread-title-brief',
      map: (output: ReadonlyArray<InjectedEntry>, input: { readonly threadId: string }) =>
        Effect.map(needsAgentTitle(config, settled, input.threadId), needed =>
          needed ? [...output, { kind: 'notification', key: `thread-title:${input.threadId}`, text: titleBrief(input.threadId), source }] : output,
        ),
    }),
  })

export const agentNamedTitles = (config: ThreadTitlesConfig): ReadonlyArray<EachContribution> => {
  const settled: Settled = new Map()

  return [briefCliTurn(config, settled), briefLoopStep(config, settled)]
}
