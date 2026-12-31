import { accountTurn, throwawayFolder } from '@notrecode/agent-loop/account-turn'
import { agentsList } from '@notrecode/agent-loop/contracts'
import { type AccountKind, accountsSelect } from '@notrecode/ai-accounts/contracts'
import { defaultAgents } from '@notrecode/ai-accounts/default-agents'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import type { InvokeError } from '@notrecode/kernel/errors'
import { ModelError, ModelOneAttempt, modelsAccount, modelsInvoke, providerOf } from '@notrecode/models/contracts'
import type { PickedRoute } from '@notrecode/models/picker-contracts'
import { RunReason } from '@notrecode/runs/run-control'
import { Efforts } from '@notrecode/runtime-contracts/reasoning-effort'
import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { Duration, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { defaultMaxOutputTokens } from './config.ts'
import { ThreadTitleRefused, ThreadTitleUnavailable } from './contracts.ts'

/** One model of the title list: its route, and whether the setting keeps it switched off. */
export type TitleRoute = PickedRoute & { readonly enabled?: boolean }

/** What one model's failed call reports: the two the title seam raises, or a provider's own error. */
type TitleUnavailable = ThreadTitleUnavailable | ThreadTitleRefused | ModelError | InvokeError

export interface TitleRequest {
  readonly system: string
  readonly prompt: string
  readonly maxOutputTokens?: number
}

const thinkingBudget = { low: 2_048, medium: 8_192, high: 24_576 } as const

/** OpenAI and OpenRouter count thinking inside `maxOutputTokens`; Anthropic raises the limit itself. */
const maxOutputTokensOf = (route: TitleRoute, request: TitleRequest): number => {
  if (request.maxOutputTokens !== undefined) return request.maxOutputTokens
  if (route.effort === null || !['openai', 'openrouter'].includes(providerOf(route.model))) return defaultMaxOutputTokens
  const effort = Efforts.within(route.effort, ['low', 'medium', 'high'] as const)
  return defaultMaxOutputTokens + (effort === undefined ? 0 : thinkingBudget[effort])
}

interface TitleAnswer {
  readonly text: string
  readonly model: string
  readonly costMicros: number
}

const callLimitSeconds = 60

const modelHint = 'Check the account and its CLI or provider, or name another model in Settings › Plugins › Generated titles.'
const missingModel = (model: string) => `the title model ${model} could not answer`
const timedOut = (model: string) => `the title model ${model} did not answer within ${callLimitSeconds} seconds`

const failureDetailLimit = 240
const reportedFailurePrefix = 'the external agent reported a failure: '

const cliFailureDetail = (reason: string | null, state: string): string => {
  const ended = `the turn ended ${state}`
  if (reason === null || reason.trim() === '') return ended
  const detail = RunReason.parse(reason).detail
  if (detail.startsWith(exitedFailurePrefix)) {
    const { body, stderr } = splitStderr(detail)
    const head = body.trim()
    const stderrLine = stderr === undefined ? undefined : lastNonEmptyLine(stderr)
    return stderrLine === undefined ? boundedLine(head) : withStderrLine(head, stderrLine)
  }
  if (detail.startsWith(reportedFailurePrefix)) {
    const { body, stderr } = splitStderr(detail.slice(reportedFailurePrefix.length))
    const line = (body.split(/\r?\n/u)[0] ?? '').trim().replace(/\.+$/u, '')
    if (line === '') return ended
    const placeholder = placeholderReportedEndings.some(ending => line.endsWith(ending))
    const stderrLine = placeholder && stderr !== undefined ? lastNonEmptyLine(stderr) : undefined
    return stderrLine === undefined ? boundedLine(line) : withStderrLine(line, stderrLine)
  }
  const line = (detail.split(/\r?\n/u)[0] ?? '').trim().replace(/\.+$/u, '')
  if (line === '') return ended
  return boundedLine(line)
}

const exitedFailurePrefix = 'the external agent exited with '
const stderrMarker = ' (stderr: '
const placeholderReportedEndings = ['reported an error', 'reported the turn failed'] as const

const lastNonEmptyLine = (text: string): string | undefined => {
  const lines = text.split(/\r?\n/u)
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = (lines[index] ?? '').trim()
    if (line !== '') return line
  }
  return undefined
}

const clipped = (line: string, limit: number): string => {
  const chars = [...line]
  if (chars.length <= limit) return line
  return `${chars
    .slice(0, limit - 1)
    .join('')
    .replace(/[.\s]+$/u, '')}…`
}

const boundedLine = (line: string): string => clipped(line, failureDetailLimit)

/** One reason per model in the list's last line: short enough that a list of four still names every one. */
const reasonLine = (line: string): string => clipped(line, 80)

const withStderrLine = (head: string, stderrLine: string): string => {
  const opening = `${head}${stderrMarker}`
  const room = failureDetailLimit - [...opening].length - 1
  if (room <= 0) return boundedLine(head)
  const chars = [...stderrLine]
  const line =
    chars.length <= room
      ? stderrLine
      : `${chars
          .slice(0, room - 1)
          .join('')
          .replace(/[.\s]+$/u, '')}…`
  return `${opening}${line})`
}

