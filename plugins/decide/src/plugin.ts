import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { decisionsPanel } from './ui-metadata.ts'
import { modelsInvoke, modelsRecommend } from '@notrecode/models/contracts'
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from 'effect'
import { FetchHttpClient, type HttpClient } from 'effect/http'
import { type DecisionGate, type DecideRules, JevConfig } from './config.ts'
import { decisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { DecideNotConfigured, DecideRefused, DecideUndecided, decideAsk, type DecideOutcome, operations } from './contracts.ts'
import { decideExposures } from './exposures.ts'
import { makeJevClassifier, type JevClassifier, type ResolveSecret } from './jev.ts'
import { readRules } from './evidence-rules.ts'
import { statsEntries } from './stats.ts'
import { guardContribution } from './guard-rule.ts'
import { judgePrompt, judgeSystem, readVerdict } from './rules.ts'

/** The decision plugin's settings (`decide.model`, `decide.rules`, `decide.jev`, `decide.gates`); every field is optional. */
export interface DecideOptions {
  /** The model the default judge uses; defaults to the cheapest model this installation can call. */
  readonly model?: string
  /** Output tokens one verdict may spend. Default 1_000: a verdict is a JSON line, not an essay. */
  readonly maxOutputTokens?: number
  /** Judges in front of operations, declared in config: one `admit` guard per entry. None by default. */
  readonly gates?: ReadonlyArray<DecisionGate> | undefined
  /** TypeSafe's Jev classifier as a second opinion before the judge turn; off unless `enabled`. */
  readonly jev?: JevConfig | undefined
  /** A deterministic rule layer before Jev and the judge turn; off unless `enabled`. */
  readonly rules?: DecideRules | undefined
  /** Resolves the Jev key's `secret:ALIAS` server-side. Default: the runtime's `Secrets` service when one is provided. */
  readonly resolveSecret?: ResolveSecret | undefined
  /** HTTP for the Jev endpoint. Default: the platform `fetch`. */
  readonly http?: Layer.Layer<HttpClient.HttpClient> | undefined
}

const defaultMaxOutputTokens = 1_000

/** No secret store was wired: a Jev call abstains with the hint instead of reading a key from nowhere. */
const noSecretStore: ResolveSecret = ref =>
  Effect.fail({
    message: `${ref} cannot be resolved: this installation wired no secret store for the decide plugin`,
    hint: 'Export NOTRECODE_SECRET_JEV_API_KEY in the server environment, or turn Jev off with `notre config unset decide.jev`.',
  })

/**
 * The Jev adapter, as an `around` on the seam: a classified verdict when it answers, and the judge turn it wraps when it
 * abstains (no key, a timeout, a refused status, an unreadable answer, a spent budget). Either way the caller gets the
 * same `DecideOutcome`, and `decidedBy` names which of the two answered.
 */
const jevContribution = (classifier: JevClassifier, context: Context.Context<HttpClient.HttpClient>) =>
  contribute(decideAsk).around({
    name: 'jev',
    band: 'default',
    wrap: next => input =>
      classifier.ask(input).pipe(
        Effect.provideContext(context),
        Effect.flatMap(attempt =>
          attempt._tag === 'Classified'
            ? Effect.succeed({
                verdict: attempt.verdict,
                reason: attempt.reason,
                decidedBy: 'decide/jev',
                model: null,
                costMicros: 0,
              } satisfies DecideOutcome)
            : next(input),
        ),
      ),
  })

/**
 * The deterministic layer, as the outermost `around` on the seam: a rule that can prove the answer returns it with no
 * HTTP call and no model turn, anything else falls through to Jev and then to whatever implementation is installed
 * (the judge turn, or the refusal `rules.modelFallback` leaves off by default).
 */
const ruleContribution = () =>
  contribute(decideAsk).around({
    name: 'rule',
    band: 'outermost',
    wrap: next => input =>
      Effect.suspend(() => {
        const read = readRules(input)
        if (read._tag === 'Verdict')
          return Effect.succeed({
            verdict: read.verdict,
            reason: read.reason,
            decidedBy: 'decide/rule',
            model: null,
            costMicros: 0,
          } satisfies DecideOutcome)
        return Effect.andThen(Effect.annotateCurrentSpan({ rule: 'abstain', why: read.reason }), () => next(input))
      }).pipe(Effect.withSpan('decide rule')),
  })

/** No rule and no classifier decided, and the owner left the model fallback off: refuse, don't spend a turn. */
const undecidedRule = () =>
  Effect.fail(
    new DecideUndecided({
      message: 'no deterministic rule matched the evidence and the model fallback is off',
      hint: 'Put each declared check and its exit code in `evidence` (for example `node --run typecheck: exit code 0`), or set `decide.rules` to `{"modelFallback":true}` (one object, written with `notre config set decide.rules`) to let the judge turn decide.',
    }),
  )

/** How much of a gated call's input the judge reads: enough for a command or a message, never a whole file. */
const gateEvidenceChars = 8_000

/**
 * The config-declared gates, as `admit` guards: the judge reads the gate's question and criteria against the call's
 * input, and a `fail` refuses the call with its reason. A judge that cannot answer refuses too: the owner put the gate
 * there, so an unjudged call does not slip through.
 */
const gateContributions = (gates: ReadonlyArray<DecisionGate>) => {
  const byOperation = new Map(gates.filter(gate => !gate.operation.startsWith('decide.')).map(gate => [gate.operation, gate] as const))
  if (byOperation.size === 0) return []
  return [
    contributeEach({
      select: operation => byOperation.has(operation.id),
      build: operation => ({
        phase: 'admit',
        name: 'decision-gate',
        guard: (input: Schema.Json) =>
          Effect.gen(function* () {
            const gate = byOperation.get(operation.id)
            if (gate === undefined) return Verdict.allow
            const kernel = yield* Kernel
            const question = {
              caller: `decide/gate:${operation.id}`,
              question: gate.question,
              criteria: gate.criteria,
              evidence: `${operation.id} input:\n${JSON.stringify(input).slice(0, gateEvidenceChars)}`,
            }
            const outcome = yield* kernel.invoke(decideAsk, gate.model === undefined ? question : { ...question, model: gate.model })

            return outcome.verdict === 'pass' ? Verdict.allow : Verdict.deny(`the ${operation.id} judge said no: ${outcome.reason}`)
          }).pipe(
            Effect.catch(error =>
              Effect.succeed(
                Verdict.deny(
                  `the judge for ${operation.id} could not answer (${error.message}); fix the judge in Settings › Decide, or remove the entry from decide.gates`,
                ),
              ),
            ),
            Effect.withSpan('decide gate', { attributes: { operation: operation.id } }),
          ),
      }),
    }),
  ]
}

/** What this plugin contributes: the default judge implementation and the seam's exposure. */
const decideEntriesOf = (options: DecideOptions) => {
  /** A model to judge with: the caller's, the configured one, else the cheapest this installation can call (one with vision when the call has images). */
  const modelFor = (requested: { readonly model: string | undefined; readonly vision: boolean }) =>
    Effect.gen(function* () {
      if (requested.model !== undefined) return requested.model
      if (options.model !== undefined) return options.model
      const kernel = yield* Kernel
      const recommendation = yield* kernel.invoke(modelsRecommend, requested.vision ? { vision: true } : {})
      if (!recommendation.usable || recommendation.recommended === null)
        return yield* new DecideNotConfigured({
          message: 'no model can answer a judge question on this installation',
          hint: `Set one up with \`notre models list\` and \`notre config set decide.model <id>\`, or set a model on the call. ${recommendation.reason}`,
        })

      return recommendation.recommended
    })

  const ask = (input: typeof decideAsk.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const model = yield* modelFor({ model: input.model, vision: input.images !== undefined })
      const parts = yield* kernel
        .stream(modelsInvoke, {
          model,
          system: judgeSystem,
          messages: [
            input.images === undefined
              ? { role: 'user', content: judgePrompt(input) }
              : {
                  role: 'user',
                  content: judgePrompt(input),
                  attachments: input.images.map(image => ({ _tag: 'File', mediaType: image.mediaType, data: image.base64 }) as const),
                },
          ],
          maxOutputTokens: options.maxOutputTokens ?? defaultMaxOutputTokens,
        })
        .pipe(Stream.runCollect)
      const finish = parts.find(part => part._tag === 'Finish')
      if (finish === undefined)
        return yield* new DecideRefused({
          answer: '',
          reason: 'empty',
          message: `the judge model ${model} answered nothing: its stream ended without a Finish part`,
          hint: 'Retry once; if it happens again, pick another model with `notre config set decide.model <id>`.',
        })
      const answer = parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')
      const read = readVerdict(answer)
      if (read._tag === 'Empty')
        return yield* new DecideRefused({
          answer: '',
          reason: 'empty',
          message: `the judge ${model} answered nothing`,
          hint: 'Retry; a judge that answers nothing decides nothing. A cheaper adapter can replace this one with an impl contribution.',
        })
      if (read._tag === 'Unreadable')
        return yield* new DecideRefused({
          answer: read.answer,
          reason: 'unreadable',
          message: `the judge ${model} answered without a JSON verdict: ${read.answer.slice(0, 200)}`,
          hint: 'Retry, or set `decide.model` to a model that follows the JSON answer (`notre config set decide.model <id>`); a plugin can also replace the judge with an adapter that always answers.',
        })
      if (read._tag === 'Unknown')
        return yield* new DecideRefused({
          answer: read.answer,
          reason: 'unknown-verdict',
          message: `the judge ${model} answered ${read.verdict}, which is neither pass nor fail`,
          hint: 'Retry; a verdict nobody can act on is not a pass.',
        })

      const reason =
        read.reason === '' ? (read.verdict === 'pass' ? 'the evidence meets every criterion' : 'the evidence does not meet the criteria') : read.reason
      return {
        verdict: read.verdict,
        reason,
        decidedBy: 'decide/judge-turn',
        model: finish.model,
        costMicros: finish.costMicros,
      } satisfies DecideOutcome
    }).pipe(Effect.withSpan('decide ask'))

  return [
    guardContribution({ rules: options.rules?.enabled === true }),
    ...(options.rules?.enabled === true ? [ruleContribution()] : []),
    options.rules?.enabled === true && options.rules.modelFallback !== true
      ? contribute(decideAsk).impl({ name: 'undecided', strength: 'default', run: undecidedRule })
      : contribute(decideAsk).impl({ name: 'judge-turn', strength: 'default', run: ask }),
    // Callers append themselves in `finalize` (`DecisionCallers.declare`); the gates are this plugin's own.
    contribute(decisionCallers).impl({
      name: 'gates',
      strength: 'default',
      run: () =>
        Effect.succeed(
          (options.gates ?? []).map(gate => ({
            id: `gate:${gate.operation}`,
            plugin: 'decide',
            operation: gate.operation,
            question: gate.question,
            setting: 'decide.gates',
            active: !gate.operation.startsWith('decide.'),
          })),
        ),
    }),
    ...gateContributions(options.gates ?? []),
    ...[exposeTools({ name: 'decide', entries: decideExposures })].map(whenLoaded),
    contributeUi({ plugin: 'decide', entries: [decisionsPanel] }),
  ]
}

