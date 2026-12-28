import { type ModelError } from '@notrecode/models/contracts'
import { AiError } from 'effect/ai'
import { planLimitLink } from './shared.ts'
import { type FailureBody } from './wire.ts'

/** The mapping of one failed turn or list read: what the caller's stream fails with and what the user reads. */
export interface TurnFailure {
  /** The Effect AI reason the stream fails with (the shape `fromAiError` would read). */
  readonly reason: AiError.AiErrorReason
  /** The model-level reason `models.invoke` reports; fallback and retry follow it. */
  readonly modelReason: ModelError['reason']
  readonly message: string
  readonly hint: string
  /** Whether this provider retries the same turn itself (inside its own tries, before the caller sees a failure). */
  readonly retry: boolean
  /** How many tries in all when `retry` is true; one otherwise. */
  readonly maxTries: number
}

/**
 * The failures one provider made, by the Effect AI error each stream fails with. The map lives in the provider instance
 * (created by `makePlanProvider`), so no module keeps state. Other errors read as `undefined` and keep the shared mapping.
 */
export class FailureBook {
  private readonly known = new WeakMap<AiError.AiError, TurnFailure>()

  /** The Effect AI error for a plugin failure; `read` gets the message and reason back from the same object. */
  wrap(failure: TurnFailure): AiError.AiError {
    const error = AiError.make({ module: 'ChatGptPlan', method: 'responses', reason: failure.reason })
    this.known.set(error, failure)
    return error
  }

  /** The failure this plugin made for an error, or `undefined` for an error another source made. */
  read(error: AiError.AiError): TurnFailure | undefined {
    return this.known.get(error)
  }
}

const limitFailure = (): TurnFailure => ({
  reason: new AiError.InvalidRequestError({ description: 'the ChatGPT plan usage limit for this app is reached' }),
  // Not `quota`: fallback would move on to another provider the user did not ask for. Not retried: the route gives no reset time.
  modelReason: 'invalid-request',
  message: `Your ChatGPT plan's limit for this app is reached. Usage: ${planLimitLink}`,
  hint: `Check your usage at ${planLimitLink}, or choose a model from another provider to keep working.`,
  retry: false,
  maxTries: 1,
})

const refusal = (kind: 'InvalidKey' | 'InsufficientPermissions', message: string, hint: string): TurnFailure => ({
  reason: new AiError.AuthenticationError({ kind }),
  // `auth` is an account refusal: the models plugin will not send the same account again.
  modelReason: 'auth',
  message,
  hint,
  retry: false,
  maxTries: 1,
})

/** The status and the code the route names, for a message. Only a code's own shape: no text the route wrote is ever shown. */
const statusAndCode = (status: number, code: string | undefined): string =>
  [...(status === 0 ? [] : [String(status)]), ...(code !== undefined && /^[a-z0-9_]{1,64}$/u.test(code) ? [code] : [])].join(', ')

/** A limit can come with any status, or end a stream that began: such an event has a code and no status. */
const namesLimit = (code: string | undefined): boolean => code !== undefined && /limit|quota/u.test(code)

/**
 * The failures this plugin makes. Each static is one mapping; the caller wraps it with `FailureBook.wrap` before the stream
 * fails with it.
 */
export class PlanFailure {
  /** The connection failed or ended before the answer completed; the model chain may retry it. */
  static network(description: string): TurnFailure {
    return {
      reason: new AiError.NetworkError({ reason: 'TransportError', method: 'POST', url: 'chatgpt-plan', description }),
      modelReason: 'network',
      message: `Could not get the answer from the ChatGPT plan (${description}).`,
      hint: 'Check the connection and try again.',
      retry: false,
      maxTries: 1,
    }
  }

  /** An event of the answer is not JSON or has no shape this provider reads. */
  static invalidEvent(): TurnFailure {
    return {
      reason: new AiError.UnknownError({ description: 'the plan answer sent an event that is not readable' }),
      modelReason: 'invalid-output',
      message: 'The ChatGPT plan sent an answer this app cannot read.',
      hint: 'Try the turn again.',
      retry: false,
      maxTries: 1,
    }
  }

  /**
   * The answer ended early on the route's own word (`response.incomplete`). Not `network`: the connection was fine, and a
   * retry would send the same request again. `invalid-output` is neither retried nor moved on by fallback. Only the two words
   * the route names that this app may show are echoed; any other text is never echoed.
   */
  static incomplete(reason: string | undefined): TurnFailure {
    const named = reason === 'max_output_tokens' || reason === 'content_filter' ? reason : undefined
    return {
      reason: new AiError.UnknownError({ description: 'the plan answer was cut short' }),
      modelReason: 'invalid-output',
      message: `The ChatGPT plan's answer was cut short${named === undefined ? '' : ` (${named})`}.`,
      hint: 'Try the turn again, or ask for a shorter answer.',
      retry: false,
      maxTries: 1,
    }
  }

