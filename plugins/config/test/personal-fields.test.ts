import { RuntimeConfig, TrustStore } from '@notrecode/runtime-contracts/services'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, CallerOwner, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { distributionBuiltins, layerEnvSecrets, loadConfig, makeProjectTrust } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema, Scope } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { withConfigBuiltin } from '../src/builtin.ts'
import {
  configDiff,
  configExport,
  configGet,
  configHistory,
  configImport,
  configLocation,
  configRevert,
  configSchema,
  configSearch,
  configSet,
  configUndo,
  configUnset,
  configWrite,
} from '../src/contracts.ts'
import { profilesCreate, profilesDiff, profilesExport, profilesGet, profilesImport, profilesUpdate } from '../src/profile-contracts.ts'
import { configPlugin } from '../src/plugin.ts'
import { ConfigShare } from '../src/portable.ts'

/** The fields of the `inbox.email` setting these tests read, as `config.get` answers them. */
const decodeEmailSetting = Schema.decodeUnknownSync(Schema.Struct({ recipients: Schema.Json, from: Schema.Json }))
const decodeFederatedSetting = Schema.decodeUnknownSync(Schema.Struct({ recipients: Schema.Json, federatedRecipients: Schema.Json }))

/** The distribution's built-in entries: `inbox.email` comes from the inbox entry's config Schema. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const email = {
  smtp: { host: '127.0.0.1', port: 2525, security: 'none' },
  from: 'notre@home.test',
  recipients: { owner: 'owner@home.test', josselin: 'josselin@home.test', bob: 'bob@home.test' },
}

/** A home profile written before M51, holding the relay and everyone's address in its own document and in an import. */
const beforeM51 = {
  format: 'notrecode.profile',
  version: 1,
  name: 'before',
  use: ['team/old'],
  imports: {
    'team/old': {
      format: 'notrecode.profile',
      version: 1,
      name: 'old',
      config: {
        plugins: { builtin: { inbox: { config: { email: { ...email, recipients: { bob: 'bob@imported.test', josselin: 'josselin@imported.test' } } } } } },
      },
    },
  },
  config: {
    plugins: {
      builtin: {
        inbox: { config: { email: { ...email, recipients: { owner: 'owner@profile.test', josselin: 'josselin@profile.test', bob: 'bob@profile.test' } } } },
      },
    },
  },
}

/** A remote member reaching the kernel through a server: a granted credential, never the owner's. */
const asMemberWith =
  (grant: ReadonlyArray<string>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(withInvocation(human('josselin')), Effect.provideService(CallerGrant, new Set(grant)))

const asMember = asMemberWith(['config.get', 'config.search', 'config.diff', 'config.history', 'profiles.get', 'profiles.diff', 'profiles.export'])

const asOwner = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(withInvocation(human('owner')), Effect.provideService(CallerOwner, true))

/** A kernel with the config plugin over a fresh home, the owner having saved the relay with three addresses. */
const withConfig = <A, E>(use: (kernel: Effect.Success<ReturnType<typeof makeKernel>>) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'config-personal-' })
    return yield* Effect.gen(function* () {
      const config = yield* loadConfig({ project: null })
      const trust = yield* makeProjectTrust({ home, policy: { default: 'ask', reaskOnChange: true } }).pipe(Effect.provide(Digest.layerWebCrypto))
      const services = Layer.mergeAll(NodeServices.layer, layerEnvSecrets(), Layer.succeed(RuntimeConfig, config), Layer.succeed(TrustStore, trust))
      return yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([configPlugin({ builtins: withConfigBuiltin(builtinPlugins) })])
        yield* asOwner(kernel.invoke(configSet, { key: 'inbox.email', value: email, scope: 'installation' }))
        yield* asOwner(kernel.invoke(configSet, { key: 'inbox.email.recipients.bob', value: 'bob@elsewhere.test', scope: 'installation' }))
        // A profile saved before M51 moved the relay to the installation: its addresses still sit in the document.
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(path.join(home, 'profiles', 'before.json'), JSON.stringify(beforeM51))
        return yield* use(kernel)
      }).pipe(Effect.provide(services))
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))))
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