const splitStderr = (text: string) => {
  if (!text.endsWith(')')) return { body: text, stderr: undefined }
  const at = text.lastIndexOf(stderrMarker)
  return at === -1 ? { body: text, stderr: undefined } : { body: text.slice(0, at), stderr: text.slice(at + stderrMarker.length, -1) }
}

const cliKindOf = (agent: string): AccountKind | undefined => Object.entries(defaultAgents).find(([id]) => id === agent)?.[1]

const accountRefusal = (
  model: string,
  kind: string,
  error: {
    readonly _tag: string
    readonly message?: string | undefined
    readonly hint?: string | undefined
    readonly skipped?: ReadonlyArray<{ readonly account: string; readonly reason: string }> | undefined
  },
) => {
  const detail =
    typeof error.message === 'string' && error.message !== ''
      ? error.message
      : error._tag === 'NoAccountAvailable' && error.skipped !== undefined
        ? `no usable ${kind} account${error.skipped.length === 0 ? '' : `: ${error.skipped.map(entry => `${entry.account} (${entry.reason})`).join('; ')}`}`
        : error._tag
  const hint = typeof error.hint === 'string' && error.hint !== '' ? error.hint : modelHint

  return new ThreadTitleUnavailable({ message: `${missingModel(model)}: ${detail}`, hint })
}

const titleAccount = Effect.fn('title cli account')(function* (kernel: KernelShape, agent: string, route: TitleRoute) {
  if (route.account !== null) return route.account
  const kind = cliKindOf(agent)
  if (kind === undefined || Option.isNone(yield* Effect.option(kernel.operation(accountsSelect.id)))) return null

  return yield* kernel.invoke(accountsSelect, { kind, model: route.model }).pipe(
    Effect.map(selection => selection.account.id),
    Effect.catch(error => Effect.fail(accountRefusal(route.model, kind, error))),
  )
})

const externalRuntimeOf = Effect.fn('title external runtime')(function* (kernel: KernelShape, model: string) {
  if (Option.isNone(yield* Effect.option(kernel.operation(agentsList.id)))) return undefined
  const agents = yield* kernel.invoke(agentsList, {}).pipe(Effect.orElseSucceed(() => []))

  return agents.find(agent => agent.external === true && model.startsWith(`${agent.id}/`))
})

const accountOf = (kernel: KernelShape, route: TitleRoute) =>
  route.account !== null
    ? Effect.succeed(route.account)
    : kernel.invoke(modelsAccount, { provider: providerOf(route.model), model: route.model }).pipe(Effect.map(account => account?.id))

const invokeApi = Effect.fn('title invoke api')(function* (kernel: KernelShape, route: TitleRoute, account: string | undefined, request: TitleRequest) {
  const collected = yield* kernel
    .stream(modelsInvoke, {
      model: route.model,
      ...(account === undefined ? {} : { account }),
      ...(route.effort === null ? {} : { reasoningEffort: route.effort }),
      system: request.system,
      messages: [{ role: 'user', content: request.prompt }],
      maxOutputTokens: maxOutputTokensOf(route, request),
    })
    .pipe(Stream.provideService(ModelOneAttempt, true), Stream.runCollect, Effect.timeoutOption(Duration.seconds(callLimitSeconds)))
  if (Option.isNone(collected))
    return yield* new ThreadTitleUnavailable({
      message: timedOut(route.model),
      hint: 'Retry once, or pick another title model in Settings › Plugins › Generated titles.',
    })
  const parts = collected.value
  const text = parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')
  const finish = parts.find(part => part._tag === 'Finish')
  if (finish === undefined)
    return yield* new ThreadTitleRefused({
      answer: text.slice(0, 200),
      message: `the title model ${route.model} answered no title`,
      hint: 'Retry once; if it happens again, name another model in Settings › Plugins › Generated titles.',
    })

  return { text, model: finish.model, costMicros: finish.costMicros } satisfies TitleAnswer
})

