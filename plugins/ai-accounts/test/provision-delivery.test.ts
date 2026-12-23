import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { DropCryptoLayer, dropKeysRegister, makeDropPlugin } from '@notrecode/drop'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { devicesList } from '@notrecode/relay/contracts'
import { backendSecretsLookup } from '@notrecode/runtime-contracts/secret-backends'
import { layerEnvSecrets, SecretNotFound, Secrets, type SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { fileBackend, secretStoresPlugin } from '@notrecode/secret-stores'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Option, Path, Redacted, Schema, Tracer } from 'effect'
import { KeyAgreement } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { accountsAdd } from '../src/contracts.ts'
import type { AiAccountsOptions } from '../src/plugin.ts'
import { aiAccountsPlugin } from '../src/plugin.ts'
import {
  accountsProvisionApprove,
  accountsProvisionList,
  accountsProvisionPlan,
  accountsProvisionReceive,
  accountsProvisionSend,
  ProvisionFailure,
} from '../src/provision-contracts.ts'
import type { ProvisionDelivery } from '../src/provision-contracts.ts'
import { ProvisionTransport, type ProvisionTransportShape } from '../src/provision-transport.ts'

/**
 * Provisioning chunk 2, end to end: two installations in one process, each with its own SQLite file, key and secret
 * store. The sender seals a credential to the receiving machine's key and hands the envelope to a transport; the
 * receiving machine opens it, writes it to its own secret store under `secret:ALIAS` and answers a receipt. Nothing is
 * mocked: the kernel, the accounts store, drop's key registry, the plain-file secret store and the resolution chain are
 * the real plugins, and the transport is the one seam a test owns (over the relay it is a frame).
 */

export const sentinel = 'sk-provision-sentinel-never-print-3d7a'

/** No test may start a real subscription CLI: every kind points at a binary that does not exist. */
const noClis: NonNullable<AiAccountsOptions['cli']> = {
  claude: { binary: '/nonexistent/claude' },
  codex: { binary: '/nonexistent/codex' },
  opencode: { binary: '/nonexistent/opencode' },
  copilot: { binary: '/nonexistent/copilot' },
  vibe: { binary: '/nonexistent/vibe' },
}

const as = (id: string, kind: 'human' | 'agent' = 'human'): Invocation => ({ participant: { id, kind }, scope: {}, correlationId: `corr-${id}` })
const owner = as('local')
const agent = as('claude', 'agent')

const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<ProvisionFailure, never, R> =>
  Effect.flatMap(Effect.orDie(Effect.flip(effect)), error => {
    const decoded = Schema.decodeUnknownOption(ProvisionFailure)(error)
    return decoded._tag === 'Some' ? Effect.succeed(decoded.value) : Effect.die(new Error(`expected a ProvisionFailure, saw ${JSON.stringify(error)}`))
  })

/** One machine the sending installation paired; a test flips `revokedAt` to revoke it after the approval. */
interface PairedMachine {
  readonly id: string
  readonly did: string
  readonly name: string
  readonly confirmedAt: number | null
  readonly revokedAt?: number | null
}

/** The key pair the receiving machine holds: its public half is registered with the sender, the private half stays there. */
const keyPair = Effect.gen(function* () {
  const agreement = yield* KeyAgreement.KeyAgreement
  return yield* agreement.generateKeyPair(KeyAgreement.x25519)
}).pipe(Effect.provide(DropCryptoLayer))

const publicKeyOf = (pair: KeyAgreement.KeyPair<KeyAgreement.X25519>) => KeyAgreement.toBytes(pair.publicKey).pipe(Effect.map(Base64Url.encode))
const privateKeyOf = (pair: KeyAgreement.KeyPair<KeyAgreement.X25519>) => KeyAgreement.toBytes(pair.privateKey).pipe(Effect.map(Base64Url.encode))

/** A pairing registry fixture: the machines `devices.list` answers for the sending installation. */
const pairingRegistry = (machines: () => ReadonlyArray<PairedMachine>) =>
  definePlugin({
    id: 'test-pairing-registry',
    version: '0.0.0',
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
              revokedAt: machine.revokedAt ?? null,
            })),
          })),
      }),
    ]),
  })

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-provision-' })

  return {
    sender: { database: path.join(root, 'sender.db'), profilesRoot: path.join(root, 'profiles-sender') },
    receiver: { database: path.join(root, 'receiver.db'), profilesRoot: path.join(root, 'profiles-receiver'), home: path.join(root, 'home-receiver') },
    other: { database: path.join(root, 'other.db'), profilesRoot: path.join(root, 'profiles-other'), home: path.join(root, 'home-other') },
  }
}).pipe(Effect.provide(NodeServices.layer))

