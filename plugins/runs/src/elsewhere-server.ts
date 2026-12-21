import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import type { SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { PairedServers, type WebServer } from '@notrecode/runtime-contracts/servers'
import { Effect, Option, Redacted, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { elsewhereActiveStates, ElsewhereListedRuns, type ElsewhereProbe, type ElsewhereProbeJob } from './contracts.ts'

/** The one read a probe makes of the config store: the installation-scope document, never a project's or a thread's. */
interface InstallationDocuments {
  readonly read: (target: { readonly scope: 'installation' }) => Effect.Effect<Option.Option<{ readonly [key: string]: Schema.Json }>, unknown>
}

/**
 * The status probe `runs.elsewhere` asks a paired server or an enrolled machine for: one `runs.list` bounded to a single
 * active run, sent with the token this installation stored for that endpoint, resolved here and never handed to a
 * client. It carries no thread id and reads no title, so an installation-wide check learns whether anything runs there
 * and nothing else. The states it asks for are the runs plugin's own, the same list the answer decodes against.
 */
const statusInput = { states: elsewhereActiveStates, limit: 1 } as const

const tokenHint = 'its stored token is not set on this machine: `notre secrets list` shows which, then `notre secrets set <ALIAS>`'
const unreachableHint = 'the endpoint did not answer: check that `notre serve` is running there, then run Check now again'
const olderHint = 'that endpoint does not serve `runs.list`: update it, then run Check now again'
/** A 200 whose listing is not the answer this probe's own query asked for: a settled state, or one nothing here has. */
const unexpectedHint = 'that endpoint listed a run state this probe did not ask for: update it, then run Check now again'
const redirectHint = (repair: string) => `the endpoint answered with a redirect, and a probe never follows one: ${repair}`
const forbiddenHint = 'that token may not read runs there: grant it the runs.list read (the owner sees the missing permission), then run Check now again'
const missingHint = (peerId: string) =>
  `no endpoint is recorded for ${peerId}: record one with \`notre harness peer-enroll ${peerId} --url <ws url> --token-ref secret:ALIAS\``

/** One `POST <address>/invoke/<operation>`: the transport's own unary channel, at the address the pairing recorded. */
const endpointOf = (url: string, operation: string) => `${url.replace(/\/+$/u, '')}/invoke/${operation}`

/** A normalized endpoint: the origin a scan groups on, and the address a check dials (never a caller's). */
interface Endpoint {
  /** Scheme and host only, `ws`/`wss` mapped to `http`/`https`: the exact key a scan serializes a host on. */
  readonly origin: string
  /** The same endpoint with its path, what a check posts to. */
  readonly url: string
}

/**
 * One recorded address, normalized: `ws`/`wss` become `http`/`https`, and a userinfo, a query or a fragment is refused
 * rather than resolved — two spellings of one endpoint must group together, and a credential or a destination smuggled
 * in a URL is never one this installation dials. Only installation-scope records reach this, never a caller's or a
 * project's destination.
 */
export const normalizeEndpoint = (raw: string): { readonly ok: true; readonly endpoint: Endpoint } | { readonly ok: false; readonly reason: string } => {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return { ok: false, reason: 'is not a URL' }
  }
  const scheme = parsed.protocol === 'ws:' ? 'http:' : parsed.protocol === 'wss:' ? 'https:' : parsed.protocol
  if (!['http:', 'https:'].includes(scheme)) return { ok: false, reason: `uses ${parsed.protocol}, not http(s) or ws(s)` }
  if (parsed.username !== '' || parsed.password !== '') return { ok: false, reason: 'carries userinfo' }
  if (parsed.search !== '') return { ok: false, reason: 'carries a query' }
  if (parsed.hash !== '') return { ok: false, reason: 'carries a fragment' }
  if (parsed.hostname === '') return { ok: false, reason: 'names no host' }
  const origin = `${scheme}//${parsed.host}`
  return { ok: true, endpoint: { origin, url: `${origin}${parsed.pathname.replace(/\/+$/u, '')}` } }
}

/** What one endpoint answered. The token is the credential this installation stored, so a refusal is about that token. */
const probeEndpoint = Effect.fn('endpoint probe')(function* (options: {
  readonly endpoint: Endpoint
  readonly tokenRef: string
  readonly secrets: SecretsShape
  /** What a person runs to replace the credential, named by the surface that recorded it. */
  readonly repair: string
}): Effect.fn.Return<ElsewhereProbe, never, HttpClient.HttpClient> {
  const token = yield* options.secrets.resolve(options.tokenRef).pipe(
    Effect.mapError(() => null),
    Effect.orElseSucceed(() => null),
  )
  if (token === null) return { state: 'refused', hint: tokenHint }
  const client = yield* HttpClient.HttpClient
  const request = HttpClientRequest.post(endpointOf(options.endpoint.url, 'runs.list')).pipe(
    HttpClientRequest.setHeader('authorization', `Bearer ${Redacted.value(token)}`),
    HttpClientRequest.setHeader('accept', 'application/json'),
    HttpClientRequest.bodyJsonUnsafe(statusInput),
  )
  // `fetch` follows redirects itself by default; the probe opts into manual explicitly, so a 3xx is an answer to
  // repair and never a request to wherever it points.
  const answer = yield* client.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    Effect.flatMap(response => response.text.pipe(Effect.map(body => ({ status: response.status, body })))),
    Effect.result,
  )

  if (answer._tag === 'Failure') return { state: 'unreachable', hint: unreachableHint }
  const { status, body } = answer.success
  if (status >= 300 && status < 400) return { state: 'unknown', hint: redirectHint(options.repair) }
  if (status === 401) return { state: 'refused', hint: options.repair }
  if (status === 403) return { state: 'refused', hint: forbiddenHint }
  if (status === 404) return { state: 'unknown', hint: olderHint }
  if (status !== 200) return { state: 'unknown', hint: unreachableHint }
  // Decoded against the very states the query sent, so a state this probe never asked for is a listing it cannot read:
  // `unknown`, never a claim about that endpoint.
  const listed = Schema.decodeUnknownOption(Schema.fromJsonString(ElsewhereListedRuns))(body)
  if (Option.isNone(listed)) return { state: 'unknown', hint: unexpectedHint }
  return { state: listed.value.length === 0 ? 'idle' : 'running' }
})