/**
 * The decision seam (`decide.ask`) with its default implementation, a separate model turn.
 *
 * The judge reads only the question, the criteria and the evidence the caller passes: no thread, no workspace, no
 * tools. That is what keeps the agent that did the work from grading itself. A plugin replaces this implementation
 * with a cheaper or stricter adapter by contributing an `impl` that names `decide/judge-turn` in `overrides`; the
 * operation, its callers and its refusals stay the same.
 */
export const decidePlugin = (options: DecideOptions = {}) =>
  definePlugin({
    id: 'decide',
    version: '0.1.0',
    operations: [...operations, decisionCallers],
    setup: Effect.gen(function* () {
      const entries = [...statsEntries(yield* Clock.currentTimeMillis), ...decideEntriesOf(options)]
      // The seam stays bare unless the owner turned the classifier on: no around, no HTTP layer, no cache.
      if (options.jev?.enabled !== true) return entries
      const config = yield* Schema.decodeUnknownEffect(JevConfig)(options.jev)
      const context = yield* Layer.build(options.http ?? FetchHttpClient.layer)
      const secrets = yield* Effect.serviceOption(Secrets)
      const resolveSecret = options.resolveSecret ?? Option.match(secrets, { onNone: () => noSecretStore, onSome: service => service.resolve })
      const classifier = yield* makeJevClassifier({ config, resolveSecret })

      return [...entries, jevContribution(classifier, context)]
    }),
  })
