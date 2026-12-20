import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runtimeInfo } from '@notrecode/runtime'
import { Effect, FileSystem, Path } from 'effect'
import { sharingStart, sharingStatus } from '../src/contracts.ts'
import { scratch, session } from './harness.ts'

// Each test boots a runtime (SQLite, built-ins): seconds, not milliseconds.
const boots = 30_000

const loaded = Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(runtimeInfo, {}), info => info.plugins.builtin))

/**
 * The first Share (multiplayer M34): a solo home says what one click turns on before it does, then writes `sharing: true`
 * and loads the people built-ins live, in the same process; a second click writes nothing.
 */
describe('sharing: the first Share', () => {
  it.live(
    'a solo home lists what sharing adds, and sharing.start loads it live and writes one key',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const before = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual([before.on, before.reason], [false, 'solo'])
            // The indicator's sentence (M36): Settings and `notre status` print it as is.
            assert.strictEqual(before.summary, 'Solo: only you use this installation')
            assert.includeMembers(
              before.adds.map(each => each.id),
              ['members', 'invites', 'comments'],
            )
            assert.notInclude(yield* loaded, 'invites')

            const started = yield* kernel.invoke(sharingStart, {})
            assert.deepStrictEqual(
              started.files.map(each => each.change),
              ['sharing = true'],
            )
            assert.include(started.generation?.added ?? [], 'invites', 'the people built-ins load in this process, no restart')
            assert.deepStrictEqual([started.status.on, started.status.reason, started.status.adds], [true, 'setting', []])
            assert.strictEqual(started.status.summary, 'Shared: sharing is turned on for this installation')
            assert.includeMembers([...(yield* loaded)], ['members', 'invites', 'comments'])

            const again = yield* kernel.invoke(sharingStart, {})
            assert.deepStrictEqual([again.files, again.generation], [[], null], 'a second Share writes and reloads nothing')
          }),
        })
        const written = JSON.parse(yield* fs.readFileString(path.join(dirs.home, 'config.json')))
        assert.strictEqual(written.sharing, true)
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'an installation that already shares adds nothing and says why',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { presence: { enabled: true } } } }))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const status = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual(status, {
              on: true,
              reason: 'plugin',
              detail: 'presence',
              summary: 'Shared: the presence plugin is switched on',
              adds: [],
            })
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'an organization in the database keeps every people built-in after the upgrade, with nothing in the config',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const installation = path.join(dirs.home, 'config.json')
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        // Before the upgrade: the people built-ins were on by default and a person made an organization.
        yield* fs.writeFileString(installation, JSON.stringify({ sharing: true }))
        yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel =>
            kernel
              .invokeEncoded('orgs.create', { id: 'acme', name: 'Acme' })
              .pipe(withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'sharing-data' })),
          ),
        })
        // After it: the same file as before M34, which says nothing about sharing; the database alone keeps them on.
        yield* fs.writeFileString(installation, '{}')
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const status = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual([status.on, status.reason, status.adds], [true, 'data', []])
            assert.strictEqual(status.summary, 'Shared: this installation holds people data (members_orgs)')
            assert.includeMembers([...(yield* loaded)], ['members', 'invites', 'comments'])
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )
})
