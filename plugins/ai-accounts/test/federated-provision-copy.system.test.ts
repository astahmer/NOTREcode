import type { EventBus } from '@notrecode/events-bus'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { DropCryptoLayer, dropKeysRegister, makeDropPlugin } from '@notrecode/drop'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { devicesList } from '@notrecode/relay/contracts'
import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from 'effect'
import { KeyAgreement } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import { FederatedRequest, Invitation, capabilitiesAccept, capabilitiesGrant, capabilitiesRevoke } from '../../federation/src/contracts.ts'
import { type Installation, startInstallation } from '../../federation/src/node.ts'
import { allowPeerOperations } from '../../federation/src/peer-contracts.ts'
import { accountsAdd } from '../src/contracts.ts'
import { type AiAccountsOptions, aiAccountsPlugin } from '../src/plugin.ts'
import {
  type ProvisionDelivery,
  ProvisionFailure,
  accountsProvisionApprove,
  accountsProvisionList,
  accountsProvisionPlan,
  accountsProvisionSend,
} from '../src/provision-contracts.ts'
import { ProvisionCryptoLayer, sealProvision } from '../src/provision-seal.ts'
import { ProvisionTransport, type ProvisionTransportShape } from '../src/provision-transport.ts'
import {
  GrantedCapability,
  ProvisionInbound,
  type ProvisionPeerAuthority,
  accountProvisionPeerOperations,
  accountProvisionResourceOf,
  federatedProvisionIngress,
  federatedProvisionTransport,
  peersAccountsProvisionCopy,
} from '../src/provision-transport-federation.ts'

/**
 * The carrier chunk: a sealed credential copy reaches another machine over the federation peer channel both
 * installations already answer on, and nowhere else. Two real installations, two sqlite files, two loopback ports, two
 * installation keys: the source seals a credential to the target's registered X25519 key, calls
 * `peers.accounts.provisionCopy` on the target's own `account-provision` resource as the installation the target's owner
 * granted that one verb to, and the target opens it and writes it under the approved alias. Nothing is mocked except the
 * target's secret store, whose real contract (`secrets.set`) is implemented by a fixture writing to memory.
 */

export const sentinel = 'sk-federated-provision-sentinel-7b21'

/** No test may start a real subscription CLI: every kind points at a binary that does not exist. */
const noClis: NonNullable<AiAccountsOptions['cli']> = {
  claude: { binary: '/nonexistent/claude' },
  codex: { binary: '/nonexistent/codex' },
  opencode: { binary: '/nonexistent/opencode' },
  copilot: { binary: '/nonexistent/copilot' },
  vibe: { binary: '/nonexistent/vibe' },
}

const as = (id: string, kind: 'human' | 'agent' = 'human'): Invocation => ({ participant: { id, kind }, scope: {}, correlationId: `corr-${id}` })
/** The installation owner as every local command sees them. */
const owner = as('local')

const onNode = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, NodeServices.layer)

/**
 * Who called the peer-facing copy, read from the signed request the target's own federation app authenticated: the same
 * read the product binding supplies from C21's `FederatedRequest` and `CurrentInvocation`, never a field of the input.
 */
const peerAuthority: ProvisionPeerAuthority = Effect.gen(function* () {
  const request = yield* Effect.serviceOption(FederatedRequest)
  const invocation = yield* CurrentInvocation
  if (Option.isNone(request))
    return yield* new ProvisionFailure({
      reason: 'not-owner',
      message: 'a provisioning copy only arrives over a signed peer channel, and this call came from here',
      hint: 'Call it through `peers.call` from the installation the target granted, or send the copy from a paired machine.',
    })

  const capability = Option.getOrUndefined(
    Option.flatMap(Option.fromNullishOr(request.value.capability), signed => Schema.decodeUnknownOption(GrantedCapability)(signed.capability)),
  )
  return { installation: request.value.installation, participant: invocation.participant.id, capability }
})

/** An installation's ai-accounts, with its runtime secret chain and, on a sender, the carrier it was handed. */
const accountsFor = (options: { readonly root: string; readonly env: Record<string, string>; readonly transport?: ProvisionTransportShape }) => {
  const plugin = aiAccountsPlugin({ profilesRoot: options.root, cli: noClis })
  const secrets = layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(options.env))))
  const setup = options.transport === undefined ? plugin.setup : Effect.provideService(plugin.setup, ProvisionTransport, options.transport)
  return definePlugin({ id: plugin.id, version: plugin.version, operations: plugin.operations ?? [], setup: Effect.provide(setup, secrets) })
}

