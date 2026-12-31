import { Did, HostUrl } from '@notrecode/federation/contracts'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Public discovery over federation: an installation opts in to publish entries about what it offers (an agent, a skill, a
 * pack, a compute offer), signs each entry with its installation Ed25519 key and gives it a TTL. Other installations
 * search those entries over the signed federation channel and verify every signature themselves, so a peer can relay an
 * entry but never forge one, and the publisher can revoke it with a signed revocation.
 */

export const DiscoveredKind = Schema.Literals(['agent', 'skill', 'pack', 'compute'])
export type DiscoveredKind = typeof DiscoveredKind.Type

const Name = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120), Schema.isTrimmed())
const Text = Schema.String.check(Schema.isMaxLength(500), Schema.isTrimmed())
const Word = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64))
const Labels = Schema.Array(Word)

/** What the publisher claims about one thing it offers. Signed as-is; never carries a credential or an account. */
export const DiscoveryEntry = Schema.Struct({
  /** UUID; the handle a revocation names. */
  id: Schema.String,
  kind: DiscoveredKind,
  name: Name,
  description: Text,
  /** The local id of what is offered (an agent id, a skill id, a pack name, a compute offer id). */
  ref: Name,
  /** Where a holder reaches it, when the offer has its own address; null: reach the publisher's installation. */
  endpoint: Schema.NullOr(HostUrl),
  /** Operations a holder of this entry may call on the publisher (generated tools and commands accept them). */
  operations: Labels,
  tags: Labels,
  /** The installation that published it: the did:key its signature verifies against. */
  publisher: Did,
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
})
export type DiscoveryEntry = typeof DiscoveryEntry.Type

export const SignedEntry = Schema.Struct({ entry: DiscoveryEntry, signature: Schema.String })
export type SignedEntry = typeof SignedEntry.Type

/** A publisher withdrawing an entry it signed: other installations drop it wherever they saw it. */
const DiscoveryRevocation = Schema.Struct({
  entry: Schema.String,
  publisher: Did,
  revokedAt: Schema.Int,
  reason: Schema.NullOr(Text),
})

export const SignedDiscoveryRevocation = Schema.Struct({ revocation: DiscoveryRevocation, signature: Schema.String })
export type SignedDiscoveryRevocation = typeof SignedDiscoveryRevocation.Type

/** One verified entry as a search or a list answers it. `verified` is false only when an owner may see its own broken row. */
export const EntryView = Schema.Struct({
  entry: DiscoveryEntry,
  signature: Schema.String,
  verified: Schema.Boolean,
  /** Set when a publisher signed a revocation for this entry; such entries never appear in search results. */
  revokedAt: Schema.NullOr(Schema.Int),
  source: Schema.String,
})
export type EntryView = typeof EntryView.Type

export const SearchSource = Schema.Struct({
  url: HostUrl,
  installation: Schema.NullOr(Did),
  /** Entries that verified and matched. */
  entries: Schema.Int,
  /** Entries the peer answered with that did not verify, had expired, or were revoked. */
  rejected: Schema.Int,
  /** Why this peer contributed nothing (unreachable, older, not a discovery installation); null when it answered. */
  error: Schema.NullOr(Schema.String),
})
export type SearchSource = typeof SearchSource.Type

const SearchResult = Schema.Struct({
  entries: Schema.Array(EntryView),
  sources: Schema.Array(SearchSource),
  /** Answers from every source that did not verify (a forged or expired entry). */
  rejected: Schema.Int,
  /** Local entries past their TTL, removed from the local index. */
  expired: Schema.Int,
})

/** What a peer answers: its own signed entries and revocations. The caller verifies both; this server asserts nothing. */
export const PeerAnswer = Schema.Struct({
  installation: Did,
  entries: Schema.Array(SignedEntry),
  revocations: Schema.Array(SignedDiscoveryRevocation),
})
export type PeerAnswer = typeof PeerAnswer.Type

