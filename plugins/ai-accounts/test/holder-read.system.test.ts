import { assert, describe, it } from '@effect/vitest'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { layerEnvSecrets, Secrets } from '@notrecode/runtime-contracts/secrets'
import { ConfigProvider, Context, Effect, FileSystem, Layer, Path, Ref, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { Capability, capabilitiesAccept, capabilitiesGrant, capabilitiesRevoke, Invitation, resourcesAnnounce } from '../../federation/src/contracts.ts'
import { startInstallation } from '../../federation/src/node.ts'
import { allowPeerOperations } from '../../federation/src/peer-contracts.ts'
import { accountsAdd, accountsDisable } from '../src/contracts.ts'
import { holderPeerAccess, holderPeerContributions, holderPeerOperations, holderResourceOf, readHolder } from '../src/holder-read.ts'
import { aiAccountsPlugin } from '../src/plugin.ts'

/**
 * Two installations, the holder and its coordinator, on the federation peer channel they already have. The holder owns a
 * Mistral API-key account and its own key; the coordinator holds a grant the holder issued for one verb on that one
 * account and reads a projected `AuthStatus` or `Quota` back. The API key never leaves the holder: the billing fixture is
 * reached only from the holder's own kernel, with the holder's own configured secret, and no answer, span or error
 * carries it.
 */

/** A value no output, error or span may contain: the holder-only API key. */
const sentinel = 'sk-holder-only-never-print-7c2e'
const reset = '2027-01-01T00:00:00Z'
const api = { usage_percentage: 42.5, initial_budget: 20, currency: 'EUR', reset_at: reset, payg_enabled: false }
const vibe = { ...api, usage_percentage: 100, initial_budget: 200 }

/** No test may start a real subscription CLI: every kind points at a binary that does not exist. */
const noClis = {
  claude: { binary: '/nonexistent/claude' },
  codex: { binary: '/nonexistent/codex' },
  opencode: { binary: '/nonexistent/opencode' },
  copilot: { binary: '/nonexistent/copilot' },
  vibe: { binary: '/nonexistent/vibe' },
}

/** The holder's narrow peer access: the two ops plus the allowlist naming the one resource kind each is granted on. */
const holderAccess = (): Plugin<never> =>
  definePlugin({
    id: 'fixture-holder-peer-access',
    version: '1.0.0',
    operations: [...holderPeerOperations],
    setup: Effect.succeed([...holderPeerContributions, allowPeerOperations({ name: 'ai-accounts-holder', entries: holderPeerAccess })]),
  })

/** A real HTTP endpoint answering Mistral's billing document, keeping what each request carried. */
const billingEndpoint = Effect.gen(function* () {
  const seen: Array<{ readonly url: string; readonly authorization: string | undefined }> = []
  const answer = yield* Ref.make({ status: 200, body: JSON.stringify({ api_budget: api, vibe_budget: vibe }) })
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const baseUrl = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        seen.push({ url: request.url, authorization: request.headers['authorization'] })
        const current = yield* Ref.get(answer)

        return HttpServerResponse.text(current.body, { status: current.status, contentType: 'application/json' })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return { baseUrl, seen, answer }
})

/**
 * The holder's own HTTP client: a request to the official billing host lands on the fixture endpoint instead, and
 * nothing else moves. It is the client the holder's kernel sees, so a billing read can only be made here.
 */
const holderHttp =
  (baseUrl: string) =>
  (underlying: HttpClient.HttpClient): HttpClient.HttpClient =>
    underlying.pipe(
      HttpClient.mapRequest(request =>
        request.url.startsWith('https://api.mistral.ai/')
          ? HttpClientRequest.setUrl(request, `${baseUrl}${request.url.slice('https://api.mistral.ai'.length)}`)
          : request,
      ),
    )

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-holder-read-' })
})

const overTheWire = <A, I>(schema: Schema.Codec<A, I>, value: A): A => Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(value))

