import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel, Kernel as KernelService } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { inboxList } from '@notrecode/inbox/contracts'
import { local } from '@notrecode/runtime'
import { registerPluginApiModules } from '@notrecode/runtime/plugin-api-registry'
import { LiveConfig } from '@notrecode/runtime-contracts/services'
import { Clock, Effect, Layer, type Schema } from 'effect'
import { KindDeclarations } from '../src/notification-installation.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * M73: an isolated plugin declares its notification kinds as data (M69), and could not raise them. Its calls into the
 * kernel cross the bridge as whoever called its operation, so the center saw a person, not `service:<plugin>`, and
 * refused every one. The bridge now publishes as the plugin's own service, and only the kinds its manifest declared:
 * never another producer's, never another plugin's.
 */

registerPluginApiModules(() => import('@notrecode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))

/**
 * An isolated plugin's code: it runs in its own process, so it names its kinds with `NotificationKinds.define` only to
 * type its publish; the kinds the center accepts are the ones its shim declares as data.
 */
const entryCode = (options: {
  readonly id: string
  readonly kinds: ReadonlyArray<{
    readonly op: string
    readonly kind: string
    readonly producer: string
    readonly version?: number
    readonly severity?: string
  }>
}) => `
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'

const raises = ${JSON.stringify(options.kinds)}
const operations = raises.map(each =>
  defineOperation({
    id: each.op,
    kind: 'mutation',
    description: 'Raises ' + each.kind + ' as ' + each.producer + '.',
    input: Schema.Struct({ at: Schema.Number }),
    output: Schema.Struct({ receipt: Schema.String, message: Schema.optionalKey(Schema.String) }),
  }),
)

export default definePlugin({
  id: '${options.id}',
  version: '1.0.0',
  operations,
  setup: Effect.succeed(
    raises.map((each, index) =>
      contribute(operations[index]).impl({
        name: '${options.id}',
        run: input =>
          NotificationKinds.publish({
            kind: NotificationKinds.define({ id: each.kind, title: each.kind, version: each.version ?? 1, producer: each.producer, severity: each.severity ?? 'blocking', payload: Schema.Struct({}) }),
            payload: {},
            audience: { _tag: 'Owner' },
            eventId: each.op + '-' + input.at,
            subject: { kind: 'chime', id: 'front' },
            title: each.op + ' raised ' + each.kind,
            occurredAt: input.at,
          }).pipe(Effect.map(receipt => (receipt._tag === 'Failed' ? { receipt: receipt._tag, message: receipt.message } : { receipt: receipt._tag }))),
      }),
    ),
  ),
})
`

/** The shim the plugin manager writes for an untrusted install with kinds in its manifest (Store.shimText). */
const shimFor = (options: {
  readonly id: string
  readonly kinds: ReadonlyArray<Record<string, string | number>>
  readonly operations: ReadonlyArray<string>
}) => `
export const isolated = ${JSON.stringify({
  id: options.id,
  version: '1.0.0',
  root: './content',
  entry: 'index.mjs',
  // Granted net only so the child starts where no network sandbox runs; nothing here claims the denial.
  grant: { read: [], write: [], childProcess: false, net: true, secrets: [], operations: options.operations },
})}
export const notificationKinds = ${JSON.stringify(options.kinds)}
`

const chime = {
  shim: shimFor({
    id: 'chime',
    kinds: [
      { id: 'chime.rang', title: 'The chime rang', severity: 'blocking' },
      { id: 'chime.battery', title: 'The chime battery is low', severity: 'info', version: 2 },
    ],
    operations: ['notify.publish'],
  }),
  entry: entryCode({
    id: 'chime',
    kinds: [
      { op: 'chime.ring', kind: 'chime.rang', producer: 'chime' },
      { op: 'chime.battery', kind: 'chime.battery', producer: 'chime', version: 2, severity: 'info' },
      { op: 'chime.undeclared', kind: 'chime.silent', producer: 'chime' },
      { op: 'chime.borrow', kind: 'disk.lowSpace', producer: 'disk' },
    ],
  }),
}

/** A second isolated plugin, granted `notify.publish` too, that tries to raise the chime's own kind as the chime. */
const gong = {
  shim: shimFor({ id: 'gong', kinds: [{ id: 'gong.struck', title: 'The gong was struck', severity: 'info' }], operations: ['notify.publish'] }),
  entry: entryCode({
    id: 'gong',
    kinds: [
      { op: 'gong.strike', kind: 'gong.struck', producer: 'gong', severity: 'info' },
      { op: 'gong.forge', kind: 'chime.rang', producer: 'chime' },
    ],
  }),
}

/** Granted nothing: an isolated plugin raises a kind only when its grant lists `notify.publish`, as for any operation. */
const bell = {
  shim: shimFor({ id: 'bell', kinds: [{ id: 'bell.tolled', title: 'The bell tolled', severity: 'info' }], operations: [] }),
  entry: entryCode({ id: 'bell', kinds: [{ op: 'bell.toll', kind: 'bell.tolled', producer: 'bell', severity: 'info' }] }),
}

const asLocal = withInvocation(human('local', { correlationId: 'isolated-kinds' }))

const profile = { pluginLoad: 'once', onlyBuiltins: ['threads', 'runs', 'members', 'notification-routing', 'inbox'] } as const

const session = <A, E>(dirs: { readonly home: string; readonly project: string }, use: Effect.Effect<A, E, Kernel | LiveConfig>) =>
  use.pipe(
    Effect.provide(
      local({ ...profile, project: dirs.project }).pipe(
        Layer.provideMerge(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' })),
      ),
    ),
  )

// SAFETY: every operation `entryCode` defines answers `{ receipt, message? }`; `invokeEncoded` types its answer as unknown.
const raise = (op: string) =>
  Effect.flatMap(KernelService, kernel => Effect.flatMap(Clock.currentTimeMillis, at => kernel.invokeEncoded(op, { at }).pipe(asLocal))) as Effect.Effect<
    { readonly receipt: string; readonly message?: string },
    unknown,
    Kernel
  >

const rows = Effect.flatMap(KernelService, kernel => kernel.invoke(inboxList, { status: 'all' }).pipe(asLocal)).pipe(Effect.map(listed => listed.items))

describe('an isolated plugin raising the kinds its manifest declares (M73)', () => {
  it.live(
    'publishes its own kinds as its own service, and nothing as another producer or another plugin',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const plugins = { chime, gong, bell }
          yield* dirs.writeJson(dirs.installationFile, {
            plugins: { installed: Object.fromEntries(Object.keys(plugins).map(id => [id, { enabled: true }])) },
          })
          for (const [id, files] of Object.entries(plugins)) {
            yield* dirs.writeText(`${dirs.home}/plugins/${id}/${id}.plugin.ts`, files.shim)
            yield* dirs.writeText(`${dirs.home}/plugins/${id}/content/index.mjs`, files.entry)
          }
          yield* session(
            dirs,
            Effect.gen(function* () {
              const generation = yield* (yield* KernelService).generation
              assert.includeMembers(
                generation.plugins.map(plugin => plugin.id),
                ['chime', 'gong', 'bell'],
                'the three isolated plugins load',
              )

              assert.deepStrictEqual(yield* raise('chime.ring'), { receipt: 'Accepted' }, 'its own declared kind reaches the center')
              assert.deepStrictEqual(yield* raise('chime.battery'), { receipt: 'Accepted' }, 'at the version its manifest declared')
              const raised = (yield* rows).filter(item => item.notification?.producer === 'chime')
              assert.sameMembers(
                raised.map(item => item.notification?.kind),
                ['chime.rang', 'chime.battery'],
              )
              assert.strictEqual(raised.find(item => item.notification?.kind === 'chime.rang')?.title, 'chime.ring raised chime.rang')

              const undeclared = yield* raise('chime.undeclared')
              assert.strictEqual(undeclared.receipt, 'Failed', 'a kind its manifest does not declare is refused')
              assert.include(undeclared.message, 'notifications')
              const borrowed = yield* raise('chime.borrow')
              assert.strictEqual(borrowed.receipt, 'Failed', 'another producer’s kind is refused')

              assert.deepStrictEqual(yield* raise('gong.strike'), { receipt: 'Accepted' })
              const forged = yield* raise('gong.forge')
              assert.strictEqual(forged.receipt, 'Failed', 'one isolated plugin cannot raise another’s kind as it')

              const tolled = yield* raise('bell.toll')
              assert.notStrictEqual(tolled.receipt, 'Accepted', 'a grant without notify.publish raises nothing')

              const all = yield* rows
              assert.sameMembers(
                all.flatMap(item =>
                  item.notification === null || item.notification === undefined ? [] : [`${item.notification.producer}:${item.notification.kind}`],
                ),
                ['chime:chime.rang', 'chime:chime.battery', 'gong:gong.struck'],
                'only the declared kinds, each from its own plugin, reached the inbox',
              )
            }),
          )
        }),
      ).pipe(Effect.provide(platform)),
    90_000,
  )
})

