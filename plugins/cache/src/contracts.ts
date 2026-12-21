import { defineOperation } from '@notrecode/kernel/operation'
import { cacheKeyPattern } from '@notrecode/runtime-contracts/cache-key'
import { Schema } from 'effect'

/**
 * The fleet coordinator's half of the remote result cache: `cache.get` and `cache.put`, so a machine on the tailnet with
 * no R2 credentials still reads and writes the same entries as the Worker does. The wire API stays Turborepo's
 * `/v8/artifacts/:hash` (the server profile mounts it beside the transport), and an entry is the prototype's JSON
 * document (`tooling/cache/store.ts`'s `Entry`) exactly as written: this plugin is a store, not a second protocol.
 */

/** Entries one installation keeps by default; the oldest is evicted past this. */
export const defaultMaxEntries = 20_000

/** Characters one entry may hold: a verdict plus the tail of a log, never an artifact. */
export const maxEntryCharacters = 512 * 1024

const cacheKey = Schema.String.check(
  Schema.isPattern(cacheKeyPattern, { message: 'a cache key is a hash or a task name: letters, digits, dot, dash and underscore' }),
)

/** The entry document exactly as the writer sent it: the signature covers these bytes, so a store never re-encodes them. */
const entryBody = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxEntryCharacters))

export class CacheInputInvalid extends Schema.TaggedError<CacheInputInvalid>()('CacheInputInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class CacheStorageFailure extends Schema.TaggedError<CacheStorageFailure>()('CacheStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One stored entry: the body as written, when it arrived, and whether a trusted key signed it as the writer claimed. */
export const CacheEntry = Schema.Struct({
  key: Schema.String,
  body: entryBody,
  /** Epoch milliseconds the entry was stored, so the sweep evicts the oldest. */
  storedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type CacheEntry = typeof CacheEntry.Type

export const CacheStats = Schema.Struct({
  entries: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  characters: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  oldest: Schema.NullOr(Schema.String),
  newest: Schema.NullOr(Schema.String),
  maxEntries: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type CacheStats = typeof CacheStats.Type

export const cacheGet = defineOperation({
  id: 'cache.get',
  kind: 'query',
  description: 'Read one shared result-cache entry by key: the JSON a machine stored for exactly these inputs, or null for a miss. Read-only.',
  input: Schema.Struct({ key: cacheKey }),
  output: Schema.NullOr(CacheEntry),
  error: CacheStorageFailure,
})

export const cachePut = defineOperation({
  id: 'cache.put',
  kind: 'mutation',
  description:
    'Store one shared result-cache entry, keyed by the hash of the inputs whose run passed. Runs only when the user asked or a land needs its gates proven: a caller that already earned the pass stores it. A failure is never stored. Returns the stored entry.',
  input: Schema.Struct({ key: cacheKey, body: entryBody }),
  output: CacheEntry,
  error: Schema.Union([CacheInputInvalid, CacheStorageFailure]),
})

export const cacheDelete = defineOperation({
  id: 'cache.delete',
  kind: 'mutation',
  description:
    'Forget one shared result-cache entry, for a key whose verdict the writer proved wrong (a wrong hit from an undeclared input). Runs only when the user asked. Irreversible within the cache: the pass is earned again by a fresh run.',
  input: Schema.Struct({ key: cacheKey, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: CacheStorageFailure,
})

export const cacheStats = defineOperation({
  id: 'cache.stats',
  kind: 'query',
  description: 'How many entries the shared cache holds, how many characters, the oldest and newest key, and the eviction bound. Read-only.',
  input: Schema.Struct({}),
  output: CacheStats,
  error: CacheStorageFailure,
})