  /** No session is stored for the account: the sign-in is needed before any turn or list read. */
  static missingSession(): TurnFailure {
    return {
      reason: new AiError.AuthenticationError({ kind: 'InvalidKey' }),
      modelReason: 'missing-account',
      message: 'No ChatGPT plan session is signed in for this account.',
      hint: 'Sign in to the ChatGPT plan for this account, then try again.',
      retry: false,
      maxTries: 1,
    }
  }

  /**
   * What a failed response says, from its HTTP status and its body's fields. The body's code decides the reason; the status
   * decides it only for the codes this route does not name. A body that is not JSON arrives with no fields.
   */
  static turn(status: number, body: FailureBody): TurnFailure {
    const code = body.code
    const named = statusAndCode(status, code)

    if (code === 'subscription_sharing_usage_limit_exceeded') return limitFailure()
    if (code === 'subscription_sharing_user_not_eligible' || code === 'subscription_sharing_route_not_supported')
      return refusal(
        'InsufficientPermissions',
        'The ChatGPT plan does not allow this account to use the app.',
        'Check the account in ChatGPT settings, or use another account.',
      )
    if (code === 'subscription_sharing_invalid_user')
      return refusal('InvalidKey', 'The ChatGPT plan rejected the signed-in session.', 'Sign in to the ChatGPT plan again.')
    if (code === 'chatpass_v2_scope_not_authorized' || code === 'chatpass_v2_invalid_authorization_context')
      return refusal(
        'InsufficientPermissions',
        'The ChatGPT plan did not authorize this app for the account.',
        'Sign in to the ChatGPT plan again, or use another account.',
      )

    if (code === 'subscription_sharing_unsupported_capability') {
      const parameter = body.param
      return {
        reason: new AiError.InvalidRequestError({ description: 'the plan route does not support a requested capability', parameter }),
        modelReason: 'invalid-request',
        message: `The ChatGPT plan does not support a capability this turn asks for${parameter === undefined ? '' : ` (${parameter})`}.`,
        hint: 'Switch to a model that does not need it, or remove the tool that needs it.',
        retry: false,
        maxTries: 1,
      }
    }

    // Usage that cannot be read right now is a short outage: tried three times here, not six times by models (which
    // would retry an `overloaded` reason), and not `server` either, since the route did not fail.
    if (status === 503 && (code === 'subscription_sharing_usage_unavailable' || code === 'subscription_sharing_user_unavailable'))
      return {
        reason: new AiError.UnknownError({ description: 'the plan usage could not be read' }),
        modelReason: 'unknown',
        message: 'The ChatGPT plan could not read its usage right now.',
        hint: 'Wait a moment and try again.',
        retry: true,
        maxTries: 3,
      }

    if (status >= 300 && status < 400)
      return {
        reason: new AiError.UnknownError({ description: `redirect ${status} not followed` }),
        modelReason: 'unknown',
        message: `The ChatGPT plan answered with a redirect (${status}), and the turn was not sent to the new address.`,
        hint: 'Try again later; nothing was sent to the new address.',
        retry: false,
        maxTries: 1,
      }

    // Any other limit is final as well: repeating the turn, or moving on to another model, would work around it.
    if (status === 429 || namesLimit(code))
      return {
        reason: new AiError.InvalidRequestError({ description: 'the plan route takes no more requests now' }),
        modelReason: 'invalid-request',
        message: `The ChatGPT plan takes no more requests right now (${named}).`,
        hint: `Wait a moment, then send the message again. Your usage: ${planLimitLink}`,
        retry: false,
        maxTries: 1,
      }

    if (status >= 500)
      return {
        reason: new AiError.InternalProviderError({ description: `the plan route answered ${status}` }),
        modelReason: 'server',
        message: `The ChatGPT plan failed with status ${status}.`,
        hint: 'Wait a moment and try again.',
        retry: false,
        maxTries: 1,
      }

    if (status === 0)
      return {
        reason: new AiError.UnknownError({ description: 'the plan route ended the turn with an error' }),
        modelReason: 'unknown',
        message: `The ChatGPT plan ended the turn with an error${named === '' ? '' : ` (${named})`}.`,
        hint: 'Try the turn again; if it repeats, check the plan in ChatGPT settings.',
        retry: false,
        maxTries: 1,
      }

    return {
      reason: new AiError.InvalidRequestError({ description: `the plan route refused the turn with ${status}` }),
      modelReason: status === 401 || status === 403 ? 'auth' : 'invalid-request',
      message: `The ChatGPT plan refused the turn (${named}).`,
      hint: 'Check the account in ChatGPT settings, or switch to another model or account.',
      retry: false,
      maxTries: 1,
    }
  }
}
