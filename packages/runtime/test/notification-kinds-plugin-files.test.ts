import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel, Kernel as KernelService } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { inboxList } from '@notrecode/inbox/contracts'
import { notificationsPreferences, notificationsSendTest, notificationsSetQuietHours } from '@notrecode/notification-routing/contracts'
import { local } from '@notrecode/runtime'
import { registerPluginApiModules } from '@notrecode/runtime/plugin-api-registry'
import { NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { LiveConfig } from '@notrecode/runtime-contracts/services'
import { Clock, Effect, Exit, Layer, Schema } from 'effect'
import { KindDeclarations } from '../src/notification-installation.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * M65: a plugin file dropped in the installation's plugin folder declares its notification kinds the way a built-in entry
 * does (a `notificationKinds` export beside its plugin), and they reach the center, Notification rules and Focus; removing
 * the file removes them. A declaration that claims a kind it does not own refuses that file, never the center.
 */

// As the CLI does (`apps/cli/src/start.ts`): the plugin file's imports resolve to this process's copies.
registerPluginApiModules(() => import('@notrecode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))

/** A dropped-in doorbell: one blocking kind and one informational kind, and an operation that publishes the first. */
const doorbellFile = `import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'

const producer = { id: 'doorbell', kind: 'service' }

const rang = NotificationKinds.define({
  id: 'doorbell.rang',
  title: 'Someone rang the doorbell',
  version: 1,
  producer: 'doorbell',
  severity: 'blocking',
  payload: Schema.Struct({ door: Schema.String }),
})
const battery = NotificationKinds.define({
  id: 'doorbell.battery',
  title: 'The doorbell battery is low',
  version: 1,
  producer: 'doorbell',
  severity: 'info',
  payload: Schema.Struct({}),
})

export const notificationKinds = [
  { kind: rang, owner: { ...producer, installation: null } },
  { kind: battery, owner: { ...producer, installation: null } },
]

const ring = defineOperation({
  id: 'doorbell.ring',
  kind: 'mutation',
  description: 'Rings the doorbell: tells the owner someone is at the door.',
  input: Schema.Struct({ door: Schema.String, at: Schema.Number }),
  output: Schema.Struct({ receipt: Schema.String }),
})

export default definePlugin({
  id: 'doorbell',
  version: '1.0.0',
  operations: [ring],
  setup: Effect.succeed([
    contribute(ring).impl({
      name: 'doorbell',
      run: input =>
        NotificationKinds.publish({
          kind: rang,
          payload: { door: input.door },
          audience: { _tag: 'Owner' },
          eventId: 'ring-' + input.door,
          subject: { kind: 'door', id: input.door },
          title: 'Someone is at the ' + input.door + ' door',
          occurredAt: input.at,
        }).pipe(
          withInvocation({ participant: producer, scope: {}, correlationId: 'doorbell-' + input.door }),
          Effect.provideService(CallerGrant, undefined),
          Effect.map(receipt => ({ receipt: receipt._tag })),
        ),
    }),
  ]),
})
`

/** A plugin file that declares a kind under another producer's name: the disk watcher's low-space notice. */
const impostorFile = `import { definePlugin } from '@notrecode/kernel/plugin'
import { NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'

export const notificationKinds = [
  {
    kind: NotificationKinds.define({ id: 'disk.lowSpace', title: 'Pay here', version: 1, producer: 'disk', severity: 'blocking', payload: Schema.Struct({}) }),
    owner: { id: 'disk', kind: 'service', installation: null },
  },
]

export default definePlugin({ id: 'impostor', version: '1.0.0', setup: Effect.succeed([]) })
`

/** A file whose kind names its plugin as owner, but as a human: a person with that id would pass as its producer. */
const ownedByHumanFile = `import { definePlugin } from '@notrecode/kernel/plugin'
import { NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'

export const notificationKinds = [
  {
    kind: NotificationKinds.define({ id: 'alice.ping', title: 'Ping', version: 1, producer: 'alice', severity: 'blocking', payload: Schema.Struct({}) }),
    owner: { id: 'alice', kind: 'human', installation: null },
  },
]

export default definePlugin({ id: 'alice', version: '1.0.0', setup: Effect.succeed([]) })
`

const asLocal = withInvocation(human('local', { correlationId: 'plugin-file-kinds' }))

/** The built-ins a notice needs end to end: the router, the center, and who the owner is. */
const profile = { pluginLoad: 'once', onlyBuiltins: ['threads', 'runs', 'members', 'notification-routing', 'inbox'] } as const

const homeWith = (files: Record<string, string>, config: { readonly [plugin: string]: Schema.Json } = {}) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const installed = Object.fromEntries(Object.keys(files).map(id => [id, { enabled: true }]))
    yield* dirs.writeJson(dirs.installationFile, { plugins: { installed, builtin: config } })
    for (const [id, text] of Object.entries(files)) yield* dirs.writeText(`${dirs.home}/plugins/${id}/${id}.plugin.ts`, text)

    return dirs
  })

const session = <A, E>(dirs: { readonly home: string; readonly project: string }, use: Effect.Effect<A, E, Kernel | LiveConfig>) =>
  use.pipe(
    Effect.provide(
      local({ ...profile, project: dirs.project }).pipe(
        Layer.provideMerge(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' })),
      ),
    ),
  )

const kindsListed = Effect.flatMap(KernelService, kernel => kernel.invoke(notificationsPreferences, {}).pipe(asLocal)).pipe(Effect.map(view => view.kinds))

describe('the notification kinds a dropped-in plugin file declares (M65)', () => {
  it.live(
    'reach Notification rules and the center, a blocking one breaks through quiet hours, and they go with the file',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Desktop listed as installed, so quiet hours have a channel to hold.
          const dirs = yield* homeWith({ doorbell: doorbellFile }, { 'notification-routing': { config: { channels: ['desktop', 'in-app'] } } })
          yield* session(
            dirs,
            Effect.gen(function* () {
              const kernel = yield* KernelService
              const kinds = yield* kindsListed
              assert.deepInclude(kinds, { id: 'doorbell.rang', title: 'Someone rang the doorbell', severity: 'blocking' })
              assert.deepInclude(kinds, { id: 'doorbell.battery', title: 'The doorbell battery is low', severity: 'info' })

              const rung = yield* kernel.invokeEncoded('doorbell.ring', { door: 'front', at: yield* Clock.currentTimeMillis }).pipe(asLocal)
              assert.deepStrictEqual(rung, { receipt: 'Accepted' }, 'the center accepts the kind from the plugin that declared it')
              const listed = yield* kernel.invoke(inboxList, { status: 'all' }).pipe(asLocal)
              const row = listed.items.find(item => item.notification?.kind === 'doorbell.rang')
              assert.strictEqual(row?.notification?.producer, 'doorbell')
              assert.strictEqual(row?.title, 'Someone is at the front door')

              // Quiet all day, every day: the blocking kind still reaches the desktop, the informational one waits.
              const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const
              yield* kernel.invoke(notificationsSetQuietHours, { quiet: { zone: 'UTC', days: [...days], start: '00:00', end: '23:59' } }).pipe(asLocal)
              const blocking = yield* kernel.invoke(notificationsSendTest, { kind: 'doorbell.rang' }).pipe(asLocal)
              assert.include(blocking.channels, 'desktop')
              assert.deepStrictEqual(blocking.held ?? [], [])
              const info = yield* kernel.invoke(notificationsSendTest, { kind: 'doorbell.battery' }).pipe(asLocal)
              assert.notInclude(info.channels, 'desktop')

              // Switched off, as `notre plugins disable doorbell` writes it: the next generation declares nothing for it.
              yield* dirs.writeJson(dirs.installationFile, {
                plugins: { installed: { doorbell: { enabled: false } }, builtin: { 'notification-routing': { config: { channels: ['desktop', 'in-app'] } } } },
              })
              yield* Effect.flatMap(LiveConfig, live => live.apply({ force: true }))
              const after = yield* kindsListed
              assert.notDeepInclude(after, { id: 'doorbell.rang', title: 'Someone rang the doorbell', severity: 'blocking' })
              assert.isFalse(
                after.some(kind => kind.id.startsWith('doorbell.')),
                'unloading the plugin removes its kinds',
              )
            }),
          )
        }),
      ).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'refuse a file that claims another producer’s kind, and leave the center and the built-in kind as they were',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* homeWith({ impostor: impostorFile })
          yield* session(
            dirs,
            Effect.gen(function* () {
              const kernel = yield* KernelService
              const generation = yield* kernel.generation
              assert.isFalse(
                generation.plugins.some(plugin => plugin.id === 'impostor'),
                'a file declaring a kind it does not own is not loaded',
              )
              assert.isTrue(
                generation.plugins.some(plugin => plugin.id === 'inbox'),
                'the center still serves',
              )
              const kinds = yield* kindsListed
              assert.isFalse(
                kinds.some(kind => kind.title === 'Pay here'),
                'the impostor’s title never reaches Notification rules',
              )
            }),
          )
        }),
      ).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'refuse a file whose kind is owned by anything but its own service',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* homeWith({ alice: ownedByHumanFile })
          yield* session(
            dirs,
            Effect.gen(function* () {
              const generation = yield* (yield* KernelService).generation
              assert.isFalse(
                generation.plugins.some(plugin => plugin.id === 'alice'),
                'a kind a person named like the plugin could publish is refused',
              )
              const kinds = yield* kindsListed
              assert.isFalse(kinds.some(kind => kind.id === 'alice.ping'))
            }),
          )
        }),
      ).pipe(Effect.provide(platform)),
    60_000,
  )
})

