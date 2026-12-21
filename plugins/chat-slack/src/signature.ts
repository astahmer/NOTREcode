import { Effect, Layer, Result } from 'effect'
import { Mac, SecureRandom } from 'effect/crypto'
import { Hex } from 'effect/encoding'

const utf8 = new TextEncoder()

/** Slack's own window: a request older than five minutes may be a replay, so it is refused even when signed. */
export const freshForSeconds = 300

/** The HMAC service on the host's WebCrypto: what `verifySlackSignature` needs, provided by the adapter. */
export const macLayer = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))

/** Why a delivery was refused: unsigned, signed too long ago, or signed with another secret. */
export type SlackSignatureVerdict = 'verified' | 'unsigned' | 'stale' | 'mismatch'

/** Names every return of `verifySlackSignature` as a verdict, so its type stays the union instead of each literal. */
const verdict = (value: SlackSignatureVerdict) => value

/**
 * Slack's request signing (https://api.slack.com/authentication/verifying-requests-from-slack): `v0=` and the hex
 * HMAC-SHA256 of `v0:<timestamp>:<raw body>` under the app's signing secret, sent as `X-Slack-Signature` beside
 * `X-Slack-Request-Timestamp`. The tag is checked in constant time and the timestamp within five minutes of `now`, so a
 * captured delivery cannot be replayed later. Headers are read lower-cased.
 */
export const verifySlackSignature = Effect.fn('slack signature verify')(function* (input: {
  readonly signingSecret: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  readonly nowMs: number
}) {
  const timestamp = input.headers['x-slack-request-timestamp']
  const given = input.headers['x-slack-signature']
  if (timestamp === undefined || given === undefined || !/^\d{1,12}$/u.test(timestamp) || !given.startsWith('v0=')) return verdict('unsigned')
  if (Math.abs(input.nowMs / 1_000 - Number(timestamp)) > freshForSeconds) return verdict('stale')
  const tag = Hex.decode(given.slice(3))
  if (Result.isFailure(tag)) return verdict('mismatch')
  const expected = yield* signSlack({ signingSecret: input.signingSecret, timestamp, body: input.body })

  return verdict(tag.success.length === expected.length && Mac.timingSafeEqual(tag.success, expected) ? 'verified' : 'mismatch')
})

/** The raw HMAC Slack sends hex-encoded: what a fake Slack signs its deliveries with, and what a delivery is checked against. */
export const signSlack = Effect.fn('slack signature sign')(function* (input: {
  readonly signingSecret: string
  readonly timestamp: string
  readonly body: string
}) {
  const mac = yield* Mac.Mac
  const key = yield* Mac.key(Mac.hmacSha256, utf8.encode(input.signingSecret))
  return yield* mac.sign(key, utf8.encode(`v0:${input.timestamp}:${input.body}`))
})

/** The `X-Slack-Signature` value for one delivery, as Slack sends it. */
export const slackSignatureHeader = (input: { readonly signingSecret: string; readonly timestamp: string; readonly body: string }) =>
  Effect.map(signSlack(input), tag => `v0=${Hex.encode(tag)}`)