/** The real `secrets.set` contract over a store in memory: where a copied credential lands on the target. */
const secretStore = () => {
  const written = new Map<string, string>()
  const plugin = definePlugin({
    id: 'fixture-provision-secret-store',
    version: '1.0.0',
    operations: [secretsSet],
    setup: Effect.succeed([
      contribute(secretsSet).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.sync(() => {
            const alias = input.alias ?? `${(input.for ?? 'DROP').toUpperCase()}_API_KEY`
            written.set(alias, Redacted.value(input.value))
            return { alias, reference: `secret:${alias}`, store: 'fixture', location: 'memory' }
          }),
      }),
    ]),
  })
  return { plugin, written }
}

/** The target mounts the adapter's peer-facing side: its mutation, its guard, and its allowlist entry. */
const copyIngress = (ingress: ReturnType<typeof federatedProvisionIngress>) =>
  definePlugin({
    id: 'fixture-account-provision-ingress',
    version: '1.0.0',
    operations: [...ingress.operations],
    setup: Effect.succeed([...ingress.contributions, allowPeerOperations({ name: 'ai-accounts-provision', entries: accountProvisionPeerOperations })]),
  })

/** A sending installation's peer registry: the one machine it paired, named as `devices.list` prints it. */
const pairingRegistry = (machines: () => ReadonlyArray<{ readonly id: string; readonly did: string; readonly name: string; readonly confirmedAt: number }>) =>
  definePlugin({
    id: 'fixture-provision-devices',
    version: '1.0.0',
    operations: [devicesList],
    setup: Effect.succeed([
      contribute(devicesList).impl({
        name: 'fixture',
        run: () =>
          Effect.sync(() => ({
            devices: machines().map(machine => ({
              id: machine.id,
              did: machine.did,
              name: machine.name,
              expose: ['@default'],
              expiresAt: null,
              approve: false,
              owner: false,
              ownerGrantedAt: null,
              ownerGrantedBy: null,
              confirmedAt: machine.confirmedAt,
              sas: null,
              createdAt: 1,
              lastSeenAt: null,
              revokedAt: null,
            })),
          })),
      }),
    ]),
  })

/** The drop plugin as an installation extra: its setup resolves `Secrets` once and captures it. */
const dropWithSecrets = (): Plugin<SqlClient.SqlClient | EventBus> => {
  const plugin = makeDropPlugin({})
  const secrets = layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))))
  return definePlugin({ id: plugin.id, version: plugin.version, operations: plugin.operations ?? [], setup: Effect.provide(plugin.setup, secrets) })
}

const keyPair = Effect.gen(function* () {
  const agreement = yield* KeyAgreement.KeyAgreement
  return yield* agreement.generateKeyPair(KeyAgreement.x25519)
}).pipe(Effect.provide(DropCryptoLayer))

const publicKeyOf = (pair: KeyAgreement.KeyPair<KeyAgreement.X25519>) => KeyAgreement.toBytes(pair.publicKey).pipe(Effect.map(Base64Url.encode))
const privateKeyOf = (pair: KeyAgreement.KeyPair<KeyAgreement.X25519>) => KeyAgreement.toBytes(pair.privateKey).pipe(Effect.map(Base64Url.encode))

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-provision-copy-' })

  const home = (name: string) => ({
    database: path.join(root, `${name}.db`),
    profiles: path.join(root, `profiles-${name}`),
    secrets: path.join(root, `home-${name}`),
  })
  return { source: home('source'), target: home('target'), caller: home('caller') }
})

/** A peer's own `ProvisionFailure`, as it travels back inside `peers.call`'s `PeerCallFailed`. */
const PeerRefusal = Schema.Struct({ error: Schema.Struct({ error: ProvisionFailure }) })

/** The refusal one call answered here, whether it came from this installation or from the peer's own ops. */
const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<ProvisionFailure, never, R> =>
  Effect.flatMap(Effect.orDie(Effect.flip(effect)), error => {
    const direct = Schema.decodeUnknownOption(ProvisionFailure)(error)
    if (Option.isSome(direct)) return Effect.succeed(direct.value)
    const carried = Schema.decodeUnknownOption(PeerRefusal)(error)
    return Option.isSome(carried)
      ? Effect.succeed(carried.value.error.error)
      : Effect.die(new Error(`expected a ProvisionFailure, saw ${JSON.stringify(error)}`))
  })

/** Invitations travel out of band, so their JSON round-trip is part of the contract. */
const overTheWire = <A, I>(schema: Schema.Codec<A, I>, value: A): A => Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(value))