describe('whose call an isolated plugin’s notify call is (bridgedNotify)', () => {
  const declared = Effect.runSync(
    KindDeclarations.acceptPluginFileKinds({
      plugin: 'chime',
      value: [
        { id: 'chime.rang', title: 'The chime rang', severity: 'blocking' },
        { id: 'chime.battery', title: 'The chime battery is low', severity: 'info', version: 2 },
      ],
      builtin: [],
    }),
  )
  const as = (operationId: string, input: Schema.Json, plugin = 'chime') => KindDeclarations.bridgedNotify({ plugin, declared, operationId, input })._tag
  const event = (kind: string, kindVersion: number, producer = 'chime') => ({ producer, kind, kindVersion })

  it('lets it publish, resolve and reconcile its declared kinds as itself, at their declared versions', () => {
    assert.strictEqual(as('notify.publish', event('chime.battery', 2)), 'AsPlugin')
    assert.strictEqual(as('notify.publish', event('chime.battery', 1)), 'Refused', 'a version it did not declare')
    assert.strictEqual(as('notify.resolve', { producer: 'chime', kind: 'chime.rang' }), 'AsPlugin')
    assert.strictEqual(as('notify.resolve', { producer: 'disk', kind: 'disk.lowSpace' }), 'Refused')
    const snapshot = (scope: { producer: string; kinds: Array<string> }, events: Array<Schema.Json>) => ({ scope, events })
    assert.strictEqual(as('notify.reconcile', snapshot({ producer: 'chime', kinds: ['chime.rang'] }, [event('chime.rang', 1)])), 'AsPlugin')
    assert.strictEqual(as('notify.reconcile', snapshot({ producer: 'chime', kinds: ['chime.rang', 'disk.lowSpace'] }, [])), 'Refused')
    assert.strictEqual(as('notify.reconcile', snapshot({ producer: 'chime', kinds: ['chime.rang'] }, [event('chime.rang', 1, 'disk')])), 'Refused')
  })

  it('refuses another plugin’s kinds, any receiver operation, and leaves every other operation its caller’s', () => {
    assert.strictEqual(as('notify.publish', event('chime.rang', 1), 'gong'), 'Refused', 'gong declared nothing of the chime’s')
    assert.strictEqual(
      KindDeclarations.bridgedNotify({ plugin: 'chime', declared: undefined, operationId: 'notify.publish', input: event('chime.rang', 1) })._tag,
      'Refused',
    )
    assert.strictEqual(as('notify.act', {}), 'Refused')
    assert.strictEqual(as('notify.route', {}), 'Refused')
    assert.strictEqual(as('threads.list', {}), 'AsCaller')
  })
})