const envSecrets = (env: Record<string, string>) => layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))))

/** The sending installation: real SQLite, the real drop plugin (its key registry holds the target's key) and accounts. */
const senderInstallation = (options: {
  readonly database: string
  readonly profilesRoot: string
  readonly env: Record<string, string>
  readonly machines: () => ReadonlyArray<PairedMachine>
  /** The transport the installation loads: a plugin's carrier (the relay), or the two-installation hop a test owns. */
  readonly transport?: ProvisionTransportShape
}) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: options.database }), envSecrets(options.env)))
    const build = makeKernelWithBus([
      aiAccountsPlugin({ profilesRoot: options.profilesRoot, cli: noClis }),
      makeDropPlugin({}),
      pairingRegistry(options.machines),
    ]).pipe(Effect.provideContext(services))
    const kernel = yield* options.transport === undefined ? build : build.pipe(Effect.provideService(ProvisionTransport, options.transport))

    return { kernel }
  }).pipe(Effect.provide(NodeServices.layer))

/**
 * A receiving machine: real SQLite, the real secret-stores plugin over a plain-file store in its own home, and the
 * runtime's resolution chain over it, so a credential written by `secrets.set` resolves afterwards exactly as it does
 * for the CLI. The chain needs the kernel, and the kernel's setup reads `Secrets`, so the kernel is handed over through a
 * `Deferred` — the same before-and-after wiring `packages/runtime` uses.
 */
const receiverInstallation = (options: {
  readonly database: string
  readonly profilesRoot: string
  readonly home: string
  readonly env: Record<string, string>
}) =>
  Effect.gen(function* () {
    const handle = yield* Deferred.make<KernelShape>()
    const lookup = backendSecretsLookup({ kernel: Effect.map(Deferred.await(handle), Option.some) })
    const secrets = layerEnvSecrets({ lookup }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(options.env))))
    const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: options.database }), secrets))
    const kernel = yield* makeKernelWithBus([
      aiAccountsPlugin({ profilesRoot: options.profilesRoot, cli: noClis }),
      secretStoresPlugin({ home: options.home, platform: 'darwin', backends: [yield* fileBackend({ home: options.home })] }),
    ]).pipe(Effect.provideContext(services))
    yield* Deferred.succeed(handle, kernel)
    const resolved: SecretsShape = yield* Effect.service(Secrets).pipe(Effect.provideContext(services))

    return { kernel, secrets: resolved }
  }).pipe(Effect.provide(NodeServices.layer))

/** The transport a test owns: hand the sealed delivery to the other installation, as the relay will carry it later. */
const transportTo = (options: { readonly receiver: KernelShape; readonly carried: Array<ProvisionDelivery> }) => ({
  id: 'in-process',
  deliver: (delivery: ProvisionDelivery) =>
    Effect.andThen(
      Effect.sync(() => options.carried.push(delivery)),
      options.receiver.invoke(accountsProvisionReceive, { receipt: delivery.receipt, delivery }).pipe(withInvocation(owner), Effect.asVoid),
    ),
})

const planAndApprove = (kernel: KernelShape, options: { readonly deviceId: string; readonly alias: string }) =>
  Effect.gen(function* () {
    const planned = yield* kernel
      .invoke(accountsProvisionPlan, {
        account: 'api-1',
        transfer: 'copy',
        target: { kind: 'device', deviceId: options.deviceId },
        destination: { kind: 'secret-store', alias: options.alias },
      })
      .pipe(withInvocation(owner))
    yield* kernel.invoke(accountsProvisionApprove, { receipt: planned.receipt, digest: planned.digest, confirm: true }).pipe(withInvocation(owner))

    return planned
  })