/** The target's owner grants the calling installation this one verb on one `account-provision` resource. */
const grantCopy = (options: { readonly target: Installation; readonly caller: Installation; readonly resource: string }) =>
  Effect.gen(function* () {
    const invitation = yield* options.target.kernel
      .invoke(capabilitiesGrant, {
        resource: options.resource,
        grantee: options.caller.did,
        operations: [peersAccountsProvisionCopy.id],
        ttlMs: 3_600_000,
      })
      .pipe(withInvocation(as(options.target.did)))
    yield* options.caller.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation)).pipe(withInvocation(as(options.caller.did)))

    return invitation.capability.capability.id
  })

/** One signed peer call from the calling installation, as its own installation key sees it. */
const peerCopy = (options: { readonly caller: Installation; readonly resource: string; readonly delivery: ProvisionDelivery }) =>
  options.caller.kernel
    .invokeEncoded('peers.call', {
      resource: options.resource,
      operation: peersAccountsProvisionCopy.id,
      input: { target: options.resource, delivery: options.delivery },
    })
    .pipe(withInvocation(as(options.caller.did)))

/** A delivery the test seals itself, for the envelope-binding refusals: nothing was sent by a real source. */
const sealedFor = (options: {
  readonly recipientKey: string
  readonly receipt: string
  readonly deviceId: string
  readonly alias: string
}): Effect.Effect<ProvisionDelivery, ProvisionFailure> =>
  Effect.map(
    sealProvision({
      recipientKey: options.recipientKey,
      header: {
        v: 1,
        receipt: options.receipt,
        account: 'api-1',
        provider: 'mistral',
        credentialKind: 'api-key',
        transfer: 'copy',
        target: { kind: 'device', deviceId: options.deviceId },
        alias: options.alias,
        digest: 'a'.repeat(64),
        // Far enough in the future that the lifetime is never the reason a refusal happens.
        expiresAt: 9_999_999_999_999,
      },
      value: sentinel,
    }),
    sealed => ({ receipt: options.receipt, sealed }),
  ).pipe(Effect.provide(ProvisionCryptoLayer))