/**
 * One configuration document, in the one path this probe reads: `plugins.builtin.paired-servers.config.servers`. Decoded with the
 * same contract `notre servers` writes, so a document that names anything else is no pairs at all.
 */
const SettingsDocument = Schema.Struct({
  plugins: Schema.optionalKey(
    Schema.Struct({
      builtin: Schema.optionalKey(Schema.Struct({ 'paired-servers': Schema.optionalKey(Schema.Struct({ config: Schema.optionalKey(PairedServers) })) })),
    }),
  ),
})

/**
 * The servers this installation paired, from its installation-scope document only. A project or a thread document can
 * name an address, a name or a token reference, and none of them reaches a probe: the pairs to spend a stored credential
 * on are the installation's own, written by `notre servers add`.
 */
const pairedServers = Effect.fn('paired servers')(function* (store: InstallationDocuments): Effect.fn.Return<ReadonlyArray<WebServer>> {
  const document = yield* store.read({ scope: 'installation' }).pipe(Effect.orElseSucceed(() => Option.none()))

  if (Option.isNone(document)) return []
  const decoded = Schema.decodeUnknownOption(SettingsDocument)(document.value)
  if (Option.isNone(decoded)) return []
  return decoded.value.plugins?.builtin?.['paired-servers']?.config?.servers ?? []
})

/**
 * One enrolled machine, in the fields a probe reads: `harness.peers` keeps the address and the token reference under
 * `endpoint`, and `null` there is a machine nothing is sent to. Only the owner installation may list them.
 */
const EnrolledPeer = Schema.Struct({
  peerId: Schema.String,
  endpoint: Schema.NullOr(Schema.Struct({ url: Schema.String, tokenRef: Schema.String })),
})
type EnrolledPeer = typeof EnrolledPeer.Type
const decodeEnrolledPeers = Schema.decodeUnknownEffect(Schema.Array(EnrolledPeer))

