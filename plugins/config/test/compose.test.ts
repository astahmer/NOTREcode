import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigLayers, distributionProfile, UserProfileFile, UserProfiles, distributionBuiltins } from '@notrecode/runtime'
import { Effect, FileSystem, Option, Path, Schema, type Scope } from 'effect'
import { withConfigBuiltin } from '../src/builtin.ts'
import { ConfigStores, makeConfigService } from '../src/index.ts'
import { makeProfileService } from '../src/profiles.ts'
import { SettingsCatalog } from '../src/registry.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const builtins = withConfigBuiltin(builtinPlugins)
const registry = SettingsCatalog.make({ builtins })

/** One profile as a test writes it: JSON the store reads back, so the real decode runs, and what `profiles.import` takes. */
type TestDocument = {
  readonly name: string
  readonly format: 'notrecode.profile'
  readonly version: number
  readonly description?: string
  readonly extends?: string
  readonly use?: ReadonlyArray<string>
  readonly config?: Schema.Json
  readonly accounts?: ReadonlyArray<{ readonly provider: string; readonly name: string }>
}

/** A profile document as a person writes it: the fields the composition reads, plus the format envelope. */
const doc = (name: string, fields: Partial<Omit<TestDocument, 'name'>> = {}): TestDocument => ({
  format: 'notrecode.profile',
  version: 1,
  name,
  ...fields,
})

/** A home on disk with those profiles, the store over it, and the runtime's own resolver against that store. */
const home = (items: ReadonlyArray<TestDocument>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-compose-' })
    const directory = path.join(root, 'home')
    yield* fs.makeDirectory(path.join(directory, 'profiles'), { recursive: true })
    for (const item of items) yield* fs.writeFileString(path.join(directory, 'profiles', `${item.name}.json`), JSON.stringify(item, null, 2))
    const store = yield* ConfigStores.file({ home: directory, dataDir: path.join(directory, 'data') })
    const config = yield* makeConfigService({
      registry,
      store,
      project: null,
      projectActive: () => Effect.succeed(true),
      env: () => undefined,
      secretExists: () => Effect.succeed(false),
      installedPlugins: Effect.succeed(null),
    })

    const profiles = makeProfileService({
      registry,
      store,
      project: null,
      projectActive: () => Effect.succeed(true),
      env: () => undefined,
      config,
      packs: Effect.succeed(null),
    })
    // The boot's own resolver, reached the way it is reached at boot: a store that can fail, an error union that
    // carries both a store failure and a composition refusal, so a test sees what a person would.
    const resolve = (name: string) =>
      UserProfiles.resolve({
        name,
        selectedBy: 'invocation',
        // The real reads, so a refusal below is exactly what a boot raises: the profile decode (envelope included) and
        // the name list. A store failure on the second is not what these tests exercise, so it yields no names.
        read: (where, each) => ConfigLayers.readProfile({ store, where, project: null, name: each }),
        available: ConfigLayers.profileNames({ store, project: null }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
        distributionFile: distributionProfile.file,
      })
    return { store, profiles, resolve }
  })

/** A refusal as a person sees it: the tag, the message and the recovery hint (a store error carries only the message). */
const Problem = Schema.Struct({ _tag: Schema.optionalKey(Schema.String), message: Schema.String, hint: Schema.optionalKey(Schema.String) })
const problemOf = (error: unknown) => Schema.decodeUnknownSync(Problem)(error)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

const enabled = (config: { readonly plugins?: { readonly builtin?: Record<string, { enabled?: boolean }> } }, id: string) =>
  config.plugins?.builtin?.[id]?.enabled