describe('accounts.provision over the federation peer channel', () => {
  it.live(
    'delivers a sealed copy to a target that granted the calling installation one verb',
    () =>
      onNode(
        Effect.scoped(
          Effect.gen(function* () {
            const where = yield* scratch
            const targetKeys = yield* keyPair
            const deviceId = 'device-linux'
            const handle = yield* Deferred.make<KernelShape>()
            let resource: string | undefined
            const ingress = federatedProvisionIngress({ localDeviceId: deviceId, peerAuthority })
            const transport = federatedProvisionTransport({
              targetOf: id => Effect.sync(() => (id === deviceId && resource !== undefined ? Option.some(resource) : Option.none<string>())),
              kernel: Deferred.await(handle),
            })
            const store = secretStore()
            const target = yield* startInstallation({
              databasePath: where.target.database,
              plugins: [
                accountsFor({ root: where.target.profiles, env: { NOTRECODE_SECRET_DROP_KEY: yield* privateKeyOf(targetKeys) } }),
                store.plugin,
                copyIngress(ingress),
              ],
            })
            resource = accountProvisionResourceOf({ owner: target.did, deviceId })

            const carried: Array<ProvisionDelivery> = []
            const carrier: ProvisionTransportShape = {
              id: transport.id,
              deliver: delivery => Effect.tap(transport.deliver(delivery), () => Effect.sync(() => carried.push(delivery))),
            }
            const source = yield* startInstallation({
              databasePath: where.source.database,
              plugins: [
                accountsFor({ root: where.source.profiles, env: { NOTRECODE_SECRET_MISTRAL_API_KEY: sentinel }, transport: carrier }),
                dropWithSecrets(),
                pairingRegistry(() => [{ id: deviceId, did: target.did, name: 'Linux box', confirmedAt: 1_000 }]),
              ],
            })
            // The carrier speaks through the kernel that now exists, like a plugin's own `KernelHandle` does.
            yield* Deferred.succeed(handle, source.kernel)
            yield* grantCopy({ target, caller: source, resource })
            // The target's public half is registered with the sender, as opening notrecode once there does.
            yield* source.kernel.invoke(dropKeysRegister, { key: yield* publicKeyOf(targetKeys) }).pipe(withInvocation(as(target.did)))

            yield* source.kernel
              .invoke(accountsAdd, { id: 'api-1', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_API_KEY' })
              .pipe(withInvocation(owner))
            const planned = yield* source.kernel
              .invoke(accountsProvisionPlan, {
                account: 'api-1',
                transfer: 'copy',
                target: { kind: 'device', deviceId },
                destination: { kind: 'secret-store', alias: 'MISTRAL_API_KEY' },
              })
              .pipe(withInvocation(owner))
            yield* source.kernel
              .invoke(accountsProvisionApprove, { receipt: planned.receipt, digest: planned.digest, confirm: true })
              .pipe(withInvocation(owner))

            // The send stops at no missing carrier any more: the approved copy left over the signed peer channel.
            const sent = yield* source.kernel.invoke(accountsProvisionSend, { receipt: planned.receipt }).pipe(withInvocation(owner))
            assert.strictEqual(sent.state, 'sent')
            assert.strictEqual(typeof sent.sentAt, 'number')
            assert.lengthOf(carried, 1, 'the carrier was asked once')
            assert.strictEqual(carried[0]?.receipt, planned.receipt)

            // The target wrote the credential under the alias the plan named, and recorded the arrival.
            assert.strictEqual(store.written.get('MISTRAL_API_KEY'), sentinel)
            const arrived = yield* target.kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))
            assert.deepStrictEqual(
              arrived.receipts.map(each => [each.receipt, each.state, each.destination]),
              [[planned.receipt, 'received', { kind: 'secret-store', alias: 'MISTRAL_API_KEY' }]],
            )

            // A reference stays on the source: no plaintext in what it stored, what it carried or what the target answered.
            assert.notInclude(JSON.stringify(sent), sentinel)
            assert.notInclude(JSON.stringify(carried), sentinel)
            assert.notInclude(JSON.stringify(arrived), sentinel)
            assert.deepStrictEqual(
              (yield* source.kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))).receipts.map(each => each.state),
              ['sent'],
            )

            // The same delivery again is refused on the target: one approval buys one arrival.
            const replay = yield* refusal(peerCopy({ caller: source, resource: resource ?? '', delivery: carried[0]! }))
            assert.strictEqual(replay.reason, 'not-approved')
          }),
        ),
      ),
    30_000,
  )

  it.live(
    'refuses another device, a delivery sealed for another machine, and a revoked grant, before any write',
    () =>
      onNode(
        Effect.scoped(
          Effect.gen(function* () {
            const where = yield* scratch
            const targetKeys = yield* keyPair
            const deviceId = 'device-linux'
            const handle = yield* Deferred.make<KernelShape>()
            let resource: string | undefined
            const ingress = federatedProvisionIngress({ localDeviceId: deviceId, peerAuthority })
            const transport = federatedProvisionTransport({
              targetOf: id => Effect.sync(() => (id === deviceId && resource !== undefined ? Option.some(resource) : Option.none<string>())),
              kernel: Deferred.await(handle),
            })
            const store = secretStore()
            const target = yield* startInstallation({
              databasePath: where.target.database,
              plugins: [
                accountsFor({ root: where.target.profiles, env: { NOTRECODE_SECRET_DROP_KEY: yield* privateKeyOf(targetKeys) } }),
                store.plugin,
                copyIngress(ingress),
              ],
            })
            resource = accountProvisionResourceOf({ owner: target.did, deviceId })
            const carried: Array<ProvisionDelivery> = []
            const carrier: ProvisionTransportShape = {
              id: transport.id,
              deliver: delivery => Effect.tap(transport.deliver(delivery), () => Effect.sync(() => carried.push(delivery))),
            }
            const source = yield* startInstallation({
              databasePath: where.source.database,
              plugins: [
                accountsFor({ root: where.source.profiles, env: { NOTRECODE_SECRET_MISTRAL_API_KEY: sentinel }, transport: carrier }),
                dropWithSecrets(),
                pairingRegistry(() => [{ id: deviceId, did: target.did, name: 'Linux box', confirmedAt: 1_000 }]),
              ],
            })
            yield* Deferred.succeed(handle, source.kernel)
            const capabilityId = yield* grantCopy({ target, caller: source, resource })
            yield* source.kernel.invoke(dropKeysRegister, { key: yield* publicKeyOf(targetKeys) }).pipe(withInvocation(as(target.did)))
            yield* source.kernel
              .invoke(accountsAdd, { id: 'api-1', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_API_KEY' })
              .pipe(withInvocation(owner))
            const planned = yield* source.kernel
              .invoke(accountsProvisionPlan, {
                account: 'api-1',
                transfer: 'copy',
                target: { kind: 'device', deviceId },
                destination: { kind: 'secret-store', alias: 'MISTRAL_API_KEY' },
              })
              .pipe(withInvocation(owner))
            yield* source.kernel
              .invoke(accountsProvisionApprove, { receipt: planned.receipt, digest: planned.digest, confirm: true })
              .pipe(withInvocation(owner))
            yield* source.kernel.invoke(accountsProvisionSend, { receipt: planned.receipt }).pipe(withInvocation(owner))
            const delivered = carried[0]
            if (delivered === undefined) return yield* Effect.die(new Error('the carrier was asked to carry nothing'))

            // The verb was granted on one device of that installation: a second resource it also owns refuses the same copy.
            const otherDevice = accountProvisionResourceOf({ owner: target.did, deviceId: 'device-other' })
            yield* grantCopy({ target, caller: source, resource: otherDevice })
            const elsewhere = yield* refusal(peerCopy({ caller: source, resource: otherDevice, delivery: delivered }))
            assert.strictEqual(elsewhere.reason, 'not-enrolled')
            assert.include(elsewhere.message, deviceId)

            // An envelope a sender sealed for another machine never opens here, and nothing is written for it.
            const swapped = yield* sealedFor({
              recipientKey: yield* publicKeyOf(targetKeys),
              receipt: 'prv_0123456789abcdef',
              deviceId: 'device-elsewhere',
              alias: 'OPENCODE_GO_API_KEY',
            })
            const misdirected = yield* refusal(peerCopy({ caller: source, resource: resource ?? '', delivery: swapped }))
            assert.strictEqual(misdirected.reason, 'not-enrolled')
            assert.isUndefined(store.written.get('OPENCODE_GO_API_KEY'))

            // The owner revokes the grant on the target: the next call is refused there, before the envelope is read.
            yield* target.kernel.invoke(capabilitiesRevoke, { resource: resource ?? '', capabilityId, confirm: true }).pipe(withInvocation(as(target.did)))
            const revoked = yield* Effect.result(peerCopy({ caller: source, resource: resource ?? '', delivery: delivered }))
            assert.strictEqual(revoked._tag, 'Failure')
            assert.include(JSON.stringify(revoked), 'revoked')

            // Nothing was written across any of it beyond the one approved arrival.
            assert.deepStrictEqual([...store.written.keys()], ['MISTRAL_API_KEY'])
          }),
        ),
      ),
    30_000,
  )

  it.live(
    'refuses a target that holds no provisioning key, and a copy that never came over a signed channel',
    () =>
      onNode(
        Effect.scoped(
          Effect.gen(function* () {
            const where = yield* scratch
            const targetKeys = yield* keyPair
            const deviceId = 'device-nokey'
            let resource: string | undefined
            const ingress = federatedProvisionIngress({ localDeviceId: deviceId, peerAuthority })
            const store = secretStore()
            // This machine holds no `secret:DROP_KEY`: it can receive nothing, whatever it is granted.
            const target = yield* startInstallation({
              databasePath: where.target.database,
              plugins: [accountsFor({ root: where.target.profiles, env: {} }), store.plugin, copyIngress(ingress)],
            })
            resource = accountProvisionResourceOf({ owner: target.did, deviceId })
            const caller = yield* startInstallation({ databasePath: where.caller.database, plugins: [] })
            yield* grantCopy({ target, caller, resource })

            const delivery = yield* sealedFor({
              recipientKey: yield* publicKeyOf(targetKeys),
              receipt: 'prv_abcdef0123456789',
              deviceId,
              alias: 'MISTRAL_API_KEY',
            })
            const keyless = yield* refusal(peerCopy({ caller, resource: resource ?? '', delivery }))
            assert.strictEqual(keyless.reason, 'invalid')
            assert.include(keyless.message, 'provisioning key')
            assert.deepStrictEqual([...store.written.keys()], [])

            // A local call never inherits the peer app's authority: the witness in the context is what says a signed
            // request arrived, and an unsigned one is refused before the envelope is read.
            const direct = yield* refusal(
              target.kernel
                .invoke(ingress.operations[0], { target: resource ?? '', delivery })
                .pipe(withInvocation(as(caller.did)), Effect.provideService(ProvisionInbound, { resource: resource ?? '', installation: caller.did })),
            )
            assert.strictEqual(direct.reason, 'not-owner')
            assert.deepStrictEqual([...store.written.keys()], [])
          }),
        ),
      ),
    30_000,
  )
})
