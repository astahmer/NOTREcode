import { HostUrl } from '@notrecode/federation/contracts'
import { Schema } from 'effect'
import { DiscoveredKind } from './contracts.ts'

/**
 * `plugins.builtin.federation-discovery.config` (`federation-discovery.*` keys). Defaults are off: no kind may be published and no peer is
 * asked until the installation says so.
 */
export const DiscoverySettings = Schema.Struct({
  /** The kinds this installation may publish. Default []: nothing is published by default. */
  publish: Schema.optionalKey(Schema.Array(DiscoveredKind)).annotate({
    description: 'The kinds this installation may publish. Default []: nothing is published by default.',
  }),
  /** Peer installation urls `discovery.search` asks by default. Default []. */
  peers: Schema.optionalKey(Schema.Array(HostUrl)).annotate({ description: 'Other installation urls `discovery.search` asks by default. Default [].' }),
  /** TTL of a published entry when `discovery.publish` names none. Default 86400 (one day). */
  ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31_536_000 }))).annotate({
    description: 'TTL of a published entry when `discovery.publish` names none. Default 86400 (one day).',
  }),
  /** Longest TTL a publish may name; a longer one is clamped. Default 2592000 (30 days). */
  maxTtlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31_536_000 }))).annotate({
    description: 'Longest TTL a publish may name; a longer one is clamped. Default 2592000 (30 days).',
  }),
  /** Entries this installation keeps before publish refuses. Default 500. */
  maxEntries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({
    description: 'Entries this installation keeps before publish refuses. Default 500.',
  }),
  /** How long one peer answer may take before that source is reported as timed out. Default 5000. */
  peerTimeoutMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 60_000 }))).annotate({
    description: 'How long one answer from another installation may take before that source is reported as timed out. Default 5000.',
  }),
})

export type DiscoveryOptions = typeof DiscoverySettings.Type

export interface ResolvedDiscoverySettings {
  readonly publish: ReadonlySet<string>
  readonly peers: ReadonlyArray<string>
  readonly ttlSeconds: number
  readonly maxTtlSeconds: number
  readonly maxEntries: number
  readonly peerTimeoutMillis: number
}

export const resolveDiscoverySettings = (options: DiscoveryOptions): ResolvedDiscoverySettings => ({
  publish: new Set(options.publish ?? []),
  peers: options.peers ?? [],
  ttlSeconds: options.ttlSeconds ?? 86_400,
  maxTtlSeconds: options.maxTtlSeconds ?? 2_592_000,
  maxEntries: options.maxEntries ?? 500,
  peerTimeoutMillis: options.peerTimeoutMillis ?? 5_000,
})