/** The account one API key was added for: only its `secret:ALIAS` reference is stored, as `notre accounts add` does. */
const addAccount = (kernel: KernelShape) =>
  kernel.invoke(accountsAdd, { id: 'api-1', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_API_KEY' }).pipe(withInvocation(owner), Effect.asVoid)

describe('accounts.provision delivery', () => {
  it.effect('seals a credential to the receiving machine, which stores it as secret:ALIAS and resolves it', () =>
    Effect.gen(function* () {
      const where = yield* scratch
      const receiverKeys = yield* keyPair
      const receiver = yield* receiverInstallation({ ...where.receiver, env: { NOTRECODE_SECRET_DROP_KEY: yield* privateKeyOf(receiverKeys) } })
      const machine: PairedMachine = { id: 'device-b', did: 'did:key:device-b', name: 'Linux box', confirmedAt: 1_000 }
      const carried: Array<ProvisionDelivery> = []
      const sender = yield* senderInstallation({
        ...where.sender,
        env: { NOTRECODE_SECRET_MISTRAL_API_KEY: sentinel },
        machines: () => [machine],
        transport: transportTo({ receiver: receiver.kernel, carried }),
      })
      yield* addAccount(sender.kernel)
      // The receiving machine registered its public key with the sender, which is what makes a sealed delivery possible.
      yield* sender.kernel.invoke(dropKeysRegister, { key: yield* publicKeyOf(receiverKeys) }).pipe(withInvocation(as(machine.did)))
      const planned = yield* planAndApprove(sender.kernel, { deviceId: machine.id, alias: 'MISTRAL_API_KEY' })

      // Every span the send opens is recorded, so a test can prove the credential never reached one.
      const spans: Array<Tracer.NativeSpan> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      const sent = yield* sender.kernel
        .invoke(accountsProvisionSend, { receipt: planned.receipt })
        .pipe(withInvocation(owner), Effect.provideService(Tracer.Tracer, recording))
      assert.strictEqual(sent.state, 'sent')
      assert.strictEqual(typeof sent.sentAt, 'number')

      // The receiver opened it and wrote it where the plan said: the alias resolves to what was sent.
      const resolved = yield* receiver.secrets.resolve('secret:MISTRAL_API_KEY')
      assert.strictEqual(Redacted.value(resolved), sentinel)

      const received = yield* receiver.kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        received.receipts.map(each => ({ receipt: each.receipt, state: each.state, destination: each.destination, receivedAt: typeof each.receivedAt })),
        [{ receipt: planned.receipt, state: 'received', destination: { kind: 'secret-store', alias: 'MISTRAL_API_KEY' }, receivedAt: 'number' }],
      )

      // Nothing in plain text anywhere: not in the envelope the transport carried, not in a receipt, not in a span.
      assert.lengthOf(carried, 1)
      const delivered = carried[0]
      if (delivered === undefined) return yield* Effect.die(new Error('the transport was asked to carry nothing'))
      assert.strictEqual(delivered.receipt, planned.receipt)
      assert.notInclude(JSON.stringify(carried), sentinel)
      assert.notInclude(JSON.stringify(received), sentinel)
      assert.notInclude(JSON.stringify(sent), sentinel)
      assert.notInclude(JSON.stringify(spans.map(span => ({ name: span.name, attributes: span.attributes }))), sentinel)

      // A second delivery of the same receipt is refused: one approval buys one arrival.
      const replay = yield* refusal(
        receiver.kernel.invoke(accountsProvisionReceive, { receipt: planned.receipt, delivery: delivered }).pipe(withInvocation(owner)),
      )
      assert.strictEqual(replay.reason, 'not-approved')
    }).pipe(Effect.provide(NodeServices.layer), Effect.timeout('30 seconds')),
  )

  it.effect('refuses a machine revoked after the approval, and nothing arrives there', () =>
    Effect.gen(function* () {
      const where = yield* scratch
      const receiverKeys = yield* keyPair
      const receiver = yield* receiverInstallation({ ...where.receiver, env: { NOTRECODE_SECRET_DROP_KEY: yield* privateKeyOf(receiverKeys) } })
      const machine: PairedMachine = { id: 'device-b', did: 'did:key:device-b', name: 'Linux box', confirmedAt: 1_000 }
      const machines: Array<PairedMachine> = [machine]
      const carried: Array<ProvisionDelivery> = []
      const sender = yield* senderInstallation({
        ...where.sender,
        env: { NOTRECODE_SECRET_MISTRAL_API_KEY: sentinel },
        machines: () => machines,
        transport: transportTo({ receiver: receiver.kernel, carried }),
      })
      yield* addAccount(sender.kernel)
      yield* sender.kernel.invoke(dropKeysRegister, { key: yield* publicKeyOf(receiverKeys) }).pipe(withInvocation(as('did:key:device-b')))
      const planned = yield* planAndApprove(sender.kernel, { deviceId: 'device-b', alias: 'MISTRAL_API_KEY' })

      // The owner revokes the machine after approving the plan: the approval stands, the machine is no longer enrolled.
      machines[0] = { ...machine, revokedAt: 2_000 }
      const refused = yield* refusal(sender.kernel.invoke(accountsProvisionSend, { receipt: planned.receipt }).pipe(withInvocation(owner)))
      assert.strictEqual(refused.reason, 'not-enrolled')
      assert.match(refused.message, /was revoked/u)
      assert.deepStrictEqual(carried, [], 'the transport was never asked to carry anything')

      const missing = yield* Effect.flip(receiver.secrets.resolve('secret:MISTRAL_API_KEY'))
      assert.instanceOf(missing, SecretNotFound)
      assert.deepStrictEqual((yield* receiver.kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))).receipts, [])
      const still = yield* sender.kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        still.receipts.map(each => each.state),
        ['approved'],
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.timeout('30 seconds')),
  )

  it.effect('refuses a delivery sealed for another machine, and writes nothing there', () =>
    Effect.gen(function* () {
      const where = yield* scratch
      const receiverKeys = yield* keyPair
      const otherKeys = yield* keyPair
      // The machine the plan names holds `otherKeys`; the installation this transport reaches holds a different key.
      const stranger = yield* receiverInstallation({ ...where.other, env: { NOTRECODE_SECRET_DROP_KEY: yield* privateKeyOf(receiverKeys) } })
      const machine: PairedMachine = { id: 'device-b', did: 'did:key:device-b', name: 'Linux box', confirmedAt: 1_000 }
      const carried: Array<ProvisionDelivery> = []
      const sender = yield* senderInstallation({
        ...where.sender,
        env: { NOTRECODE_SECRET_MISTRAL_API_KEY: sentinel },
        machines: () => [machine],
        transport: transportTo({ receiver: stranger.kernel, carried }),
      })
      yield* addAccount(sender.kernel)
      yield* sender.kernel.invoke(dropKeysRegister, { key: yield* publicKeyOf(otherKeys) }).pipe(withInvocation(as(machine.did)))
      const planned = yield* planAndApprove(sender.kernel, { deviceId: machine.id, alias: 'MISTRAL_API_KEY' })

      const refused = yield* refusal(sender.kernel.invoke(accountsProvisionSend, { receipt: planned.receipt }).pipe(withInvocation(owner)))
      assert.strictEqual(refused.reason, 'invalid')
      assert.match(refused.message, /could not be opened/u)
      assert.strictEqual((yield* Effect.flip(stranger.secrets.resolve('secret:MISTRAL_API_KEY')))._tag, 'SecretNotFound')
      assert.deepStrictEqual((yield* stranger.kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))).receipts, [])
      // A failed delivery leaves the approval standing: the owner can send it again to the right machine.
      assert.deepStrictEqual(
        (yield* sender.kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))).receipts.map(each => each.state),
        ['approved'],
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.timeout('30 seconds')),
  )

  it.effect('refuses an agent the send, whatever the transport', () =>
    Effect.gen(function* () {
      const where = yield* scratch
      const carried: Array<ProvisionDelivery> = []
      const sender = yield* senderInstallation({
        ...where.sender,
        env: { NOTRECODE_SECRET_MISTRAL_API_KEY: sentinel },
        machines: () => [],
        // A transport that would carry anything it is handed: an agent is refused before it is reached.
        transport: { id: 'recording', deliver: delivery => Effect.sync(() => carried.push(delivery)) },
      })
      yield* addAccount(sender.kernel)
      const failed = yield* refusal(sender.kernel.invoke(accountsProvisionSend, { receipt: 'prv_0000000000000000' }).pipe(withInvocation(agent)))
      assert.strictEqual(failed.reason, 'agent-refused')
      assert.deepStrictEqual(carried, [])
    }).pipe(Effect.provide(NodeServices.layer), Effect.timeout('30 seconds')),
  )
})