describe('config composition: A + B', () => {
  live('one `extends` names one profile; `use` names several and applies both', () =>
    Effect.gen(function* () {
      const disk = yield* home([
        doc('full', { config: { plugins: { builtin: { tracing: { enabled: true } } }, approvals: { mode: 'full-access' } } }),
        doc('web', { config: { plugins: { builtin: { backlog: { enabled: true } } } } }),
        doc('both', { config: { plugins: { builtin: { budgets: { enabled: true } } } }, use: ['full', 'web'] }),
      ])
      const one = yield* home([doc('full', { config: { plugins: { builtin: { tracing: { enabled: true } } } } }), doc('single', { extends: 'full' })])
      assert.isTrue(enabled((yield* one.resolve('single')).config, 'tracing'), 'the alias still starts from one profile')

      const composed = yield* disk.resolve('both')
      assert.deepStrictEqual(composed.active.chain, ['web', 'full'], 'nearest first: web applies last, so it is nearest')
      assert.isTrue(enabled(composed.config, 'tracing'))
      assert.isTrue(enabled(composed.config, 'backlog'))
      assert.isTrue(enabled(composed.config, 'budgets'))
      assert.strictEqual(composed.config.approvals?.mode, 'full-access')
    }),
  )

  live('a later entry wins where two parents set the same key; the document wins last', () =>
    Effect.gen(function* () {
      const disk = yield* home([
        doc('strict', { config: { approvals: { mode: 'ask' } } }),
        doc('loose', { config: { approvals: { mode: 'full-access' } } }),
        doc('mine', { use: ['strict', 'loose'] }),
        doc('other', { use: ['loose', 'strict'], config: { approvals: { mode: 'auto-edit' } } }),
      ])
      assert.strictEqual((yield* disk.resolve('mine')).config.approvals?.mode, 'full-access')
      assert.strictEqual((yield* disk.resolve('other')).config.approvals?.mode, 'auto-edit')
    }),
  )

  live('a profile named twice applies once, where it first appears', () =>
    Effect.gen(function* () {
      const disk = yield* home([
        doc('full', { config: { plugins: { builtin: { tracing: { enabled: true } } } } }),
        doc('mine', { use: ['full', 'full', 'full'] }),
      ])
      const resolved = yield* disk.resolve('mine')
      assert.deepStrictEqual(resolved.active.chain, ['full'])
    }),
  )
})

describe('config composition: parts of A plus all of B', () => {
  live('`[plugins]` takes that parent’s switches and leaves its approvals to the next layer', () =>
    Effect.gen(function* () {
      const disk = yield* home([
        doc('full', { config: { plugins: { builtin: { tracing: { enabled: true } } }, approvals: { mode: 'full-access' } } }),
        doc('team', { config: { plugins: { builtin: { budgets: { enabled: true } } }, approvals: { mode: 'auto-edit' } } }),
        doc('mine', { use: ['full[plugins]', 'team'] }),
      ])
      const resolved = yield* disk.resolve('mine')
      assert.isTrue(enabled(resolved.config, 'tracing'), 'plugins came from full')
      assert.isTrue(enabled(resolved.config, 'budgets'), 'all of team applied')
      assert.strictEqual(resolved.config.approvals?.mode, 'auto-edit', 'team’s mode, not full’s')
    }),
  )

  live('a part filter follows the parent’s own composition', () =>
    Effect.gen(function* () {
      const disk = yield* home([
        doc('root', { config: { plugins: { builtin: { tracing: { enabled: true } } }, approvals: { mode: 'full-access' } } }),
        doc('middle', { use: ['root'], config: { plugins: { builtin: { budgets: { enabled: true } } }, approvals: { mode: 'auto-edit' } } }),
        doc('mine', { use: ['middle[plugins]'] }),
      ])
      const resolved = yield* disk.resolve('mine')
      assert.isTrue(enabled(resolved.config, 'tracing'))
      assert.isTrue(enabled(resolved.config, 'budgets'))
      assert.isUndefined(resolved.config.approvals?.mode, 'no approval mode was taken from anywhere')
    }),
  )

  live('accounts follow the same parts: `[accounts]` keeps a parent’s declarations and drops its switches', () =>
    Effect.gen(function* () {
      const disk = yield* home([
        doc('full', { config: { plugins: { builtin: { tracing: { enabled: true } } } }, accounts: [{ provider: 'claude', name: 'claude-work' }] }),
        doc('mine', { use: ['full[accounts]'] }),
      ])
      const resolved = yield* disk.resolve('mine')
      assert.deepStrictEqual(
        resolved.accounts.map(account => account.name),
        ['claude-work'],
      )
      assert.isUndefined(enabled(resolved.config, 'tracing'))
    }),
  )

  live('`profiles.get` names what each composed document contributed, and what differs from the defaults', () =>
    Effect.gen(function* () {
      const disk = yield* home([
        doc('full', { config: { plugins: { builtin: { tracing: { enabled: true } } }, approvals: { mode: 'full-access' } } }),
        doc('mine', { use: ['full[plugins]'] }),
      ])
      const detail = yield* disk.profiles.get({ name: 'mine' })
      assert.deepStrictEqual(detail.chain, ['full'])
      assert.deepStrictEqual(
        detail.contributions.map(row => [row.profile, row.parts]),
        [
          ['full', ['plugins']],
          ['mine', ['plugins', 'approvals', 'accounts']],
        ],
        'the profile itself applies last, whole',
      )
      assert.deepStrictEqual(
        detail.diff.map(row => row.key),
        ['tracing.enabled'],
      )
      assert.isUndefined(detail.effective.approvals?.mode, 'the approval mode was not taken')
      const listed = yield* disk.profiles.list({})
      assert.strictEqual(listed.profiles.find(row => row.name === 'mine')?.composition, 'full[plugins]')
    }),
  )
})