/** The machines this installation enrolled (`harness.peers`): an admin read, so a restricted caller reads none of them. */
const enrolledMachines = (kernel: KernelShape): Effect.Effect<ReadonlyArray<EnrolledPeer>> =>
  kernel.invokeEncoded('harness.peers', {}).pipe(
    Effect.flatMap(output => decodeEnrolledPeers(output)),
    Effect.orElseSucceed((): ReadonlyArray<EnrolledPeer> => []),
  )

/** What re-pairs one paired server, in the command its own surface prints. */
const rePairOf = (name: string) => `pair it again with \`notre servers add ${name} <url> --code <code> --replace\`, then run Check now again`

/** What re-enrolls one machine, in the command its own surface prints. */
const reEnrollOf = (peerId: string) =>
  `re-enroll it with \`notre harness peer-enroll ${peerId} --url <ws url> --token-ref secret:ALIAS\`, then run Check now again`

/** One job for a paired server: its own row, its private origin group, and its deferred check. */
const serverJob = (options: { readonly store: InstallationDocuments; readonly secrets: SecretsShape }, server: WebServer): ElsewhereProbeJob => {
  const rowId = `server:${server.name}`
  const normalized = normalizeEndpoint(server.url)
  if (!normalized.ok)
    return {
      rowId,
      group: `http:invalid:${server.name}`,
      check: Effect.succeed({ state: 'unknown', hint: `the paired address ${normalized.reason}: ${rePairOf(server.name)}` }),
    }
  return {
    rowId,
    group: `http:${normalized.endpoint.origin}`,
    check: probeEndpoint({ endpoint: normalized.endpoint, tokenRef: server.token, secrets: options.secrets, repair: rePairOf(server.name) }).pipe(
      Effect.provide(FetchHttpClient.layer),
    ),
  }
}

/** One job for an enrolled machine; one with no endpoint recorded answers `unknown` with what records one. */
const machineJob = (options: { readonly secrets: SecretsShape }, peer: EnrolledPeer): ElsewhereProbeJob => {
  const rowId = `machine:${peer.peerId}`
  if (peer.endpoint === null)
    return { rowId, group: `http:missing:${peer.peerId}`, check: Effect.succeed({ state: 'unknown', hint: missingHint(peer.peerId) }) }
  const normalized = normalizeEndpoint(peer.endpoint.url)
  if (!normalized.ok)
    return {
      rowId,
      group: `http:invalid:${peer.peerId}`,
      check: Effect.succeed({ state: 'unknown', hint: `the recorded address ${normalized.reason}: ${reEnrollOf(peer.peerId)}` }),
    }
  return {
    rowId,
    group: `http:${normalized.endpoint.origin}`,
    check: probeEndpoint({ endpoint: normalized.endpoint, tokenRef: peer.endpoint.tokenRef, secrets: options.secrets, repair: reEnrollOf(peer.peerId) }).pipe(
      Effect.provide(FetchHttpClient.layer),
    ),
  }
}

/**
 * Every endpoint this installation may check, as deferred jobs: one per paired server and one per enrolled machine, each
 * with the credential its own record names. Nothing is dialed here — the runs side schedules them on one bounded host
 * schedule — and two jobs that resolve to the same origin share that host's window instead of being combined into one
 * call, so a grant or a token is never spent for another endpoint.
 */
export const elsewhereProbeJobs = Effect.fn('elsewhere probe jobs')(function* (options: {
  readonly store: InstallationDocuments
  readonly secrets: SecretsShape
}) {
  const kernel = yield* Kernel
  const [paired, enrolled] = yield* Effect.all([pairedServers(options.store), enrolledMachines(kernel)], { concurrency: 'unbounded' })

  return [...paired.map(server => serverJob(options, server)), ...enrolled.map(peer => machineJob(options, peer))] satisfies ReadonlyArray<ElsewhereProbeJob>
})
