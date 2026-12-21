import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, CallerOwner, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { Effect, FileSystem, Path } from 'effect'
import { packsExport, pluginsInfo } from '../src/contracts.ts'
import { scratch, session } from './harness.ts'

/**
 * `inbox.email.recipients` keeps every member's mail address, keyed by participant (M51): the owner reads every row,
 * anyone else only their own. `plugins.info`, `packs.export` and `config.resolve` are `@default` reads that handed the
 * stored config out whole, so a member read the whole household's addresses through them (PR #82 review, must-fix 3).
 */

const recipients = { owner: 'owner@home.test', josselin: 'josselin@home.test', bob: 'bob@home.test' }
const email = { smtp: { host: '127.0.0.1', port: 2525, security: 'none' }, from: 'notre@home.test', recipients }

const caller = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: 'personal-config' })

/** A remote member reaching the kernel through a server: a granted credential, never the owner's. */
const asMember = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(withInvocation(caller('josselin')), Effect.provideService(CallerGrant, new Set(['plugins.info', 'packs.export', 'config.resolve'])))

const asOwner = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(withInvocation(caller('owner')), Effect.provideService(CallerOwner, true))

/** The relay of a home whose owner saved three people's addresses, read back as `read` says. */
const reading = <A, E>(read: Effect.Effect<A, E, Kernel>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(dirs.home, { recursive: true })
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { inbox: { config: { email } } } } }))
    return yield* session({ home: dirs.home, profile: { project: dirs.project }, use: read })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const inboxInfo = Effect.flatMap(Kernel, kernel => kernel.invoke(pluginsInfo, { id: 'inbox' }))
const inboxPack = Effect.flatMap(Kernel, kernel =>
  Effect.map(kernel.invoke(packsExport, { name: 'mine', version: '1.0.0', plugins: ['inbox'] }), document =>
    document.plugins?.find(plugin => plugin.id === 'inbox'),
  ),
)
const resolved = (key: string) => Effect.flatMap(Kernel, kernel => Effect.map(kernel.invoke(configResolve, { key }), setting => setting.value))

describe('per-person config through the plugin reads', () => {
  it.live(
    'plugins.info gives a member only their own address, and the owner every one',
    () =>
      Effect.gen(function* () {
        const [member, owner] = yield* reading(Effect.all([asMember(inboxInfo), asOwner(inboxInfo)]))
        assert.deepStrictEqual(member.config, { email: { ...email, recipients: { josselin: 'josselin@home.test' } } })
        assert.deepStrictEqual(member.settings.installation.config, { email: { ...email, recipients: { josselin: 'josselin@home.test' } } })
        assert.notInclude(JSON.stringify(member), 'bob@home.test')
        assert.deepStrictEqual(owner.config, { email })
        assert.deepStrictEqual(owner.settings.installation.config, { email })
      }),
    60_000,
  )

  it.live(
    'packs.export carries only the member’s own address, and every one for the owner',
    () =>
      Effect.gen(function* () {
        const [member, owner] = yield* reading(Effect.all([asMember(inboxPack), asOwner(inboxPack)]))
        assert.deepStrictEqual(member?.config, { email: { ...email, recipients: { josselin: 'josselin@home.test' } } })
        assert.deepStrictEqual(owner?.config, { email })
      }),
    60_000,
  )

  it.live(
    'config.resolve narrows the per-person setting and every path into it, and leaves other keys alone',
    () =>
      Effect.gen(function* () {
        const [whole, field, other, mine, ownerField] = yield* reading(
          Effect.all([
            asMember(resolved('inbox.email')),
            asMember(resolved('inbox.email.recipients')),
            asMember(resolved('inbox.email.recipients.bob')),
            asMember(resolved('inbox.email.recipients.josselin')),
            asOwner(resolved('inbox.email.recipients')),
          ]),
        )
        assert.deepStrictEqual(whole, { ...email, recipients: { josselin: 'josselin@home.test' } })
        assert.deepStrictEqual(field, { josselin: 'josselin@home.test' })
        assert.isNull(other)
        assert.strictEqual(mine, 'josselin@home.test')
        assert.deepStrictEqual(ownerField, recipients)
      }),
    60_000,
  )
})
