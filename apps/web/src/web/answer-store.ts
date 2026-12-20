import type { AnswerStore } from '@notrecode/transport/conditional-reads'
import { Effect, Option, Schema } from 'effect'

/** Outside `notrecode-shell*`, the names the service worker's activate sweeps, so a new build keeps the answers. */
export const answerCacheName = 'notrecode-answers-v1'

const StoredAnswer = Schema.Struct({ etag: Schema.String, value: Schema.Json })
const decodeStoredAnswer = Schema.decodeUnknownOption(StoredAnswer)

/**
 * The conditional reads' answers in Cache Storage, so a reload or a second tab of this origin is answered `NotModified`
 * instead of the whole catalog. `server` keeps two servers on one origin apart; the client's keys start with the
 * participant. A page without Cache Storage (an insecure origin) keeps its answers in memory only.
 */
export const cacheAnswerStore = (server: string): AnswerStore | undefined => {
  const storage = globalThis.caches
  if (storage === undefined) return undefined
  const requestOf = (key: string) => new Request(`/notrecode-answers/${encodeURIComponent(`${server}\u0000${key}`)}`)
  const open = Effect.tryPromise(() => storage.open(answerCacheName))
  return {
    get: key =>
      open.pipe(
        Effect.flatMap(cache => Effect.tryPromise(() => cache.match(requestOf(key)).then(response => response?.json()))),
        Effect.map(body => Option.getOrUndefined(decodeStoredAnswer(body))),
        Effect.orElseSucceed(() => undefined),
      ),
    put: (key, answer) =>
      open.pipe(
        Effect.flatMap(cache => Effect.tryPromise(() => cache.put(requestOf(key), Response.json({ etag: answer.etag, value: answer.value })))),
        // A full or refused store only costs the next read its bytes.
        Effect.ignore,
      ),
    clear: Effect.tryPromise(() => storage.delete(answerCacheName)).pipe(Effect.ignore),
  }
}
