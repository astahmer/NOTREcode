import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type NotificationEvent, notifyPublish, PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { Clock, ConfigProvider, Duration, Effect, FileSystem, Layer, Logger, Option, Path, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { capabilitiesAccept, capabilitiesGrant, capabilitiesRevoke, FederatedRequest, Invitation } from '../../federation/src/contracts.ts'
import { type Installation, startInstallation } from '../../federation/src/node.ts'
import { allowPeerOperations } from '../../federation/src/peer-contracts.ts'
import { type Account, accountsAdd } from '../src/contracts.ts'
import { type DeviceLoginView, deviceLoginPeerAccess, deviceLoginPeerIngress, relayDeviceLogin, startRelayedDeviceLogin } from '../src/device-login-peer.ts'
import { deviceLoginWaitingKind } from '../src/device-login-notification.ts'
import { type AiAccountsOptions, aiAccountsPlugin } from '../src/plugin.ts'
import { ProvisionFailure } from '../src/provision-contracts.ts'
import { accountProvisionResourceOf, GrantedCapability, type ProvisionPeerAuthority } from '../src/provision-transport-federation.ts'

/**
 * The relay chunk: a target prints a device challenge with its own official CLI, and only the page and the one-time code
 * cross the signed channel the two installations already answer on — to the owner who approved that machine, while the
 * login waits, and never again. Two real installations, two sqlite files, two loopback ports and two installation keys:
 * the source starts one login through `peers.accounts.deviceLoginStart` under the one invitation the target's owner
 * issued for the three verbs, reads the challenge back through `...Read`, and the login completes only because the CLI
 * itself said so. The CLI is the repository's device-login fixture, standing where the trusted configured binary stands,
 * so no test contacts a provider.
 */

/** The code the fixture prints: a person reads it off a screen, and no store, notice, trace or log may carry it. */
const fixtureCode = 'WXYZ-2345'
/** A token-like run a CLI might print: nothing this relay produces may carry it either. */
const tokenSentinel = 'gho_DEVICERELAYmustnotleak0123456789'

const fixture = new URL('./fixtures/fake-device-login.mjs', import.meta.url).pathname

/** No test may start a real subscription CLI: every kind points at a binary that does not exist. */
const noClis: NonNullable<AiAccountsOptions['cli']> = {
  claude: { binary: '/nonexistent/claude' },
  codex: { binary: '/nonexistent/codex' },
  opencode: { binary: '/nonexistent/opencode' },
  copilot: { binary: '/nonexistent/copilot' },
  vibe: { binary: '/nonexistent/vibe' },
}

const as = (id: string, kind: 'human' | 'agent' = 'human'): Invocation => ({ participant: { id, kind }, scope: {}, correlationId: `corr-${id}` })

/**
 * A case on Node, with Copilot's credentials unset: the Codex login scrubs only Codex's own, the fixture refuses every one,
 * and a CI runner exports `GITHUB_TOKEN`, which would reach the start and the status check alike.
 */
const onNode = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(
    withEnvironment(
      [
        ['COPILOT_GITHUB_TOKEN', undefined],
        ['GH_TOKEN', undefined],
        ['GITHUB_TOKEN', undefined],
      ],
      effect,
    ),
    NodeServices.layer,
  )

/** The fixture reads its behaviour from its environment (`undefined` unsets a name); the child inherits it, and no later test sees it. */
const withEnvironment = <A, E, R>(entries: ReadonlyArray<readonly [string, string | undefined]>, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const saved = entries.map(([name]) => [name, globalThis.process.env[name]] as const)
      for (const [name, value] of entries) {
        if (value === undefined) delete globalThis.process.env[name]
        else globalThis.process.env[name] = value
      }
      return saved
    }),
    () => effect,
    saved =>
      Effect.sync(() => {
        for (const [name, value] of saved) {
          if (value === undefined) delete globalThis.process.env[name]
          else globalThis.process.env[name] = value
        }
      }),
  )

/**
 * Who called the peer-facing login, read from the signed request the target's own federation app authenticated: the same
 * read the product binding supplies, never a field of the input.
 */