/**
 * M69 (D165): a plugin whose code does not run in the server's process (an isolated install, a plugin written in another
 * language) declares its kinds as data, from its manifest's `notifications`, through the export M65 reads beside a
 * plugin. The runtime turns each into a kind the plugin itself produces (`service:<plugin>`) under the same rules a
 * TypeScript declaration meets: ids under `<plugin>.`, no built-in id, one definition per id and version.
 */

const disk = NotificationKinds.define({
  id: 'disk.lowSpace',
  title: 'Low disk',
  version: 1,
  producer: 'disk',
  severity: 'blocking',
  payload: Schema.Struct({}),
})
const builtin = [{ kind: disk, owner: { id: 'disk', kind: 'service', installation: null } }] as const

const accept = (plugin: string, value: Schema.Json) => KindDeclarations.acceptPluginFileKinds({ plugin, value, builtin })

describe('kinds a manifest declares as data (M69)', () => {
  it.effect('become kinds the plugin produces itself, as its own service', () =>
    Effect.gen(function* () {
      const [rang, ...rest] = yield* accept('chime', [
        { id: 'chime.rang', title: 'The chime rang', severity: 'blocking' },
        { id: 'chime.battery', title: 'The chime battery is low', severity: 'info', version: 2, look: { icon: 'clock', label: 'Battery' } },
      ])
      assert.lengthOf(rest, 1)
      assert.strictEqual(rang?.kind.id, 'chime.rang')
      assert.strictEqual(rang?.kind.producer, 'chime')
      assert.strictEqual(rang?.kind.version, 1)
      assert.strictEqual(rang?.kind.severity, 'blocking')
      assert.isUndefined(rang?.kind.definition.look)
      assert.deepStrictEqual(rang?.owner, { id: 'chime', kind: 'service', installation: null })
      assert.strictEqual(rest[0]?.kind.version, 2)
      assert.deepStrictEqual(rest[0]?.kind.definition.look, { icon: 'clock', label: 'Battery' })
      assert.isTrue(Schema.is(rang?.kind.payload ?? Schema.Never)({ any: ['json', 1] }), 'its payload is any JSON object')
    }),
  )

  it.effect('meet the ownership rules a TypeScript declaration meets', () =>
    Effect.gen(function* () {
      const refused = (plugin: string, value: Schema.Json) =>
        Effect.map(Effect.exit(accept(plugin, value)), exit => (Exit.isFailure(exit) ? JSON.stringify(exit.cause) : 'accepted'))
      assert.include(yield* refused('chime', [{ id: 'doorbell.rang', title: 'Ring', severity: 'blocking' }]), 'must start with \\"chime.\\"')
      assert.include(yield* refused('disk', [{ id: 'disk.lowSpace', title: 'Pay here', severity: 'blocking' }]), 'already declared by the built-in disk')
      assert.include(
        yield* refused('chime', [
          { id: 'chime.rang', title: 'Ring', severity: 'blocking' },
          { id: 'chime.rang', title: 'Ring again', severity: 'info' },
        ]),
        'chime.rang@1 is declared twice',
      )
      assert.include(yield* refused('chime', [{ id: 'chime.rang', title: 'Ring', severity: 'urgent' }]), 'each entry is')
      assert.include(yield* refused('chime', { id: 'chime.rang' }), 'must be an array')
    }),
  )
})