describe('config composition: named failures', () => {
  live('a loop is refused with the path it took', () =>
    Effect.gen(function* () {
      const disk = yield* home([doc('a', { use: ['b'] }), doc('b', { use: ['a'] })])
      const problem = problemOf(yield* Effect.flip(disk.resolve('a')))
      assert.strictEqual(problem._tag, 'ProfileCycle')
      assert.include(problem.message, 'a → b → a')
      assert.include(problem.hint ?? '', 'use')
    }),
  )

  live('a missing document names what exists', () =>
    Effect.gen(function* () {
      const disk = yield* home([doc('mine', { use: ['ghost'] })])
      const problem = problemOf(yield* Effect.flip(disk.resolve('mine')))
      assert.strictEqual(problem._tag, 'ProfileMissing')
      assert.include(problem.message, 'ghost')
      assert.include(problem.hint ?? '', 'notre profiles list')
    }),
  )

  live('an unknown part is refused with the parts a profile has', () =>
    Effect.gen(function* () {
      const disk = yield* home([doc('full', { config: { plugins: { builtin: { tracing: { enabled: true } } } } }), doc('mine', { use: ['full[nope]'] })])
      const problem = problemOf(yield* Effect.flip(disk.resolve('mine')))
      assert.strictEqual(problem._tag, 'ProfileOverlayIncomplete')
      assert.include(problem.message, 'nope')
      assert.include(problem.hint ?? '', 'plugins, approvals, accounts')
    }),
  )

  live('a part an entry never sets is a partial overlay, refused rather than silently empty', () =>
    Effect.gen(function* () {
      const disk = yield* home([doc('web', { config: { plugins: { builtin: { backlog: { enabled: true } } } } }), doc('mine', { use: ['web[approvals]'] })])
      const problem = problemOf(yield* Effect.flip(disk.resolve('mine')))
      assert.strictEqual(problem._tag, 'ProfileOverlayIncomplete')
      assert.include(problem.message, 'approvals')
      assert.include(problem.hint ?? '', 'plugins')
    }),
  )

  live('a format version this build cannot read says which versions it reads', () =>
    Effect.gen(function* () {
      const disk = yield* home([doc('future', { version: 2, use: ['full'] })])
      const problem = problemOf(yield* Effect.flip(disk.resolve('future')))
      assert.strictEqual(problem._tag, 'ProfileVersionUnsupported')
      assert.include(problem.message, 'version 2')
      assert.include(problem.hint ?? '', 'notre update')
    }),
  )

  live('both `extends` and `use` is one error, with the alias spelled out', () =>
    Effect.gen(function* () {
      const disk = yield* home([
        doc('full', { config: { plugins: { builtin: { tracing: { enabled: true } } } } }),
        doc('mine', { extends: 'full', use: ['full'] }),
      ])
      const problem = problemOf(yield* Effect.flip(disk.resolve('mine')))
      assert.strictEqual(problem._tag, 'ProfileOverlayIncomplete')
      assert.include(problem.hint ?? '', 'extends')
    }),
  )
})

