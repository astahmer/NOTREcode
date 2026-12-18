import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type NotificationEvent, notifyPublish, notifyResolve, type ResolveEvent } from '@notrecode/runtime-contracts/notifications'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Ref } from 'effect'
import { secretsGrantsApprove, secretsGrantsPropose, secretsGrantsRevoke } from '../src/contracts.ts'
import { makeSecretSharingPlugin } from '../src/index.ts'
import { secretGrantProposedKind } from '../src/notification.ts'

const sentinel = 'sentinel-discord-token-41b7e2'

const as = (id: string, kind: 'human' | 'agent' = 'human'): Invocation => ({ participant: { id, kind }, scope: {}, correlationId: `corr-${id}` })
const owner = as('local')
const agent = as('claude', 'agent')

interface Published {
  readonly event: NotificationEvent
  readonly by: string
}

interface Received {
  readonly published: Ref.Ref<ReadonlyArray<Published>>
  readonly resolved: Ref.Ref<ReadonlyArray<ResolveEvent>>
}

/** A stand-in receiver (not the inbox): records each event and who published it. */
const recordingReceiver = (received: Received) =>
  definePlugin({
    id: 'recording-receiver',
    version: '1',
    operations: [notifyPublish, notifyResolve],
    setup: Effect.succeed([
      contribute(notifyPublish).impl({
        name: 'record',
        run: event =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            yield* Ref.update(received.published, all => [...all, { event, by: invocation.participant.id }])

            return { _tag: 'Accepted' as const }
          }),
      }),
      contribute(notifyResolve).impl({
        name: 'record',
        run: input => Ref.update(received.resolved, all => [...all, input]).pipe(Effect.as({ _tag: 'Accepted' as const })),
      }),
    ]),
  })

const sharingWithSecret = () => {
  const plugin = makeSecretSharingPlugin()
  const secrets = layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_SECRET_DISCORD_TOKEN: sentinel } }))))
  return definePlugin({ id: plugin.id, version: plugin.version, operations: plugin.operations ?? [], setup: plugin.setup.pipe(Effect.provide(secrets)) })
}

const scenario = (title: string, body: (kernel: KernelShape, received: Received) => Effect.Effect<void, unknown>) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notre-secret-notify-' }), 'owner.sqlite')
      const received: Received = { published: yield* Ref.make<ReadonlyArray<Published>>([]), resolved: yield* Ref.make<ReadonlyArray<ResolveEvent>>([]) }
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([recordingReceiver(received), sharingWithSecret()])
        yield* body(kernel, received)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

const propose = (kernel: KernelShape) =>
  kernel
    .invoke(secretsGrantsPropose, { secret: 'DISCORD_TOKEN', machine: 'did:key:z6MkBuildBox', machineLabel: 'build-box', scope: 'bridge' })
    .pipe(withInvocation(agent))

describe('secrets.grant-proposed notification', () => {
  scenario('a proposal publishes one owner card with Approve and Deny, naming the alias but never its value', (kernel, received) =>
    Effect.gen(function* () {
      const proposed = yield* propose(kernel)
      const published = yield* Ref.get(received.published)
      assert.strictEqual(published.length, 1)
      const first = published[0]
      if (first === undefined) return yield* Effect.die('nothing published')
      assert.strictEqual(first.by, 'secret-sharing', 'published as the kind’s producer, not the proposing agent')
      assert.strictEqual(first.event.kind, secretGrantProposedKind.id)
      assert.deepStrictEqual(first.event.audience, { _tag: 'Owner' })
      assert.strictEqual(first.event.subject.id, proposed.grant.id)
      assert.deepStrictEqual(
        first.event.actions.map(action => [action.id, action.operation]),
        [
          ['approve', secretsGrantsApprove.id],
          ['deny', secretsGrantsRevoke.id],
        ],
      )
      assert.include(first.event.title, 'DISCORD_TOKEN')
      assert.include(first.event.title, 'build-box')
      assert.notInclude(JSON.stringify(first.event), sentinel)
    }),
  )

  scenario('proposing the same grant again adds no second card', (kernel, received) =>
    Effect.gen(function* () {
      yield* propose(kernel)
      yield* propose(kernel)
      assert.strictEqual((yield* Ref.get(received.published)).length, 1)
    }),
  )

  scenario('approving the grant closes its card', (kernel, received) =>
    Effect.gen(function* () {
      const proposed = yield* propose(kernel)
      yield* kernel.invoke(secretsGrantsApprove, { id: proposed.grant.id }).pipe(withInvocation(owner))
      const resolved = yield* Ref.get(received.resolved)
      assert.deepStrictEqual(
        resolved.map(each => [each.kind, each.dedupeKey, each.resolution]),
        [[secretGrantProposedKind.id, `secrets.grant-proposed:${proposed.grant.id}`, 'resolved']],
      )
    }),
  )

  scenario('revoking a proposed grant closes its card; a preview leaves it open', (kernel, received) =>
    Effect.gen(function* () {
      const proposed = yield* propose(kernel)
      yield* kernel.invoke(secretsGrantsRevoke, { id: proposed.grant.id }).pipe(withInvocation(owner))
      assert.strictEqual((yield* Ref.get(received.resolved)).length, 0)
      yield* kernel.invoke(secretsGrantsRevoke, { id: proposed.grant.id, confirm: true }).pipe(withInvocation(owner))
      assert.strictEqual((yield* Ref.get(received.resolved)).length, 1)
    }),
  )
})