const invocationOf = (participant: Invocation['participant'], correlationId: string): Invocation => ({ participant, scope: {}, correlationId })

/**
 * The pair this order is about: a holder installation (ai-accounts over its own secret store, plus the narrow peer
 * access) and a coordinator that only holds federation — so the coordinator has no account row, no secret store and no
 * way to reach Mistral, and whatever it reads came from the holder.
 */
const startPair = (options: { readonly root: string; readonly baseUrl: string }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const at = (name: string) => path.join(options.root, name)
    // The holder's own environment: the one variable its account's `secret:` reference reads, bound here so the key
    // exists on the holder only (the coordinator installs no account plugin and holds no secret store).
    const secrets = yield* Layer.build(
      layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ NOTRECODE_SECRET_HOLDER_MISTRAL_KEY: sentinel })))),
    )
    const holder = yield* startInstallation({
      databasePath: at('holder.sqlite'),
      plugins: [aiAccountsPlugin({ profilesRoot: at('holder-profiles'), cli: noClis, probeOnSelect: false }), holderAccess()],
      // The client the holder's kernel talks HTTP with: the one that reaches the billing fixture.
      peerHttpClient: ({ client }) => Effect.succeed(holderHttp(options.baseUrl)(client)),
    }).pipe(Effect.provideService(Secrets, Context.get(secrets, Secrets)))
    const coordinator = yield* startInstallation({ databasePath: at('coordinator.sqlite') })
    const owner = yield* holder.participant('owner')
    const caller = yield* coordinator.participant('coordinator')

    const asOwner = withInvocation(invocationOf(owner, 'holder-read-owner'))
    const asCaller = withInvocation(invocationOf(caller, 'holder-read-caller'))
    const grant = (resource: string, operations: readonly [string, ...ReadonlyArray<string>]) =>
      holder.kernel.invoke(capabilitiesGrant, { resource, grantee: caller.id, operations: [operations[0], ...operations.slice(1)], ttlMs: 3_600_000 }).pipe(
        Effect.map(invitation => overTheWire(Invitation, invitation)),
        asOwner,
      )
    const accept = (invitation: Invitation) => coordinator.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
    const readStatus = (resource: string) => readHolder.status(resource).pipe(Effect.provideService(Kernel, coordinator.kernel), asCaller)
    const readQuota = (resource: string) => readHolder.quota(resource).pipe(Effect.provideService(Kernel, coordinator.kernel), asCaller)
    return { holder, coordinator, owner, caller, asOwner, asCaller, grant, accept, readStatus, readQuota }
  })