const peerAuthority: ProvisionPeerAuthority = Effect.gen(function* () {
  const request = yield* Effect.serviceOption(FederatedRequest)
  const invocation = yield* CurrentInvocation
  if (Option.isNone(request))
    return yield* new ProvisionFailure({
      reason: 'not-owner',
      message: 'a relayed device login only arrives over a signed peer channel, and this call came from here',
      hint: 'Call it through `peers.call` from the installation the target granted, or run `notre accounts login` here.',
    })

  const capability = Option.getOrUndefined(
    Option.flatMap(Option.fromNullishOr(request.value.capability), signed => Schema.decodeUnknownOption(GrantedCapability)(signed.capability)),
  )
  return { installation: request.value.installation, participant: invocation.participant.id, capability }
})

/** An installation's ai-accounts over its own profile root, with the secret chain its setup resolves. */
const accountsFor = (options: { readonly root: string }) => {
  const plugin = aiAccountsPlugin({ profilesRoot: options.root, cli: noClis, probeOnSelect: false })
  const secrets = layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))))
  return definePlugin({ id: plugin.id, version: plugin.version, operations: plugin.operations ?? [], setup: Effect.provide(plugin.setup, secrets) })
}

type DeviceLoginIngress = Effect.Success<ReturnType<typeof deviceLoginPeerIngress>>

/** The target mounts the relay's peer-facing half: its three operations, their guards, and the allowlist entries. */
const ingressPlugin = (ingress: DeviceLoginIngress) =>
  definePlugin({
    id: 'fixture-device-login-ingress',
    version: '1.0.0',
    operations: [...ingress.operations],
    setup: Effect.succeed([...ingress.contributions, allowPeerOperations({ name: 'ai-accounts-device-login', entries: deviceLoginPeerAccess })]),
  })

/**
 * The neutral notification contract over a store in memory, keyed the way a center keys it — `(producer, kind, eventId)`
 * is the idempotency key — so a repeated start is one notice and not a second row.
 */
const notificationCapture = () => {
  const accepted: Array<NotificationEvent> = []
  const seen = new Set<string>()
  const plugin = definePlugin({
    id: 'fixture-device-login-notices',
    version: '1.0.0',
    operations: [notifyPublish],
    setup: Effect.succeed([
      contribute(notifyPublish).impl({
        name: 'capture',
        strength: 'default',
        run: input =>
          Effect.sync(() => {
            const key = `${input.producer}\u0000${input.kind}\u0000${input.eventId}`
            if (!seen.has(key)) {
              seen.add(key)
              accepted.push(input)
            }
            return PublishReceipt.make({ _tag: 'Accepted' })
          }),
      }),
    ]),
  })
  return { plugin, accepted }
}

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-device-login-' })

  return {
    root,
    home: (name: string) => ({ database: path.join(root, `${name}.db`), profiles: path.join(root, `profiles-${name}`) }),
  }
})

const overTheWire = <A, I>(schema: Schema.Codec<A, I>, value: A): A => Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(value))

/** The target's owner grants the asking installation all three verbs, in one invitation, on one resource. */
const grantAll = (options: { readonly target: Installation; readonly source: Installation; readonly resource: string }) =>
  Effect.gen(function* () {
    const invitation = yield* options.target.kernel
      .invoke(capabilitiesGrant, {
        resource: options.resource,
        grantee: options.source.did,
        operations: ['peers.accounts.deviceLoginStart', 'peers.accounts.deviceLoginRead', 'peers.accounts.deviceLoginCancel'],
        ttlMs: 3_600_000,
      })
      .pipe(withInvocation(as(options.target.did)))
    yield* options.source.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation)).pipe(withInvocation(as(options.source.did)))

    return invitation.capability.capability.id
  })

/**
 * Every live fixture process this test process started: a login that stopped leaves nothing behind. Keyed on the parent,
 * so a concurrent run of the same fixture in another process never counts.
 */
const fixtureRows = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(ChildProcess.make('ps', ['-A', '-o', 'pid=,ppid=,args='], { stdin: 'ignore' }))
  const [code, out] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })
  if (Number(code) !== 0) return yield* Effect.die(`ps exited ${code}`)

  return out
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.includes('fake-device-login.mjs'))
    .map(line => line.split(/\s+/))
    .filter(fields => fields[1] === String(globalThis.process.pid))
    .map(fields => fields[0] ?? '')
}).pipe(Effect.orDie)

/** The one signal this test sends a login: the fixture answers it, so the adapter's own confirmation runs. */
const signalFixture = (pid: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('kill', ['-TERM', pid], { stdin: 'ignore' }))
    return yield* handle.exitCode
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie)

