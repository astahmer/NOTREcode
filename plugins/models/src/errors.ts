import { Duration, Match, Redacted, Result } from 'effect'
import { AiError } from 'effect/ai'
import { Headers } from 'effect/http'
import { ModelError, type ModelErrorReason } from './contracts.ts'

interface Target {
  readonly model: string
  readonly provider: string
  /** Resolved credentials of this call: any occurrence in a provider message is replaced before it leaves the plugin. */
  readonly secrets: ReadonlyArray<Redacted.Redacted<string>>
  /** The wall clock at the failure, so an absolute `retry-after` date becomes a delay. */
  readonly now: number
}

export const scrub = (text: string, secrets: ReadonlyArray<Redacted.Redacted<string>>): string =>
  secrets.reduce((current, secret) => {
    const value = Redacted.value(secret)
    return value.length === 0 ? current : current.replaceAll(value, '<redacted>')
  }, text)

const statusOf = (reason: AiError.AiErrorReason): number | undefined => ('http' in reason ? reason.http?.response?.status : undefined)

/** The header value a provider's `HttpContext` carries, whether it was decoded as text or redacted. */
const headerOf = (reason: AiError.AiErrorReason, name: string): string | undefined => {
  const headers = 'http' in reason ? reason.http?.response?.headers : undefined
  const raw = headers?.[name]
  return raw === undefined ? undefined : typeof raw === 'string' ? raw : Redacted.value(raw)
}

/** A delay a caller can wait, or `undefined`: an infinite or `NaN` one is a broken header, not a wait. */
const millisOf = (duration: Duration.Duration): number | undefined => {
  const millis = Math.round(Duration.toMillis(duration))
  return Number.isFinite(millis) ? Math.max(0, millis) : undefined
}

/** A provider-side failure: the gateway or the provider itself, not the request. */
const isServerStatus = (status: number | undefined): status is number => status !== undefined && status >= 500 && status <= 599

/**
 * A Schema error's message is a type expression (`Expected { readonly "~effect/ai/Response/Part"?: …}`), not a
 * sentence: paste it only when it already reads as words.
 */
