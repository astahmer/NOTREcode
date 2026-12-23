import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { ModelError, modelsInvoke, providerOf } from '@notrecode/models/contracts'
import { type Message, messagesList } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'
import { type AutoConsultMode, autoConsult } from './auto-consult.ts'
import { AdvisorNotConfigured, advisorAsk, operations } from './contracts.ts'
import { advisorExposures } from './exposures.ts'

export interface AdvisorOptions {
  /** The model an ask calls when the input names none (`plugins.builtin.advisor.config.model`). */
  readonly model?: string
  /** Character budget of the thread excerpt the advisor reads. Default 24000. */
  readonly maxExcerptChars?: number
  /** Output tokens the advisor may spend. Default 2000. */
  readonly maxOutputTokens?: number
  /**
   * `repeated-failure` asks the advisor once per turn when the same tool fails twice in a row and hands its answer to
   * the next step (`plugins.builtin.advisor.config.autoConsult`). Off by default: it spends tokens on its own.
   */
  readonly autoConsult?: AutoConsultMode
  /** How long one automatic consult may take before the step hears nothing. Default 30000. */
  readonly consultTimeoutMillis?: number
}

const defaultMaxExcerptChars = 24_000
const defaultMaxOutputTokens = 2_000
const defaultConsultTimeoutMillis = 30_000

/** What the advisor is shown, fixed so every advisor call reads the same rules. */
const reviewerPrompt = [
  'You are a second opinion on the current step of a thread.',
  'You see only the newest messages of the thread, oldest first, written by someone else: judge the step and answer the question in plain text.',
  'Be direct: name what is wrong, what you would do instead, and what you are unsure about without inventing facts.',
].join('\n')

/** One message as the advisor reads it: its author and its text, tool results summarized to their tool name. */
const renderMessage = (message: Message, tools: ReadonlyMap<string, string>): string => {
  const body = message.parts
    .flatMap(part => {
      if (part._tag === 'Text') return [part.text]
      if (part._tag === 'ToolResult') return [`[tool ${tools.get(part.callId) ?? 'result'}]`]
      return []
    })
    .join('\n')
  return body === '' ? '' : `${message.author.id}: ${body}`
}

/** What a message costs the excerpt: its text, and a short placeholder for every tool part whatever its output. */
const estimateOf = (message: Message): number => message.parts.reduce((total, part) => total + (part._tag === 'Text' ? part.text.length : 40), 0)

/**
 * The newest messages that fit `maxChars`, oldest first. Reads newest first so the excerpt always ends on the step under
 * review and stops at the first message that would not fit in full: the advisor never sees half a message. Tool results
 * are named from the `ToolCall` parts of the same window; one whose call fell outside it stays a plain `[tool result]`.
 */
const excerptOf = Effect.fn('excerpt of')(function* (kernel: KernelShape, thread: string, maxChars: number) {
  const gathered: Array<Message> = []
  let estimate = 0
  let cursor: number | undefined = undefined
  while (estimate < maxChars) {
    const query = cursor === undefined ? { thread, order: 'desc' as const } : { thread, order: 'desc' as const, cursor }
    const page: { readonly messages: ReadonlyArray<Message>; readonly next: number | null } = yield* kernel.invoke(messagesList, query)
    gathered.push(...page.messages)
    estimate += page.messages.reduce((total, message) => total + estimateOf(message), 0)
    if (page.next === null) break
    cursor = page.next
  }

  const tools = new Map<string, string>()
  for (const message of gathered) for (const part of message.parts) if (part._tag === 'ToolCall') tools.set(part.callId, part.tool)

  const quoted: Array<string> = []
  let used = 0
  for (const message of gathered) {
    const line = renderMessage(message, tools)
    if (line === '') continue
    if (used + line.length > maxChars) break
    quoted.push(line)
    used += line.length
  }
  return { text: quoted.toReversed().join('\n\n'), messages: quoted.length }
})

const ask = (options: AdvisorOptions) => (input: typeof advisorAsk.input.Type) => {
  const model = input.model ?? options.model
  return Effect.gen(function* () {
    if (model === undefined)
      return yield* new AdvisorNotConfigured({
        message: 'No advisor model is configured.',
        hint: 'Set plugins.builtin.advisor.config.model to a model id from `notre models list`, or pass model.',
      })

    const kernel = yield* Kernel
    const excerpt = yield* excerptOf(kernel, input.threadId, options.maxExcerptChars ?? defaultMaxExcerptChars)
    yield* Effect.annotateCurrentSpan({ 'excerpt.messages': excerpt.messages })

    const parts = yield* kernel
      .stream(modelsInvoke, {
        model,
        system: reviewerPrompt,
        messages: [{ role: 'user', content: `${excerpt.text}\n\n---\nQuestion: ${input.question}` }],
        maxOutputTokens: options.maxOutputTokens ?? defaultMaxOutputTokens,
      })
      .pipe(Stream.runCollect)
    const finish = parts.find(part => part._tag === 'Finish')
    if (finish === undefined)
      return yield* new ModelError({
        model,
        provider: providerOf(model),
        reason: 'invalid-output',
        message: 'the model stream ended without a Finish part',
        hint: 'Retry once; if it happens again, pick another model with plugins.builtin.advisor.config.model.',
      })

    const advice = parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')
    return {
      advice,
      model: finish.model,
      inputTokens: finish.usage.inputTokens,
      outputTokens: finish.usage.outputTokens,
      costMicros: finish.costMicros,
      excerptMessages: excerpt.messages,
    }
  }).pipe(Effect.withSpan('advisor ask', { attributes: { 'model.id': model } }))
}

/**
 * A second opinion on a thread's current step: `advisor.ask` reads a bounded excerpt of the thread as the caller (the
 * members guard on `messages.list` applies to them), then calls a model so budgets and usage see the spend.
 */
export const advisorPlugin = (options: AdvisorOptions = {}) =>
  definePlugin({
    id: 'advisor',
    version: '1.0.0',
    operations,
    setup: Effect.sync(() => [
      contribute(advisorAsk).impl({ name: 'advisor', run: ask(options) }),
      // Off by default: a consult spends tokens on its own and adds prompt bytes, so nothing is contributed unless the
      // installation asks for it.
      ...(options.autoConsult === undefined || options.autoConsult === 'off'
        ? []
        : [autoConsult({ timeoutMillis: options.consultTimeoutMillis ?? defaultConsultTimeoutMillis })]),
      ...[exposeTools({ name: 'advisor', entries: advisorExposures })].map(whenLoaded),
    ]),
  })