/** Real-clock wait for a claim about a child process: the assertion waits for the claim, it never sleeps first. */
const eventually = <A, R>(read: Effect.Effect<A, never, R>, done: (value: A) => boolean, claim: string) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced(Duration.millis(20)) }),
    Effect.timeoutOption(Duration.seconds(10)),
    Effect.flatMap(result => (Option.isSome(result) ? Effect.succeed(result.value) : Effect.sync(() => assert.fail(claim)))),
  )

/** The state a read reports, re-read until it is terminal: the session changes on the target's own clock. */
const untilState = <E, R>(read: Effect.Effect<DeviceLoginView, E, R>, state: DeviceLoginView['state']) =>
  eventually(Effect.orDie(read), view => view.state === state, `the login never reached ${state}`)

/** Everything a logged line said while one effect ran. */
const withLogs = <A, E, R>(effect: Effect.Effect<A, E, R>, logs: Array<string>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Logger.CurrentLoggers, new Set([Logger.make(options => logs.push(String(options.message)))]))

describe('a device login is relayed to the target’s owner, and its challenge goes nowhere else', () => {
  it.live(
    'starts once, answers one notice, reads the challenge only while waiting, and completes through the CLI itself',
    () =>
      onNode(
        Effect.scoped(
          Effect.gen(function* () {
            const where = yield* scratch
            const receiver = notificationCapture()
            const ingress = yield* deviceLoginPeerIngress({
              localDeviceId: 'device-linux',
              peerAuthority,
              binaryOf: () => Option.some(fixture),
              spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            })
            const target = yield* startInstallation({
              databasePath: where.home('target').database,
              plugins: [accountsFor({ root: where.home('target').profiles }), ingressPlugin(ingress)],
            })
            const resource = accountProvisionResourceOf({ owner: target.did, deviceId: 'device-linux' })
            const source = yield* startInstallation({ databasePath: where.home('source').database, plugins: [receiver.plugin] })
            const added = yield* target.kernel.invoke(accountsAdd, { id: 'codex-linux', kind: 'codex' }).pipe(withInvocation(as(target.did)))
            assert.strictEqual(added.kind, 'codex')
            const invitation = yield* grantAll({ target, source, resource })
            const now = yield* Clock.currentTimeMillis
            const ask = {
              resource,
              receipt: 'prv_0123456789abcdef',
              digest: 'a'.repeat(64),
              provider: 'codex' as const,
              account: 'codex-linux',
              expiresAt: now + Duration.toMillis(Duration.minutes(5)),
            }
            const logs: Array<string> = []
            const relay = <A, E>(effect: Effect.Effect<A, E, Kernel>) =>
              effect.pipe(Effect.provideService(Kernel, source.kernel), withInvocation(as(source.did)))
            const fixtureEnv = [
              ['FAKE_DEVICE_LOGIN_MODE', 'hang'],
              ['FAKE_DEVICE_LOGIN_EXPECT_HOME', ''],
              ['FAKE_DEVICE_LOGIN_CODE', fixtureCode],
              ['FAKE_DEVICE_LOGIN_SENTINEL', tokenSentinel],
            ] as const

            // One start: the target's own CLI prints a challenge, and the owner is told one login waits.
            const started = yield* withEnvironment(fixtureEnv, withLogs(startRelayedDeviceLogin({ ask, participant: source.did }).pipe(relay), logs))
            assert.strictEqual(started.view.state, 'waiting')
            assert.isTrue(started.notified)
            assert.strictEqual(started.view.challenge, undefined, 'a start never carries the challenge itself')
            const [notice] = receiver.accepted
            if (notice === undefined) return yield* Effect.die('no notice')
            assert.strictEqual(notice.kind, deviceLoginWaitingKind.id)
            assert.deepStrictEqual(notice.audience, { _tag: 'Participant', participant: source.did })
            assert.deepStrictEqual(notice.payload, { receipt: ask.receipt, account: ask.account, provider: 'codex' })
            assert.include(notice.body, ask.receipt)
            assert.include(notice.body, 'notre accounts login codex-linux')
            // A notice is not a place to read a code, a page, an identity or to press an approval.
            assert.notInclude(JSON.stringify(notice), fixtureCode)
            assert.notInclude(JSON.stringify(notice), tokenSentinel)
            assert.notInclude(JSON.stringify(notice), 'https://')
            assert.deepStrictEqual(notice.actions, [])
            assert.strictEqual(notice.url, undefined)

            // The same receipt again is the same login: one child, one notice, the same state.
            const repeated = yield* withEnvironment(fixtureEnv, relay(relayDeviceLogin.start(ask)))
            assert.strictEqual(repeated.state, 'waiting')
            assert.lengthOf(receiver.accepted, 1, 'a repeated start is not a second notice')
            assert.lengthOf(yield* fixtureRows, 1, 'a repeated start is not a second CLI')

            // The same receipt asking for another plan, or a second login on the same account, is refused: not a new child.
            const conflict = yield* Effect.flip(relay(relayDeviceLogin.start({ ...ask, digest: 'c'.repeat(64) })))
            assert.include(conflict.message, 'another plan digest')
            const busy = yield* Effect.flip(relay(relayDeviceLogin.start({ ...ask, receipt: 'prv_ffffffffffffffff' })))
            assert.include(busy.message, 'already has a login waiting')
            assert.lengthOf(yield* fixtureRows, 1, 'a refused start spawns nothing')

            // The challenge is read back by the same principal that started it, and only while the login waits.
            const waiting = yield* relay(relayDeviceLogin.read(ask))
            assert.deepStrictEqual(waiting.challenge, { verificationUri: 'https://auth.openai.com/codex/device', userCode: fixtureCode })
            assert.strictEqual(waiting.state, 'waiting')

            // Another participant of the same installation started nothing and reads nothing.
            const stranger = yield* source.participant('stranger')
            const denied = yield* Effect.flip(relayDeviceLogin.read(ask).pipe(Effect.provideService(Kernel, source.kernel), withInvocation(as(stranger.id))))
            assert.notInclude(JSON.stringify(denied), fixtureCode)
            assert.match(`${denied.message} ${denied.hint}`, /capability|grant/u)

            // The owner approves the code in the browser and the CLI says so itself: the login completes.
            const [child] = yield* fixtureRows
            assert.isString(child)
            yield* signalFixture(child ?? '')
            const completed = yield* untilState(relay(relayDeviceLogin.read(ask)), 'completed')
            assert.strictEqual(completed.confirmed, 'status')
            assert.strictEqual(completed.challenge, undefined, 'a completed login hands out no code')
            assert.lengthOf(yield* fixtureRows, 0, 'the CLI stopped once it was done')

            // A receipt the target never saw is a lost session that names the one next step, never a new login.
            const lost = yield* Effect.flip(relay(relayDeviceLogin.read({ ...ask, receipt: 'prv_fedcba9876543210' })))
            assert.include(lost.hint, 'approve')

            // A second login, cancelled by its owner: the child stops and the challenge stops being readable.
            const second = { ...ask, receipt: 'prv_0011223344556677' }
            const startedAgain = yield* withEnvironment(fixtureEnv, relay(relayDeviceLogin.start(second)))
            assert.strictEqual(startedAgain.state, 'waiting')
            const cancelled = yield* relay(relayDeviceLogin.cancel(second))
            assert.strictEqual(cancelled.state, 'cancelled')
            const afterCancel = yield* relay(relayDeviceLogin.read(second))
            assert.strictEqual(afterCancel.state, 'cancelled')
            assert.strictEqual(afterCancel.challenge, undefined)
            yield* eventually(fixtureRows, rows => rows.length === 0, 'a cancelled login left its CLI running')

            // The owner withdraws the invitation: the next read stops at the target, before any state is answered.
            yield* target.kernel.invoke(capabilitiesRevoke, { resource, capabilityId: invitation, confirm: true }).pipe(withInvocation(as(target.did)))
            const revoked = yield* Effect.flip(relay(relayDeviceLogin.read(ask)))
            assert.match(`${revoked.message} ${revoked.hint}`, /revoked|capability/u)

            // Nothing persisted a code: no row, no file in the profile home, and no line the login logged.
            const fs = yield* FileSystem.FileSystem
            const decoder = new TextDecoder()
            const stored = decoder.decode(yield* fs.readFile(where.home('target').database).pipe(Effect.orDie))
            assert.notInclude(stored, fixtureCode)
            assert.notInclude(stored, tokenSentinel)
            assert.deepStrictEqual(yield* fs.readDirectory(added.profileDir ?? where.root).pipe(Effect.orDie), [])
            assert.notInclude(logs.join('\n'), fixtureCode)
            assert.notInclude(logs.join('\n'), tokenSentinel)
            // The waiting read is the one place the code lives: no other answer, notice or line carries it.
            assert.notInclude(JSON.stringify([started, completed, afterCancel, ...receiver.accepted]), fixtureCode)
            assert.notInclude(JSON.stringify([started, completed, afterCancel, ...receiver.accepted]), tokenSentinel)
            assert.include(waiting.challenge?.userCode ?? '', fixtureCode)
          }),
        ),
      ),
    // Two installations, two loopback servers, several `ps` reads and a real child process.
    30_000,
  )

  it.live(
    'never marks a login successful: a page outside the documented flow, an unanswered code, and a provider without one',
    () =>
      onNode(
        Effect.scoped(
          Effect.gen(function* () {
            const where = yield* scratch
            const receiver = notificationCapture()
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
            const ingress = yield* deviceLoginPeerIngress({
              localDeviceId: 'device-linux',
              peerAuthority,
              binaryOf: () => Option.some(fixture),
              spawner,
            })
            const target = yield* startInstallation({
              databasePath: where.home('target').database,
              plugins: [accountsFor({ root: where.home('target').profiles }), ingressPlugin(ingress)],
            })
            const resource = accountProvisionResourceOf({ owner: target.did, deviceId: 'device-linux' })
            const source = yield* startInstallation({ databasePath: where.home('source').database, plugins: [receiver.plugin] })
            const account: Account = yield* target.kernel.invoke(accountsAdd, { id: 'codex-linux', kind: 'codex' }).pipe(withInvocation(as(target.did)))
            assert.strictEqual(account.kind, 'codex')
            yield* grantAll({ target, source, resource })
            const relay = <A, E>(effect: Effect.Effect<A, E, Kernel>) =>
              effect.pipe(Effect.provideService(Kernel, source.kernel), withInvocation(as(source.did)))
            const now = yield* Clock.currentTimeMillis
            const ask = {
              resource,
              receipt: 'prv_89abcdef01234567',
              digest: 'b'.repeat(64),
              provider: 'codex' as const,
              account: 'codex-linux',
              expiresAt: now + Duration.toMillis(Duration.minutes(5)),
            }

            // A page the flow does not document is refused by the adapter, so the session never waits for anyone.
            yield* withEnvironment(
              [
                ['FAKE_DEVICE_LOGIN_MODE', 'malformed-url'],
                ['FAKE_DEVICE_LOGIN_EXPECT_HOME', ''],
                ['FAKE_DEVICE_LOGIN_CODE', fixtureCode],
              ],
              relay(relayDeviceLogin.start(ask)),
            )
            const refused = yield* untilState(relay(relayDeviceLogin.read(ask)), 'refused')
            assert.strictEqual(refused.challenge, undefined)
            assert.notInclude(JSON.stringify(refused), 'SECRETmustnotleak')
            assert.lengthOf(receiver.accepted, 0, 'nothing waits, so nobody is told')

            // A code nobody approves stops at its own expiry: the session ends without a login.
            const unanswered = { ...ask, receipt: 'prv_aaaabbbbccccdddd', expiresAt: (yield* Clock.currentTimeMillis) + 1_500 }
            yield* withEnvironment(
              [
                ['FAKE_DEVICE_LOGIN_MODE', 'hang'],
                ['FAKE_DEVICE_LOGIN_EXPECT_HOME', ''],
                ['FAKE_DEVICE_LOGIN_CODE', fixtureCode],
              ],
              Effect.tap(relay(relayDeviceLogin.start(unanswered)), v => Effect.sync(() => console.error('UNANSWERED', JSON.stringify(v)))),
            )
            const expired = yield* untilState(relay(relayDeviceLogin.read(unanswered)), 'expired')
            assert.strictEqual(expired.challenge, undefined)
            yield* eventually(fixtureRows, rows => rows.length === 0, 'an unanswered login left its CLI running')

            // A provider whose official CLI has no device flow is stated, never invented.
            yield* target.kernel.invoke(accountsAdd, { id: 'claude-linux', kind: 'claude' }).pipe(withInvocation(as(target.did)))
            const unsupported = yield* Effect.flip(
              relay(relayDeviceLogin.start({ ...ask, receipt: 'prv_eeeeffff00001111', provider: 'claude', account: 'claude-linux' })),
            )
            assert.include(unsupported.message, 'no device-code sign-in')
            assert.include(unsupported.hint, 'notre accounts login claude-linux')
          }),
        ),
      ),
    30_000,
  )
})
