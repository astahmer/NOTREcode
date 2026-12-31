import { KeyIdentities } from '@notrecode/runtime-contracts/key-identity'
import { loadInstallationIdentity } from '@notrecode/federation/installation-identity'
import { allowPeerOperations, peersAsk } from '@notrecode/federation/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Clock, Duration, Effect, Layer, Option, Schema } from 'effect'
import { SecureRandom, Signature } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import {
  type DiscoveredKind,
  type DiscoveryEntry,
  DiscoveryEntryNotFound,
  DiscoveryFailure,
  DiscoveryRefused,
  type EntryView,
  PeerAnswer as PeerAnswerSchema,
  type SearchSource,
  type SignedDiscoveryRevocation,
  type SignedEntry,
  discoveryList,
  discoveryPeerSearch,
  discoveryPublish,
  discoveryRevoke,
  discoverySearch,
  operations,
} from './contracts.ts'
import { type DiscoveryOptions, resolveDiscoverySettings } from './settings.ts'
import { makeDiscoveryStore, migrateDiscovery } from './store.ts'
import { verifySignedEntry, verifySignedRevocation } from './verify.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const cryptoLayer = KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provideMerge(SecureRandom.layerWebCrypto))

const readFailure = (what: string) => (error: { readonly _tag: string; readonly message?: string; readonly hint?: string }) =>
  new DiscoveryFailure({
    message: `${what} failed: ${error._tag}${typeof error.message === 'string' ? `: ${error.message}` : ''}`,
    hint: typeof error.hint === 'string' ? error.hint : 'Retry; if it keeps failing, check the installation’s data folder and its federation settings.',
  })

const publishOff = (kind: DiscoveredKind) =>
  new DiscoveryRefused({
    reason: 'publishOff',
    message: `nothing is published for ${kind}s on this installation`,
    hint: `Nothing is published by default. Allow this kind with \`notre config set federation-discovery.publish '["${kind}"]'\`, then publish again.`,
  })

const wordsOf = (query: string | undefined) =>
  (query ?? '')
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word.length > 0)

const matches = (entry: DiscoveryEntry, words: ReadonlyArray<string>) => {
  if (words.length === 0) return true
  const haystack = [entry.kind, entry.name, entry.description, entry.ref, ...entry.tags, ...entry.operations].join(' ').toLowerCase()
  return words.every(word => haystack.includes(word))
}

/** One peer's verified answer, or the reason it contributed nothing. */
interface PeerAskResult {
  readonly source: SearchSource
  readonly entries: ReadonlyArray<SignedEntry>
}

/** The fields a peer search sends; omitted when absent so a peer with an older contract still decodes it. */
type PeerSearchInput = Record<string, Schema.Json>

/**
 * Public discovery: an installation opts in per kind, publishes entries it signs with its installation key, and searches
 * its own entries plus the peers in `federation-discovery.peers`. Every entry and revocation from any source is verified here before
 * it is shown, so relaying one is safe and forging one is not. Off by default; nothing is published without config.
 */