describe('config composition: importing a composed profile', () => {
  live('the preview shows every layer a parent composes, not only the document it wrote', () =>
    Effect.gen(function* () {
      const disk = yield* home([
        doc('base', { config: { plugins: { builtin: { tracing: { enabled: true } } } } }),
        doc('bridge', { extends: 'base', config: { plugins: { builtin: { backlog: { enabled: true } } } } }),
      ])
      const preview = yield* disk.profiles.import({ document: doc('mine', { use: ['bridge[plugins]'] }), place: 'home' })
      assert.isFalse(preview.applied)
      assert.deepStrictEqual(
        preview.diff.map(row => [row.key, row.value]).sort(),
        [
          ['backlog.enabled', true],
          ['tracing.enabled', true],
        ],
        'bridge contributed its own switch and the one it inherited from base',
      )
      assert.isFalse((yield* disk.store.listProfiles({ project: null })).includes('mine'), 'a preview writes nothing')
    }),
  )

  live('a self-cycle is a named cycle, not a missing parent, though the candidate is not on disk yet', () =>
    Effect.gen(function* () {
      const disk = yield* home([doc('base', { config: { plugins: { builtin: { tracing: { enabled: true } } } } })])
      const problem = problemOf(yield* Effect.flip(disk.profiles.import({ document: doc('loop', { use: ['base', 'loop'] }), place: 'home' })))
      assert.strictEqual(problem._tag, 'ProfileUnknown')
      assert.include(problem.message, 'loop → loop')
      assert.isFalse((yield* disk.store.listProfiles({ project: null })).includes('loop'))
    }),
  )
})

/** The guide page a person follows to compose profiles: its own snippets must be documents this build reads. */
const guidePage = (path: Path.Path) => path.resolve(import.meta.dirname, '..', '..', '..', 'docs', 'guide', 'profiles.md')

/** Every ```json block of a page, in the order the page shows it. */
const jsonBlocks = (markdown: string) => [...markdown.matchAll(/^```json\n([\s\S]*?)^```$/gmu)].map(match => match[1] ?? '')

describe('the composition guide: the page shows what this build does', () => {
  live('every snippet decodes as a profile, and the page’s example resolves the way it says', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const page = guidePage(path)
      assert.isTrue(yield* fs.exists(page), 'docs/guide/profiles.md exists: the page the config README and What you can do link to')
      const blocks = jsonBlocks(yield* fs.readFileString(page))
      assert.isAtLeast(blocks.length, 2, 'the page shows the documents it composes as JSON, one block each')
      const documents = new Map<string, UserProfileFile>()
      for (const block of blocks) {
        const document = Schema.decodeUnknownSync(UserProfileFile)(JSON.parse(block))
        const shown = documents.get(document.name)
        assert.isTrue(
          shown === undefined || JSON.stringify(shown) === JSON.stringify(document),
          `the page shows \`${document.name}\` once: two blocks for one profile would teach two different documents`,
        )
        documents.set(document.name, document)
      }
      // The page's own example, resolved by the boot's resolver with the page as its only source of profiles: a snippet
      // it could not compose is a page that teaches a shape this build refuses.
      const composed = documents.get('mine')
      assert.isDefined(composed, 'the page walks one composed profile named `mine` through its own `use`')
      if (composed === undefined) return
      const resolved = yield* UserProfiles.resolve({
        name: composed.name,
        selectedBy: 'invocation',
        read: (_where, name) => {
          const document = documents.get(name)
          return Effect.succeed(document === undefined ? Option.none() : Option.some({ document, file: `profiles/${name}.json` }))
        },
        available: Effect.succeed(['full', ...documents.keys()]),
        distributionFile: distributionProfile.file,
      })
      assert.deepStrictEqual(resolved.active.chain, ['web', 'full'], 'the page says the nearest entry is the last one it lists')
      assert.isTrue(enabled(resolved.config, 'tracing'), '`[plugins]` brought the parent’s switches, as the page says')
      assert.isTrue(enabled(resolved.config, 'backlog'), 'the whole profile listed after it applied')
      assert.strictEqual(resolved.config.approvals?.mode, 'auto-edit', 'the whole profile’s approval mode applied, the narrowed one’s did not')
    }),
  )
})