export class DiscoveryRefused extends Schema.TaggedError<DiscoveryRefused>()('DiscoveryRefused', {
  reason: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class DiscoveryFailure extends Schema.TaggedError<DiscoveryFailure>()('DiscoveryFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class DiscoveryEntryNotFound extends Schema.TaggedError<DiscoveryEntryNotFound>()('DiscoveryEntryNotFound', {
  id: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const ReadError = Schema.Union([DiscoveryRefused, DiscoveryFailure])
const WriteError = Schema.Union([DiscoveryRefused, DiscoveryFailure, DiscoveryEntryNotFound])

export const discoveryPublish = defineOperation({
  id: 'discovery.publish',
  kind: 'mutation',
  asksAs: 'publishes what this installation offers',
  exposure: ['default'],
  description:
    'Publish one signed entry about what this installation offers (kind agent, skill, pack or compute) with a TTL. Nothing is published by default: the kind must be listed in federation-discovery.publish first, and every entry is signed with this installation’s Ed25519 key so other installations can verify it and this installation can revoke it. Runs only when the person asked.',
  input: Schema.Struct({
    kind: DiscoveredKind,
    name: Name,
    description: Schema.optionalKey(Text),
    /** The local id of the thing offered (agent id, skill id, pack name, compute offer id). */
    ref: Name,
    endpoint: Schema.optionalKey(HostUrl),
    operations: Schema.optionalKey(Labels),
    tags: Schema.optionalKey(Labels),
    /** Default: federation-discovery.ttlSeconds in config. Clamped to federation-discovery.maxTtlSeconds. */
    ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31_536_000 }))),
  }),
  output: SignedEntry,
  error: WriteError,
})

export const discoveryList = defineOperation({
  id: 'discovery.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'The entries this installation published, with whether each signature still verifies, its revocation and its expiry. Reads only this installation’s index.',
  input: Schema.Struct({
    kind: Schema.optionalKey(DiscoveredKind),
    includeRevoked: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Struct({ entries: Schema.Array(EntryView), expired: Schema.Int }),
  error: ReadError,
})

export const discoverySearch = defineOperation({
  id: 'discovery.search',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Search this installation’s published entries and those of the other installations named in federation-discovery.peers (or `peers`), over the signed federation channel. Every answer is verified here: an entry whose publisher signature, TTL or revocation fails is dropped, never shown. Runs only when the person asked (it makes network calls).',
  input: Schema.Struct({
    /** Case-insensitive; every word must appear in the entry’s name, description, ref, kind or tags. */
    query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    kinds: Schema.optionalKey(Schema.Array(DiscoveredKind)),
    /** Extra peer urls to ask, beyond federation-discovery.peers. */
    peers: Schema.optionalKey(Schema.Array(HostUrl)),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: SearchResult,
  error: ReadError,
})

export const discoveryRevoke = defineOperation({
  id: 'discovery.revoke',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Sign and record a revocation for one entry this installation published, so other installations drop it wherever they saw it. Destructive: takes `confirm: true` (CLI --yes). Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.String,
    reason: Schema.optionalKey(Text),
    confirm: Schema.optionalKey(Schema.Literal(true)),
  }),
  output: SignedDiscoveryRevocation,
  error: WriteError,
})

/**
 * Served to peers: this installation’s own signed entries and revocations, filtered by query and kind. Resource-free and
 * reachable only through the signed federation channel (`peers.ask`); the caller verifies everything it gets back.
 */
export const discoveryPeerSearch = defineOperation({
  id: 'discovery.peerSearch',
  kind: 'query',
  description:
    'Answers another installation with this installation’s published, unexpired entries and its signed revocations, filtered by query and kind. Internal: other installations reach it through discovery.search, which verifies the answer.',
  input: Schema.Struct({
    query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    kinds: Schema.optionalKey(Schema.Array(DiscoveredKind)),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: PeerAnswer,
  error: DiscoveryFailure,
})

export const operations = [discoveryPublish, discoveryList, discoverySearch, discoveryRevoke, discoveryPeerSearch] as const