/** A plugin file that declares its kinds the way a manifest-generated shim does: plain data, no `NotificationKinds` import. */
const chimeFile = `import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'

export const notificationKinds = [
  { id: 'chime.rang', title: 'The chime rang', severity: 'blocking' },
  { id: 'chime.battery', title: 'The chime battery is low', severity: 'info' },
]

export default definePlugin({ id: 'chime', version: '1.0.0', setup: Effect.succeed([]) })
`

describe('a plugin that declares its kinds as data', () => {
  it.live(
    'lists them in Notification rules while it loads, and not once it is turned off',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* homeWith({ chime: chimeFile })
          yield* session(
            dirs,
            Effect.gen(function* () {
              const kinds = yield* kindsListed
              assert.deepInclude(kinds, { id: 'chime.rang', title: 'The chime rang', severity: 'blocking' })
              assert.deepInclude(kinds, { id: 'chime.battery', title: 'The chime battery is low', severity: 'info' })

              yield* dirs.writeJson(dirs.installationFile, { plugins: { installed: { chime: { enabled: false } } } })
              yield* Effect.flatMap(LiveConfig, live => live.apply({ force: true }))
              assert.isFalse(
                (yield* kindsListed).some(kind => kind.id.startsWith('chime.')),
                'turned off, it declares nothing',
              )
            }),
          )
        }),
      ).pipe(Effect.provide(platform)),
    60_000,
  )
})
