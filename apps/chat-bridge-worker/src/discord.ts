import { DiscordMessagePayload, isHumanMessage } from '@notrecode/chat-discord/message'
import { Effect, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import type { BucketState, PolledMessage } from './schedule.ts'

export const discordApi = 'https://discord.com/api/v10'

/** Discord's largest history page. */
export const pageSize = 100

const decodePage = Schema.decodeUnknownEffect(Schema.Array(DiscordMessagePayload))
const RateLimited = Schema.Struct({ retry_after: Schema.Number, global: Schema.optionalKey(Schema.Boolean) })
const decodeRateLimited = Schema.decodeUnknownEffect(RateLimited)

/** One history read's outcome: a page, a rate limit to wait out, or a refusal the operator must repair. */
type PageResult =
  | { readonly _tag: 'Page'; readonly messages: ReadonlyArray<PolledMessage>; readonly bucket: BucketState }
  | { readonly _tag: 'Limited'; readonly retryAfterMs: number; readonly global: boolean }
  | { readonly _tag: 'Refused'; readonly status: number }

const header = (headers: Readonly<Record<string, string>>, name: string) => {
  const value = headers[name]
  if (value === undefined) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * `GET /channels/{place}/messages`: after the cursor (100 at most), or the latest one when there is no cursor yet. A
 * 429 is never waited out here — the alarm reschedules instead, so the object is not billed for sleeping.
 */
export const readPage = Effect.fn('chat-bridge-worker history read')(function* (input: {
  readonly api: string
  readonly token: Redacted.Redacted<string>
  readonly place: string
  readonly after: string | null
}) {
  const client = yield* HttpClient.HttpClient
  const request = HttpClientRequest.get(`${input.api}/channels/${input.place}/messages`).pipe(
    HttpClientRequest.setUrlParams(input.after === null ? { limit: '1' } : { after: input.after, limit: String(pageSize) }),
    HttpClientRequest.setHeader('authorization', `Bot ${Redacted.value(input.token)}`),
  )
  const response = yield* client.execute(request)
  if (response.status === 429) {
    const limited = yield* response.json.pipe(
      Effect.flatMap(decodeRateLimited),
      Effect.orElseSucceed(() => ({ retry_after: 1, global: false })),
    )
    const global = limited.global === true || response.headers['x-ratelimit-global'] === 'true'
    return { _tag: 'Limited', retryAfterMs: Math.ceil(limited.retry_after * 1_000), global } satisfies PageResult
  }
  if (response.status >= 400) return { _tag: 'Refused', status: response.status } satisfies PageResult
  const page = yield* response.json.pipe(Effect.flatMap(decodePage))

  const resetAfter = header(response.headers, 'x-ratelimit-reset-after')
  return {
    _tag: 'Page',
    messages: page.map(message => ({
      id: message.id,
      human: isHumanMessage(message),
      authorId: message.author.id,
      authorName: message.author.global_name ?? message.author.username,
      text: message.content,
    })),
    bucket: { remaining: header(response.headers, 'x-ratelimit-remaining'), resetAfterMs: resetAfter === null ? null : Math.ceil(resetAfter * 1_000) },
  } satisfies PageResult
})

/**
 * `POST /channels/{place}/messages` as the bot, mentions off: the one waiting line a routed server's outage shows
 * (M45, D117). The bot's own messages are skipped by the next read, so the line is never relayed back.
 */
export const postMessage = Effect.fn('chat-bridge-worker message post')(function* (input: {
  readonly api: string
  readonly token: Redacted.Redacted<string>
  readonly place: string
  readonly text: string
}) {
  const client = yield* HttpClient.HttpClient
  const response = yield* client.execute(
    HttpClientRequest.post(`${input.api}/channels/${input.place}/messages`).pipe(
      HttpClientRequest.setHeader('authorization', `Bot ${Redacted.value(input.token)}`),
      HttpClientRequest.bodyJsonUnsafe({ content: input.text.slice(0, 2_000), allowed_mentions: { parse: [] } }),
    ),
  )

  return response.status
})

interface AnswerInput {
  readonly api: string
  readonly applicationId: string
  readonly token: string
  readonly kind: 'command' | 'component'
  readonly text: string
  /** A button whose question is settled: its message is rewritten and loses its buttons, for everyone in the channel. */
  readonly update?: boolean
}

/**
 * The webhook call that answers an interaction the object acknowledged. A slash command's private placeholder is
 * edited. A button press gets a private follow-up, unless it settled the question: then `@original`, which for a
 * component is the message the button sits on, is rewritten with no components left (Discord's documented flow for a
 * `DEFERRED_UPDATE_MESSAGE` acknowledgement).
 */
export const interactionAnswer = (input: AnswerInput) => {
  const base = `${input.api}/webhooks/${input.applicationId}/${input.token}`
  const content = input.text.slice(0, 2_000)
  if (input.kind === 'component' && input.update === true)
    return { method: 'PATCH', url: `${base}/messages/@original`, body: { content, components: [], allowed_mentions: { parse: [] } } } as const
  if (input.kind === 'command') return { method: 'PATCH', url: `${base}/messages/@original`, body: { content } } as const
  return { method: 'POST', url: base, body: { content, flags: 64 } } as const
}

export const answerInteraction = Effect.fn('chat-bridge-worker interaction answer')(function* (input: AnswerInput) {
  const client = yield* HttpClient.HttpClient
  const answer = interactionAnswer(input)
  const request = (answer.method === 'PATCH' ? HttpClientRequest.patch(answer.url) : HttpClientRequest.post(answer.url)).pipe(
    HttpClientRequest.bodyJsonUnsafe(answer.body),
  )
  const response = yield* client.execute(request)

  return response.status
})