const causeInWords = (text: string): string | undefined => {
  const [first] = text.split('\n')
  const line = first?.trim() ?? ''
  if (line === '' || /[{}]|"|\breadonly\b|\?:/u.test(line)) return undefined
  return line.length <= 160 ? line : `${line.slice(0, 157)}…`
}

/**
 * What the provider asked to wait. A `RateLimitError` already carries the parsed delay; every server failure (a 5xx,
 * including the 502 an HTML gateway page arrives as) keeps the raw header on its HTTP context, so it is parsed here
 * against the failure instant. A malformed or non-finite value is treated as absent, as the provider SDKs do.
 */
const retryAfterOf = (reason: AiError.AiErrorReason, target: Target): number | undefined => {
  if (reason._tag === 'RateLimitError') return reason.retryAfter === undefined ? undefined : millisOf(reason.retryAfter)
  if (reason._tag !== 'InternalProviderError') return undefined
  if (!isServerStatus(statusOf(reason))) return undefined
  const raw = headerOf(reason, 'retry-after')
  if (raw === undefined) return undefined
  const parsed = Headers.parseRetryAfter(raw)
  return Result.isSuccess(parsed) ? millisOf(Headers.retryAfterDelay(parsed.success, target.now)) : undefined
}

interface Classified {
  readonly kind: ModelErrorReason
  readonly message: string
  readonly hint: string
}

type OutputFailure = Extract<
  AiError.AiErrorReason,
  { readonly _tag: 'InvalidOutputError' | 'InvalidResponseError' | 'ToolNotFoundError' | 'ToolParameterValidationError' }
>

/** Never paste the Schema error: it is a type expression the model's user cannot act on. */
const outputSuffix = (reason: OutputFailure): string => {
  const description = 'description' in reason && typeof reason.description === 'string' ? reason.description : ''
  const detail = causeInWords(description)
  return detail === undefined ? '' : ` (${detail})`
}

/** Provider wording for a prompt that outgrows the model's context window (Anthropic, OpenAI, DeepSeek…). */
const contextLengthPattern =
  /prompt is too long|input is too long|context[ _-]?length|maximum context|too many tokens|reduce the length|exceeds? (?:the )?(?:model'?s? )?context/i

/**
 * Provider wording for spent credit. Mistral answers 402, or 429 with these words, and the OpenAI-compatible SDK reads
 * both as something else, so routing kept sending turns to an account whose API credit was gone.
 */
const spentPattern = /quota|credit|billing|payment|spending limit|insufficient[ _-]?(?:funds|balance)/i

const isSpent = (reason: AiError.AiErrorReason) => {
  const status = statusOf(reason)
  if (status === 402) return true
  const body = 'http' in reason ? (reason.http?.body ?? '') : ''
  const description = 'description' in reason ? (reason.description ?? '') : ''

  return status === 429 && spentPattern.test(`${body} ${description}`)
}

const classify = (reason: AiError.AiErrorReason, target: Target): Classified => {
  const fallbackHint = `press Add fallback in the model picker to name the model that runs when ${target.model} cannot`
  const quotaExhausted = (): Classified => ({
    kind: 'quota',
    message: `${target.provider} quota is exhausted`,
    // Never credits: a spent plan is waited out or left for another account, and paying more is a person's own idea.
    hint: `Switch the account, or ${fallbackHint}.`,
  })
  if (isSpent(reason)) return quotaExhausted()
  return Match.value(reason).pipe(
    Match.tag('RateLimitError', (): Classified => ({
      kind: 'rate-limited',
      message: `${target.provider} rate-limited the request`,
      hint: `Retry later or ${fallbackHint}.`,
    })),
    Match.tag('InternalProviderError', (internal): Classified => {
      const status = statusOf(internal)
      // A 5xx body is not ours to repeat: a gateway answers with an HTML page, a proxy with its own markup. Say what the
      // status means and stop there. Any other status here is the provider's own error object, which a person can read.
      if (isServerStatus(status)) {
        return status === 503 || status === 529
          ? { kind: 'overloaded', message: `${target.provider} is overloaded (${status})`, hint: `Retry or ${fallbackHint}.` }
          : { kind: 'server', message: `${target.provider} failed (${status}: temporary server failure)`, hint: `Retry or ${fallbackHint}.` }
      }
      const overloaded = /overload/i.test(internal.description)
      return {
        kind: overloaded ? 'overloaded' : 'server',
        message: `${target.provider} failed (${status ?? 'no status'}: ${internal.description})`,
        hint: `Retry or ${fallbackHint}.`,
      }
    }),
    Match.tag('NetworkError', (network): Classified => ({
      kind: 'network',
      message: `could not reach ${target.provider} (${network.reason})`,
      hint: `Check the account baseUrl and the network, or ${fallbackHint}.`,
    })),
    Match.tag('AuthenticationError', (authentication): Classified => ({
      kind: 'auth',
      message: `${target.provider} rejected the credentials (${authentication.kind})`,
      hint: `Check the secret the ${target.provider} account references in models.accounts.`,
    })),
    Match.tag('QuotaExhaustedError', quotaExhausted),
    Match.tag('ContentPolicyError', (policy): Classified => ({
      kind: 'content-policy',
      message: `${target.provider} refused the content: ${policy.description}`,
      hint: 'Rephrase the request.',
    })),
    Match.tag('InvalidRequestError', (invalid): Classified => {
      const description = invalid.description ?? 'no description'
      if (contextLengthPattern.test(description))
        return {
          kind: 'context-length',
          message: `${target.model} rejected the prompt as too long: ${description}`,
          hint: 'The prompt is past the model context window. Let the turn compact it; if it repeats, switch to a model with a larger context window.',
        }
      return {
        kind: 'invalid-request',
        message: `${target.provider} rejected the request${invalid.parameter ? ` (parameter ${invalid.parameter})` : ''}: ${description}`,
        hint: 'Check the model id and request options.',
      }
    }),
    Match.tag('ToolNotFoundError', (missing): Classified => ({
      kind: 'invalid-output',
      message: `${target.model} asked for a tool this turn did not offer: ${missing.toolName}`,
      hint: 'Retry the turn, or enable the tool the model asked for.',
    })),
    Match.tag('ToolParameterValidationError', (unreadable): Classified => ({
      kind: 'invalid-output',
      message: `${target.model} called ${unreadable.toolName} with arguments it could not read${outputSuffix(unreadable)}`,
      hint: 'Retry the turn; if it repeats, check that the tool definition and the model agree on its parameters.',
    })),
    Match.tag('InvalidResponseError', (response): Classified => ({
      kind: 'invalid-output',
      message: `${target.provider} answered in a shape this version cannot read${outputSuffix(response)}`,
      hint: `Retry the turn; if it repeats, run \`notre upgrade\` so the provider package and the CLI agree.`,
    })),
    Match.tag('InvalidOutputError', (output): Classified => ({
      kind: 'invalid-output',
      message: `${target.model} produced output that does not match the request${outputSuffix(output)}`,
      hint: 'Retry the turn: model output varies; if it keeps failing, the request schema and the model disagree.',
    })),
    Match.orElse((other): Classified => ({
      kind: 'unknown',
      message: `${target.provider} failed: ${other.message}`,
      hint: `Retry the turn; if it keeps failing, ${fallbackHint}.`,
    })),
  )
}

export const fromAiError = (error: AiError.AiError, target: Target): ModelError => {
  const classified = classify(error.reason, target)
  const status = statusOf(error.reason)
  const retryAfterMillis = retryAfterOf(error.reason, target)
  const fields = {
    model: target.model,
    provider: target.provider,
    reason: classified.kind,
    message: scrub(classified.message, target.secrets),
    hint: scrub(classified.hint, target.secrets),
  }
  const withStatus = status === undefined ? fields : { ...fields, status }
  return new ModelError(retryAfterMillis === undefined ? withStatus : { ...withStatus, retryAfterMillis })
}