describe('per-person settings (M51)', () => {
  live('a member reads only their own mail address; the owner reads every one', () =>
    withConfig(kernel =>
      Effect.gen(function* () {
        const owner = yield* asOwner(kernel.invoke(configGet, { key: 'inbox.email' }))
        const ownerText = JSON.stringify(owner)
        assert.include(ownerText, 'owner@home.test')
        assert.include(ownerText, 'bob@elsewhere.test')

        const member = yield* asMember(kernel.invoke(configGet, { key: 'inbox.email' }))
        const setting = decodeEmailSetting(member.settings[0]?.value)
        assert.deepStrictEqual(setting.recipients, { josselin: 'josselin@home.test' })
        assert.strictEqual(setting.from, 'notre@home.test', 'the rest of the setting still reads')

        const views = [
          member,
          yield* asMember(kernel.invoke(configSearch, { query: 'inbox email' })),
          yield* asMember(kernel.invoke(configDiff, {})),
          yield* asMember(kernel.invoke(configHistory, {})),
        ]
        for (const view of views) {
          const text = JSON.stringify(view)
          assert.notInclude(text, 'owner@home.test')
          assert.notInclude(text, 'bob@home.test')
          assert.notInclude(text, 'bob@elsewhere.test')
        }
        assert.include(JSON.stringify(views[3]), 'josselin@home.test', 'their own address stays in the history')

        const schema = yield* asOwner(kernel.invoke(configSchema, { key: 'inbox.email' }))
        assert.strictEqual(schema.plugins[0]?.settings[0]?.saves, 'installation', 'never in a profile, whose reads do not narrow')
      }),
    ),
  )

  live('a profile saved before M51 shows a member their own address only, in every profile read; the owner reads every one', () =>
    withConfig(kernel =>
      Effect.gen(function* () {
        const owner = [yield* asOwner(kernel.invoke(profilesGet, { name: 'before' })), yield* asOwner(kernel.invoke(profilesDiff, { name: 'before' }))]
        for (const view of owner) {
          const text = JSON.stringify(view)
          assert.include(text, 'owner@profile.test')
          assert.include(text, 'bob@profile.test')
        }
        assert.include(JSON.stringify(owner[0]), 'bob@imported.test', 'the owner reads the embedded snapshot whole')

        const member = yield* asMember(kernel.invoke(profilesGet, { name: 'before' }))
        const views = [
          member,
          yield* asMember(kernel.invoke(profilesDiff, { name: 'before' })),
          yield* asMember(kernel.invoke(profilesExport, { name: 'before' })),
        ]
        for (const view of views) {
          const text = JSON.stringify(view)
          assert.notInclude(text, 'owner@profile.test')
          assert.notInclude(text, 'bob@profile.test')
          assert.notInclude(text, 'bob@imported.test')
          assert.notInclude(text, 'bob@elsewhere.test')
        }
        assert.include(JSON.stringify(member.document), 'josselin@profile.test', 'their own address stays in the document')
        assert.include(JSON.stringify(member.effective), 'josselin@profile.test', 'and in the effective settings')
        assert.strictEqual(member.document.config?.plugins?.builtin?.inbox?.config !== undefined, true, 'the rest of the profile still reads')
        const exported = views[2]
        assert.isTrue(exported !== undefined && 'share' in exported)
      }),
    ),
  )

  live('profiles.update answers a member with their own address only, as profiles.get and profiles.diff do (PR #82 review 2, point 4)', () =>
    withConfig(kernel =>
      Effect.gen(function* () {
        const member = yield* asMemberWith(['profiles.update'])(kernel.invoke(profilesUpdate, { name: 'before', description: 'edited by a member' }))
        const text = JSON.stringify(member)
        for (const address of ['owner@profile.test', 'bob@profile.test', 'bob@imported.test', 'bob@elsewhere.test']) assert.notInclude(text, address)
        assert.include(JSON.stringify(member.document), 'josselin@profile.test', 'their own address stays in the document')
        assert.strictEqual(member.document.description, 'edited by a member', 'the edit is in the answer')

        const owner = JSON.stringify(yield* asOwner(kernel.invoke(profilesUpdate, { name: 'before', description: 'edited by the owner' })))
        assert.include(owner, 'owner@profile.test', 'the owner reads every address')
        assert.include(owner, 'bob@profile.test')
      }),
    ),
  )

  live('every config and profile write or export answers a member with their own address only (PR #82 review 2, point 4)', () =>
    withConfig(kernel =>
      Effect.gen(function* () {
        const others = ['owner@home.test', 'bob@home.test', 'bob@elsewhere.test', 'owner@profile.test', 'bob@profile.test', 'bob@imported.test']
        const member = asMemberWith([
          'config.set',
          'config.unset',
          'config.undo',
          'config.revert',
          'config.export',
          'config.import',
          'config.write',
          'config.location',
          'profiles.create',
          'profiles.import',
        ])
        /** Each answer as the text a member reads, so any address in it shows. */
        const answers: Array<readonly [string, string]> = []
        const keep = <Answer>(name: string, answer: Answer) => answers.push([name, JSON.stringify(answer)])

        // Their own row, written through the field path: the answer names the whole setting before and after.
        keep(
          'config.set',
          yield* member(kernel.invoke(configSet, { key: 'inbox.email.recipients.josselin', value: 'josselin@new.test', scope: 'installation' })),
        )
        keep('config.undo', yield* member(kernel.invoke(configUndo, {})))
        keep('config.unset', yield* member(kernel.invoke(configUnset, { key: 'inbox.email.recipients.josselin', scope: 'installation' })))
        const history = yield* asOwner(kernel.invoke(configHistory, { key: 'inbox.email' }))
        const bobs = history.find(row => row.via === 'set' && JSON.stringify(row.after).includes('bob@elsewhere.test'))
        if (bobs !== undefined) keep('config.revert', yield* member(kernel.invoke(configRevert, { id: bobs.id })))
        const exported = yield* member(kernel.invoke(configExport, { keys: ['inbox.email'] }))
        keep('config.export', exported)
        const share = exported.share
        assert.isNotNull(share, 'a small export still has its share string')
        keep('config.export share', share === null ? null : yield* ConfigShare.decode(share))
        keep('config.location', yield* member(kernel.invoke(configLocation, { scope: 'installation' })))
        const installation = yield* asOwner(kernel.invoke(configLocation, { scope: 'installation' }))
        keep('config.write', yield* member(kernel.invoke(configWrite, { scope: 'installation', document: {}, dryRun: true })))
        keep(
          'config.import',
          yield* member(
            kernel.invoke(configImport, {
              document: {
                format: 'notrecode.config',
                version: 1,
                exportedAt: '2026-12-21T00:00:00.000Z',
                selection: { plugins: null, keys: null },
                settings: [{ key: 'inbox.email', scope: 'installation', value: { ...email, recipients: {} } }],
                plugins: null,
                secrets: [],
              },
            }),
          ),
        )
        const before = yield* asOwner(kernel.invoke(profilesExport, { name: 'before' }))
        keep('profiles.import', yield* member(kernel.invoke(profilesImport, { share: before.share, name: 'copied' })))
        keep(
          'profiles.create',
          yield* member(kernel.invoke(profilesCreate, { name: 'mine', fromCurrent: true })).pipe(Effect.catch(error => Effect.succeed(error._tag))),
        )

        const leaks = answers.flatMap(([name, text]) => others.filter(address => text.includes(address)).map(address => `${name}: ${address}`))
        assert.deepStrictEqual(leaks, [], 'no answer hands a member another person’s address')
        assert.deepStrictEqual(
          answers.map(([name]) => name),
          [
            'config.set',
            'config.undo',
            'config.unset',
            'config.revert',
            'config.export',
            'config.export share',
            'config.location',
            'config.write',
            'config.import',
            'profiles.import',
            'profiles.create',
          ],
        )
        assert.include(JSON.stringify(installation.document), 'bob@elsewhere.test', 'the owner reads the raw document whole')
      }),
    ),
  )

  live('alice from another installation reads her own federated row only, never the local namesake’s (PR #82 review)', () =>
    withConfig(kernel =>
      Effect.gen(function* () {
        const there = 'did:key:z6MkInstallationB'
        // One row at a time, as `inbox.email.setAddress` writes it: the records on the way are created.
        for (const [installation, participant, address] of [
          [there, 'josselin', 'josselin@b.test'],
          [there, 'carol', 'carol@b.test'],
          ['did:key:z6MkOther', 'josselin', 'josselin@c.test'],
        ] as const)
          yield* asOwner(
            kernel.invoke(configSet, { key: `inbox.email.federatedRecipients.${installation}.${participant}`, value: address, scope: 'installation' }),
          )
        const remote = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            withInvocation({ ...human('josselin'), participant: { id: 'josselin', kind: 'human', installation: there } }),
            Effect.provideService(CallerGrant, new Set(['config.get', 'config.history'])),
          )
        const read = yield* remote(kernel.invoke(configGet, { key: 'inbox.email' }))
        const value = decodeFederatedSetting(read.settings[0]?.value)
        assert.deepStrictEqual(value.recipients, {}, 'the josselin who lives here is another person')
        assert.deepStrictEqual(value.federatedRecipients, { [there]: { josselin: 'josselin@b.test' } })
        const history = JSON.stringify(yield* remote(kernel.invoke(configHistory, {})))
        for (const address of ['josselin@home.test', 'carol@b.test', 'josselin@c.test', 'bob@elsewhere.test']) assert.notInclude(history, address)

        // A member who lives here reads no federated address at all.
        const local = JSON.stringify(yield* asMember(kernel.invoke(configGet, { key: 'inbox.email' })))
        for (const address of ['josselin@b.test', 'carol@b.test', 'josselin@c.test']) assert.notInclude(local, address)
      }),
    ),
  )
})