export const makeDiscoveryPlugin = (options: DiscoveryOptions = {}) =>
  definePlugin({
    id: 'federation-discovery',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrateDiscovery
      const store = makeDiscoveryStore({ sql })
      const identity = yield* loadInstallationIdentity.pipe(Effect.provide(cryptoLayer))
      const keys = yield* KeyIdentities.pipe(Effect.provide(cryptoLayer))
      const settings = resolveDiscoverySettings(options)
      const now = Clock.currentTimeMillis

      const view = (signed: SignedEntry, verified: boolean, revokedAt: number | null, source: string): EntryView => ({
        entry: signed.entry,
        signature: signed.signature,
        verified,
        revokedAt,
        source,
      })

      /** The local index, pruned: rows past their TTL are gone, and the caller learns how many went. */
      const localRows = () =>
        Effect.gen(function* () {
          const at = yield* now
          const expired = yield* store.pruneExpired(at).pipe(Effect.mapError(readFailure('pruning the discovery index')))
          const rows = yield* store.entries().pipe(Effect.mapError(readFailure('reading the discovery index')))
          const views = yield* Effect.forEach(rows, row =>
            Effect.gen(function* () {
              const verified = yield* verifySignedEntry(row, { identities: keys, now: at })
              const revokedAt = yield* store.revokedAt(row.entry.id).pipe(Effect.mapError(readFailure('reading a revocation')))

              return view(row, Option.isSome(verified), Option.getOrNull(revokedAt), 'local')
            }),
          )

          return { views, expired, at }
        })

      const localSearch = (filter: { readonly query?: string | undefined; readonly kinds?: ReadonlyArray<DiscoveredKind> | undefined }) =>
        Effect.gen(function* () {
          const { views, expired, at } = yield* localRows()

          const words = wordsOf(filter.query)
          const entries = views.filter(
            entry =>
              entry.verified &&
              entry.revokedAt === null &&
              entry.entry.expiresAt > at &&
              (filter.kinds === undefined || filter.kinds.includes(entry.entry.kind)) &&
              matches(entry.entry, words),
          )
          return { entries, expired }
        })

      /** One peer's answer, verified locally; a failure is reported as this source's error, never as a fatal search. */
      const peerSource = (ask: { readonly url: string; readonly query: string | undefined; readonly kinds: ReadonlyArray<DiscoveredKind> | undefined }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const at = yield* now
          const input: PeerSearchInput = {}
          if (ask.query !== undefined) input.query = ask.query
          if (ask.kinds !== undefined) input.kinds = ask.kinds
          const answer = yield* kernel
            .invoke(peersAsk, { url: ask.url, operation: discoveryPeerSearch.id, input })
            .pipe(Effect.timeoutOption(Duration.millis(settings.peerTimeoutMillis)), Effect.option)
          const failed = (error: string): PeerAskResult => ({ source: { url: ask.url, installation: null, entries: 0, rejected: 0, error }, entries: [] })
          if (Option.isNone(answer)) return failed('no answer (unreachable, older installation, or not a discovery other installation)')
          if (Option.isNone(answer.value)) return failed('the other installation refused; it may not have discovery enabled')
          const decoded = Schema.decodeUnknownOption(PeerAnswerSchema)(answer.value.value)
          if (Option.isNone(decoded)) return failed('the answer is not a discovery answer this version can read; update the other installation')
          const peer = decoded.value
          const verified = yield* Effect.forEach(peer.entries, entry => verifySignedEntry(entry, { identities: keys, now: at }))
          const revocations = yield* Effect.forEach(peer.revocations, revocation =>
            Effect.map(verifySignedRevocation(revocation, { identities: keys, now: at }), Option.getOrNull),
          )

          const revoked = new Map<string, string>()
          for (const revocation of revocations) if (revocation !== null) revoked.set(revocation.revocation.entry, revocation.revocation.publisher)
          const words = wordsOf(ask.query)
          const usable = peer.entries.filter((entry, index) => {
            const signed = verified[index]
            if (signed === undefined || Option.isNone(signed)) return false
            if (revoked.get(entry.entry.id) === entry.entry.publisher) return false
            if (entry.entry.expiresAt <= at) return false
            if (ask.kinds !== undefined && !ask.kinds.includes(entry.entry.kind)) return false
            return matches(entry.entry, words)
          })
          return {
            source: {
              url: ask.url,
              installation: peer.installation,
              entries: usable.length,
              rejected: peer.entries.length - usable.length,
              error: null,
            } satisfies SearchSource,
            entries: usable,
          }
        })

      const publish = (input: typeof discoveryPublish.input.Type) =>
        Effect.gen(function* () {
          const kind = input.kind
          if (!settings.publish.has(kind)) return yield* publishOff(kind)
          const current = yield* now
          yield* store.pruneExpired(current).pipe(Effect.mapError(readFailure('pruning the discovery index')), Effect.ignore)
          const count = yield* store.counts(current).pipe(Effect.mapError(readFailure('counting the discovery index')))
          if (count >= settings.maxEntries)
            return yield* new DiscoveryRefused({
              reason: 'indexFull',
              message: `this installation already publishes ${count} entries (federation-discovery.maxEntries is ${settings.maxEntries})`,
              hint: 'Revoke entries you no longer offer (discovery.revoke), or raise federation-discovery.maxEntries, then publish again.',
            })
          const ttlSeconds = Math.max(1, Math.min(input.ttlSeconds ?? settings.ttlSeconds, settings.maxTtlSeconds))
          const entry = {
            id: WallClock.randomId(),
            kind: input.kind,
            name: input.name,
            description: input.description ?? '',
            ref: input.ref,
            endpoint: input.endpoint ?? null,
            operations: input.operations ?? [],
            tags: input.tags ?? [],
            publisher: identity.did,
            createdAt: current,
            expiresAt: current + ttlSeconds * 1_000,
          }
          const signed: SignedEntry = { entry, signature: yield* identity.sign(entry) }
          yield* store.save(signed).pipe(Effect.mapError(readFailure('saving the entry')))
          yield* Effect.annotateCurrentSpan({ kind: entry.kind, ttlSeconds })

          return signed
        })

      const revoke = (input: typeof discoveryRevoke.input.Type) =>
        Effect.gen(function* () {
          if (input.confirm !== true)
            return yield* new DiscoveryRefused({
              reason: 'confirm',
              message: 'a revocation stops publishing the entry everywhere it was seen',
              hint: 'Call discovery.revoke again with confirm: true (CLI --yes) to revoke it.',
            })
          const found = yield* store.byId(input.id).pipe(Effect.mapError(readFailure('reading the entry')))
          if (Option.isNone(found))
            return yield* new DiscoveryEntryNotFound({
              id: input.id,
              message: `no entry ${input.id} is published by this installation`,
              hint: 'List what is published with `notre discovery list`, then revoke one of those ids.',
            })
          if (found.value.entry.publisher !== identity.did)
            return yield* new DiscoveryRefused({
              reason: 'notPublisher',
              message: `entry ${input.id} was published by ${found.value.entry.publisher}, not this installation`,
              hint: 'Only the publishing installation can revoke an entry.',
            })
          const revocation = {
            entry: found.value.entry.id,
            publisher: identity.did,
            revokedAt: yield* now,
            reason: input.reason ?? null,
          }
          const signed: SignedDiscoveryRevocation = { revocation, signature: yield* identity.sign(revocation) }
          yield* store.saveRevocation(signed).pipe(Effect.mapError(readFailure('saving the revocation')))

          return signed
        })

      const list = (input: typeof discoveryList.input.Type) =>
        Effect.gen(function* () {
          const { views, expired } = yield* localRows()

          const entries = views
            .filter(entry => input.kind === undefined || entry.entry.kind === input.kind)
            .filter(entry => input.includeRevoked === true || entry.revokedAt === null)
            .slice(0, input.limit ?? 100)
          return { entries, expired }
        })

      const search = (input: typeof discoverySearch.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const local = yield* localSearch({ query: input.query, kinds: input.kinds })
          const urls = [...new Set([...settings.peers, ...(input.peers ?? [])])]
          if (urls.length === 0) return { entries: local.entries.slice(0, input.limit ?? 100), sources: [], rejected: 0, expired: local.expired }
          const available = yield* Effect.map(Effect.option(kernel.operation(peersAsk.id)), operation => operation._tag === 'Some')
          if (!available)
            return yield* new DiscoveryRefused({
              reason: 'federationMissing',
              message: 'searching other installations needs the federation plugin',
              hint: 'Enable federation (plugins.builtin.federation.enabled), then search again. Entries still publish and list locally.',
            })
          const asked = yield* Effect.forEach(urls, url => peerSource({ url, query: input.query, kinds: input.kinds }), { concurrency: 4 })

          const seen = new Set(local.entries.map(entry => entry.entry.id))
          const merged = [...local.entries]
          for (const answer of asked) {
            for (const entry of answer.entries) {
              if (seen.has(entry.entry.id)) continue
              seen.add(entry.entry.id)
              merged.push(view(entry, true, null, answer.source.url))
            }
          }
          const sources = asked.map(answer => answer.source)
          return {
            entries: merged.slice(0, input.limit ?? 100),
            sources,
            rejected: sources.reduce((sum, source) => sum + source.rejected, 0),
            expired: local.expired,
          }
        })

      const peerSearch = (input: typeof discoveryPeerSearch.input.Type) =>
        Effect.gen(function* () {
          const at = yield* now
          const rows = yield* store.entries().pipe(Effect.mapError(readFailure('reading the discovery index')))
          const revocations = yield* store.revocations().pipe(Effect.mapError(readFailure('reading revocations')))

          const revoked = new Set(revocations.map(revocation => revocation.revocation.entry))
          const words = wordsOf(input.query)
          const entries = rows
            .filter(row => !revoked.has(row.entry.id))
            .filter(row => row.entry.expiresAt > at)
            .filter(row => input.kinds === undefined || input.kinds.includes(row.entry.kind))
            .filter(row => matches(row.entry, words))
            .slice(0, input.limit ?? 50)
          return { installation: identity.did, entries, revocations }
        })

      return [
        contribute(discoveryPublish).impl({ name: 'publish', strength: 'default', run: publish }),
        contribute(discoveryList).impl({ name: 'local', strength: 'default', run: list }),
        contribute(discoveryRevoke).impl({ name: 'publish', strength: 'default', run: revoke }),
        contribute(discoverySearch).impl({ name: 'peers', strength: 'default', run: search }),
        contribute(discoveryPeerSearch).impl({ name: 'local', strength: 'default', run: peerSearch }),
        whenLoaded(allowPeerOperations({ name: 'discovery', entries: [{ operation: discoveryPeerSearch.id }] })),
        whenLoaded(
          exposeTools({
            name: 'discovery',
            entries: [
              {
                _tag: 'Tool',
                operation: discoveryPublish.id,
                cli: { positional: ['kind', 'name'] },
                render: {
                  _tag: 'Text',
                  lines: [
                    '{entry.kind} {entry.name} published by {entry.publisher|head:24} until {entry.expiresAt|time}',
                    { status: 'on another installation: `notre discovery search <name>` once this installation url is in its federation-discovery.peers' },
                  ],
                },
              },
              {
                _tag: 'Tool',
                operation: discoveryList.id,
                render: {
                  _tag: 'Text',
                  lines: [
                    {
                      each: 'entries',
                      lines: ['{entry.kind}\t{entry.name}\t{entry.ref}\tuntil {entry.expiresAt|time}{revokedAt|yes:\trevoked}'],
                      empty: 'nothing published; `notre discovery publish <kind> <name> --ref <id>` publishes one.',
                    },
                  ],
                },
              },
              {
                _tag: 'Tool',
                operation: discoverySearch.id,
                render: {
                  _tag: 'Text',
                  lines: [
                    { status: '{entries|count} entries' },
                    { when: '{rejected|unless:0}', lines: ['{rejected} rejected'] },
                    {
                      each: 'entries',
                      lines: ['{entry.kind}\t{entry.name}\t{entry.publisher|head:24}\t{source}\tuntil {entry.expiresAt|time}'],
                      empty: 'nothing matched.',
                    },
                    { each: 'sources', lines: ['{url}\t{installation}\t{entries}\t{error}'], empty: '' },
                  ],
                },
              },
              {
                _tag: 'Tool',
                operation: discoveryRevoke.id,
                destructive: true,
                cli: { positional: ['id'] },
                render: {
                  _tag: 'Text',
                  lines: [
                    'revoked {revocation.entry} at {revocation.revokedAt|time}',
                    { status: 'other installations drop it on their next search; publishing again creates a new entry.' },
                  ],
                },
              },
              {
                _tag: 'Internal',
                operation: discoveryPeerSearch.id,
                reason: 'served to other installations over the signed federation channel; people search with discovery.search',
              },
            ],
          }),
        ),
      ]
    }),
  })