const invokeCli = (kernel: KernelShape, agent: string, route: TitleRoute, request: TitleRequest) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
      const path = yield* Effect.serviceOption(Path.Path)
      if (Option.isNone(fs) || Option.isNone(path))
        return yield* new ThreadTitleUnavailable({
          message: missingModel(route.model),
          hint: 'Run the title turn on a machine with a filesystem, or pick another title model in Settings › Plugins › Generated titles.',
        })
      const account = yield* titleAccount(kernel, agent, route)
      const folder = yield* throwawayFolder({ fs: fs.value, path: path.value, scratchRoot: undefined, prefix: 'thread-title-' })
      const turn = yield* accountTurn({
        kernel,
        agent,
        account,
        model: route.model,
        effort: route.effort,
        isolation: 'no-tools',
        folder,
        title: 'Thread title',
        prompt: `${request.system}\n\n${request.prompt}`,
        timeoutSeconds: callLimitSeconds,
      })
      if (turn.stopped !== null)
        return yield* new ThreadTitleUnavailable({
          message: timedOut(route.model),
          hint: 'Retry once, or pick another title model in Settings › Plugins › Generated titles.',
        })
      if (turn.state === 'waiting') {
        const until = QuotaWait.until({ state: turn.state, pendingWait: turn.pendingWait })
        if (turn.pendingWait?.key.startsWith(QuotaWait.resetKey) === true)
          return yield* new ThreadTitleUnavailable({
            message: `${missingModel(route.model)}: account limit reached${until === null ? '' : `; resets at ${new Date(until).toISOString()}`}`,
            hint: 'Choose another account or model in Settings › Plugins › Generated titles, or wait for the limit to reset.',
          })
        return yield* new ThreadTitleUnavailable({
          message: `${missingModel(route.model)}: the account must be signed in again`,
          hint: 'Sign the account in again, or choose another account or model in Settings › Plugins › Generated titles.',
        })
      }
      if (turn.state !== 'completed')
        return yield* new ThreadTitleUnavailable({
          message: `${missingModel(route.model)}: ${cliFailureDetail(turn.reason, turn.state)}`,
          hint: modelHint,
        })

      return { text: turn.reply, model: route.model, costMicros: turn.usage.costMicros } satisfies TitleAnswer
    }),
  ).pipe(
    Effect.catchTag('AccountTurnFailed', error =>
      Effect.fail(new ThreadTitleUnavailable({ message: `${missingModel(route.model)}: ${error.message}`, hint: modelHint })),
    ),
    Effect.catchTag('PlatformError', error =>
      Effect.fail(new ThreadTitleUnavailable({ message: `${missingModel(route.model)}: ${error.message}`, hint: modelHint })),
    ),
  )

const callTitleModel = Effect.fn('title call model')(function* (kernel: KernelShape, route: TitleRoute, request: TitleRequest) {
  const external = yield* externalRuntimeOf(kernel, route.model)
  if (external !== undefined) return yield* invokeCli(kernel, external.id, route, request)
  const account = yield* accountOf(kernel, route)

  return yield* invokeApi(kernel, route, account, request)
})

/**
 * The first model of the list that names the thread, one pass and no repeat: a row that is switched off, missing, signed
 * out, at its limit, down, too slow or answering nothing usable hands over to the next one, and the whole title shares
 * one time limit (`callLimitSeconds`), so a list of four slow models does not hold a thread for four minutes. When none
 * answers, one line names what stopped each. `read` turns an answer into a title, `''` when it holds none.
 */
export const callTitleModels = Effect.fn('title call models')(function* (
  kernel: KernelShape,
  routes: ReadonlyArray<TitleRoute>,
  request: TitleRequest,
  read: (text: string) => string,
) {
  /** Why each model of the list stopped, by its id: the last line names every one of them. */
  const stopped = new Map<string, string>()
  /** The one model's own failure, raised as it came: a single-model installation reads what it always read. */
  let failure: TitleUnavailable | undefined
  let refusal: { readonly answer: string; readonly model: string } | undefined
  const attempt = Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each fallback may receive the messages only after its predecessor fails.
    for (const route of routes) {
      if (route.enabled === false) {
        stopped.set(route.model, 'switched off')
        continue
      }
      const outcome = yield* Effect.result(callTitleModel(kernel, route, request))
      if (outcome._tag === 'Failure') {
        failure = outcome.failure
        stopped.set(route.model, reasonLine(outcome.failure.message))
        continue
      }
      const title = read(outcome.success.text)
      if (title === '') {
        refusal = { answer: outcome.success.text.slice(0, 200), model: outcome.success.model }
        stopped.set(route.model, 'answered no title')
        continue
      }

      return { answer: outcome.success, title } as const
    }

    return undefined
  }).pipe(Effect.timeoutOption(Duration.seconds(callLimitSeconds)))

  const outcome = yield* attempt
  if (Option.isSome(outcome) && outcome.value !== undefined) return outcome.value
  // One model reports its own failure, as it always did; a list is one line naming what stopped each.
  if (routes.length === 1) {
    if (failure !== undefined) return yield* failure
    if (refusal !== undefined)
      return yield* new ThreadTitleRefused({
        answer: refusal.answer,
        message: `the title model ${refusal.model} answered no title`,
        hint: 'Retry once; if it happens again, add a fallback in Settings › Plugins › Generated titles.',
      })
  }
  const tried = routes.length === 0 ? 'no model is in the list' : routes.map(route => `${route.model} (${stopped.get(route.model) ?? 'not tried'})`).join(', ')
  const ended = Option.isNone(outcome) ? `no title model answered within ${callLimitSeconds} seconds` : 'no title model could name this thread'

  return yield* new ThreadTitleUnavailable({ message: clipped(`${ended}: ${tried}`, 400), hint: modelHint })
})