describe('a holder answers its coordinator with a projected billing reading, never its key', () => {
  it.live(
    'reads both remote billing buckets with only a holder-side key, and refuses what its grants do not cover',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* scratch
          const endpoint = yield* billingEndpoint
          const pair = yield* startPair({ root, baseUrl: endpoint.baseUrl })
          const { holder, asOwner, grant, accept, readStatus, readQuota } = pair
          yield* holder.kernel.invoke(accountsAdd, { id: 'mistral', kind: 'api', provider: 'mistral', secret: 'secret:HOLDER_MISTRAL_KEY' }).pipe(asOwner)
          const resource = holderResourceOf({ owner: holder.did, account: 'mistral' })

          // No grant yet: the coordinator knows where the resource answers (an owner-signed host record) and still
          // holds no capability, so the call is refused locally and nothing is sent to the holder.
          // Version 2, so the invitation the holder signs later (version 1) is simply older than the record known here.
          const knownHost = { resource, installation: holder.did, url: holder.url, version: 2, issuedAt: 1 }
          yield* pair.coordinator.kernel.invoke(resourcesAnnounce, { record: knownHost, signature: yield* holder.identity.sign(knownHost) })
          const ungranted = yield* Effect.flip(readStatus(resource))
          assert.include(JSON.stringify(ungranted), 'no capability for')
          assert.lengthOf(endpoint.seen, 0, 'an ungranted read reaches no billing endpoint anywhere')

          // A grant on another resource kind is refused where the grant is issued: only an account-holder resource is
          // grantable for these two verbs.
          const threadResource = `notre://${holder.did.slice('did:key:'.length)}/thread/t1`
          const wrongKind = yield* Effect.flip(
            holder.kernel
              .invoke(capabilitiesGrant, { resource: threadResource, grantee: pair.caller.id, operations: ['peers.accounts.holderStatus'], ttlMs: 3_600_000 })
              .pipe(asOwner),
          )
          assert.include(JSON.stringify(wrongKind), 'cannot be granted on a thread')

          // One verb per grant: the status grant never lets the quota read through.
          yield* accept(yield* grant(resource, ['peers.accounts.holderStatus']))
          const wrongVerb = yield* Effect.flip(readQuota(resource))
          assert.include(JSON.stringify(wrongVerb), 'capability does not include peers.accounts.holderQuota')
          assert.lengthOf(endpoint.seen, 0)

          // The holder's own status: an API key that resolves there, with the reference it names replaced.
          const status = yield* readStatus(resource)
          assert.deepInclude(status, { account: 'mistral', state: 'unknown', method: 'api-key' })
          assert.notInclude(status.detail, 'secret:')
          assert.include(status.detail, 'not sent')
          assert.notInclude(JSON.stringify(status), sentinel)
          assert.lengthOf(endpoint.seen, 0, 'a status read spends no billing request')

          // Both buckets, read on the holder with the holder's own configured secret.
          yield* accept(yield* grant(resource, ['peers.accounts.holderQuota']))
          const quota = yield* readQuota(resource)
          assert.deepInclude(quota, { account: 'mistral', state: 'known', exhausted: false, reason: null })
          assert.deepEqual(
            quota.windows.map(window => window.id),
            ['api-credit', 'vibe-studio'],
          )
          assert.deepEqual(
            endpoint.seen.map(request => request.authorization),
            [`Bearer ${sentinel}`],
          )
          assert.include(endpoint.seen[0]?.url ?? '', '/v1/billing/budget')
          assert.notInclude(JSON.stringify(quota), sentinel)

          // An id with no local row is unconfigured here, never a lookup on the coordinator.
          const missing = holderResourceOf({ owner: holder.did, account: 'not-configured' })
          yield* accept(yield* grant(missing, ['peers.accounts.holderStatus']))
          const unconfigured = yield* readStatus(missing)
          assert.deepInclude(unconfigured, { account: 'not-configured', state: 'unknown' })
          assert.include(unconfigured.detail, 'no account not-configured')
          assert.include(unconfigured.detail, 'notre accounts add')

          // A disabled account answers a row naming the fix, and reads no bucket.
          yield* holder.kernel.invoke(accountsAdd, { id: 'mistral-off', kind: 'api', provider: 'mistral', secret: 'secret:HOLDER_MISTRAL_KEY' }).pipe(asOwner)
          yield* holder.kernel.invoke(accountsDisable, { account: 'mistral-off' }).pipe(asOwner)
          const off = holderResourceOf({ owner: holder.did, account: 'mistral-off' })
          yield* accept(yield* grant(off, ['peers.accounts.holderQuota']))
          const disabled = yield* readQuota(off)
          assert.deepInclude(disabled, { account: 'mistral-off', state: 'unknown', exhausted: false })
          assert.include(disabled.reason, 'disabled')

          // An account whose profile lives on a fleet worker is answered here, not relayed to that worker.
          yield* holder.kernel
            .invoke(accountsAdd, { id: 'mistral-worker', kind: 'api', provider: 'mistral', secret: 'secret:HOLDER_MISTRAL_KEY', host: 'worker-1' })
            .pipe(asOwner)
          const elsewhere = holderResourceOf({ owner: holder.did, account: 'mistral-worker' })
          yield* accept(yield* grant(elsewhere, ['peers.accounts.holderQuota']))
          const remote = yield* readQuota(elsewhere)
          assert.deepInclude(remote, { account: 'mistral-worker', state: 'unknown', exhausted: false })
          assert.include(remote.reason, 'worker-1')
          assert.deepEqual(
            endpoint.seen.map(request => request.authorization),
            [`Bearer ${sentinel}`],
            'only the one granted holder read reached the billing endpoint',
          )
          assert.notInclude(JSON.stringify([status, quota, unconfigured, disabled, remote]), sentinel)
          assert.notInclude(JSON.stringify([status, quota, unconfigured, disabled, remote]), 'secret:' + 'HOLDER')
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer))),
    // Two installations, one loopback federation server each and one billing fixture endpoint.
    30_000,
  )

  it.live(
    'refuses expired and revoked holder grants, and never turns an unreadable bucket into an exhaustion',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* scratch
          const endpoint = yield* billingEndpoint
          const pair = yield* startPair({ root, baseUrl: endpoint.baseUrl })
          const { holder, asOwner, grant, accept, readQuota } = pair
          yield* holder.kernel.invoke(accountsAdd, { id: 'mistral', kind: 'api', provider: 'mistral', secret: 'secret:HOLDER_MISTRAL_KEY' }).pipe(asOwner)
          const resource = holderResourceOf({ owner: holder.did, account: 'mistral' })

          // An invitation that the holder signed with a past expiry is refused where it is accepted.
          const capability = Schema.decodeUnknownSync(Capability)({
            id: 'expired-holder-status',
            resource,
            issuer: holder.did,
            grantee: pair.caller.id,
            operations: ['peers.accounts.holderStatus'],
            expiresAt: 1,
          })
          const hostRecord = { resource, installation: holder.did, url: holder.url, version: 1, issuedAt: 1 }
          const expired = yield* Effect.flip(
            pair.accept({
              capability: { capability, signature: yield* holder.identity.sign(capability) },
              host: { record: hostRecord, signature: yield* holder.identity.sign(hostRecord) },
            }),
          )
          assert.include(JSON.stringify(expired), 'capability expired')
          assert.lengthOf(endpoint.seen, 0, 'an expired grant never reaches the holder')

          // A revoked grant is refused by the holder on its next call.
          const invitation = yield* grant(resource, ['peers.accounts.holderQuota'])
          yield* accept(invitation)
          yield* holder.kernel.invoke(capabilitiesRevoke, { resource, capabilityId: invitation.capability.capability.id, confirm: true }).pipe(asOwner)
          const revoked = yield* Effect.flip(readQuota(resource))
          assert.include(JSON.stringify(revoked), 'revoked')
          assert.lengthOf(endpoint.seen, 0)

          // A bucket the provider refuses answers an unavailable reason: no exhaustion, no sign-out, no key.
          yield* accept(yield* grant(resource, ['peers.accounts.holderQuota']))
          yield* Ref.set(endpoint.answer, { status: 403, body: sentinel })
          const refused = yield* readQuota(resource)
          assert.deepInclude(refused, { state: 'unknown', exhausted: false, exhaustedUntil: null, remainingPercent: null })
          assert.deepEqual(refused.windows, [])
          assert.include(refused.reason ?? '', '403')
          assert.notInclude(JSON.stringify(refused), sentinel)

          // A response with no recognizable bucket is the same unavailable row.
          yield* Ref.set(endpoint.answer, { status: 200, body: JSON.stringify({ usage_percentage: 0 }) })
          const empty = yield* readQuota(resource)
          assert.deepInclude(empty, { state: 'unknown', exhausted: false })
          assert.include(empty.reason ?? '', 'no recognizable buckets')
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer))),
    // Two installations, one loopback federation server each and one billing fixture endpoint.
    30_000,
  )
})
