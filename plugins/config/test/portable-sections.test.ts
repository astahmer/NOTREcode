import { distributionBuiltins } from '@notrecode/runtime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { layoutGet, layoutPresetsList, layoutPresetsSave, layoutSet } from '@notrecode/docklayout/contracts'
import { emptyLayout, type LayoutDocument, Layouts } from '@notrecode/runtime-contracts/layout'
import { layoutPlugin } from '@notrecode/docklayout/plugin'
import { compositionsApprove, compositionsPlugin, compositionsProposals, operationsConfigure } from '@notrecode/compositions'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { skillsPlugin } from '@notrecode/skills'
import { skillsAdd, skillsGet } from '@notrecode/skills/contracts'
import { Effect, FileSystem, Layer, Path, Schema, Scope } from 'effect'
import { withConfigBuiltin } from '../src/builtin.ts'
import { ConfigStores, makeConfigService, SettingsCatalog } from '../src/index.ts'
import { PortableSections } from '../src/sections.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const registry = SettingsCatalog.make({ builtins: withConfigBuiltin(builtinPlugins) })

const twoColumns = (): LayoutDocument => {
  const opened = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'notes' }), { kind: 'notes', params: { topic: 'b' } })
  return { version: 2, layout: Layouts.movePanel(opened, { panel: 'p2', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }), states: {} }
}
const onePanel = (): LayoutDocument => ({ version: 2, layout: Layouts.openPanel(emptyLayout, { kind: 'thread' }), states: {} })

const greet = defineOperation({ id: 'greet', kind: 'query', input: Schema.Struct({ name: Schema.String }), output: Schema.String })

/** An operation a composition rearranges: switching its finalizer off is visible in the answer. */
const greeter = definePlugin({
  id: 'greeter',
  version: '1',
  operations: [greet],
  setup: Effect.succeed([
    contribute(greet).impl({ name: 'impl', run: input => Effect.succeed(`hi ${input.name}`) }),
    contribute(greet).finalize({ name: 'tag', map: output => Effect.succeed(`${output}!`) }),
  ]),
})

const skillMd = '---\nname: checklist\ndescription: Keep a checklist per change.\n---\n\nTick every box.\n'

/** One side of a round trip: its own home, database, docklayout and skills plugins, and the config service over them. */
const side = (name: string, options: { readonly owners: boolean } = { owners: true }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: `notrecode-sections-${name}-` })
    const database = yield* Layer.build(Layer.provideMerge(temporaryDatabase(`${name}.db`), NodeServices.layer))
    const kernel = yield* makeKernel(
      [
        layoutPlugin(),
        skillsPlugin({ installed: path.join(home, 'skills'), harnessHome: home, slash: false }),
        greeter,
        compositionsPlugin({ home, project: null }),
      ],
      { arrangers: ['compositions'] },
    ).pipe(Effect.provide(database))
    const service = yield* makeConfigService({
      registry,
      store: yield* ConfigStores.file({ home, dataDir: path.join(home, 'data') }),
      project: null,
      projectActive: () => Effect.succeed(true),
      env: () => undefined,
      secretExists: () => Effect.succeed(false),
      installedPlugins: Effect.succeed(null),
      sections: options.owners ? PortableSections.fromKernel(Effect.succeed(kernel)) : undefined,
    })

    return { kernel, service }
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

describe('config export sections (portability R2)', () => {
  live('layouts and skills round-trip through their owners; packs and themes are skipped with why; credentials stay out', () =>
    Effect.gen(function* () {
      const source = yield* side('source')
      yield* source.kernel.invoke(layoutPresetsSave, { name: 'Review', document: twoColumns() })
      yield* source.kernel.invoke(layoutSet, { device: 'laptop', document: onePanel() })
      yield* source.kernel.invoke(skillsAdd, { name: 'checklist', files: { 'SKILL.md': skillMd, 'notes.txt': 'sk-live-1234567890abcdefghij' } })

      const exported = yield* source.service.export({ sections: ['layouts', 'skills', 'packs', 'themes'], device: 'laptop' })
      assert.deepStrictEqual(
        exported.document.sections?.layouts?.presets.map(preset => preset.name),
        ['Review', 'Current layout'],
      )
      assert.deepStrictEqual(
        exported.document.sections?.skills?.skills.map(skill => skill.name),
        ['checklist'],
      )
      assert.notInclude(JSON.stringify(exported.document), 'sk-live-1234567890abcdefghij')
      assert.include(exported.redacted, 'skills:checklist/notes.txt')
      assert.deepStrictEqual(
        exported.skipped.map(skip => skip.section),
        ['packs', 'themes'],
      )
      assert.include(exported.skipped[0]?.reason, 'notre plugins enable plugin-manager')
      const plain = yield* source.service.export({})
      assert.isUndefined(plain.document.sections, 'no section unless asked')

      const target = yield* side('target')
      const preview = yield* target.service.import({ share: exported.share ?? '' })
      assert.deepStrictEqual(
        preview.sections.map(change => [change.section, change.item, change.action]),
        [
          ['layouts', 'Review', 'set'],
          ['layouts', 'Current layout', 'set'],
          ['skills', 'checklist', 'set'],
        ],
      )
      assert.deepStrictEqual((yield* target.kernel.invoke(layoutPresetsList, {})).presets, [], 'a preview writes nothing')
      assert.include(preview.hint, '3 changes would apply')

      const onlyLayouts = yield* target.service.import({ document: exported.document, sections: ['layouts'] })
      assert.deepStrictEqual([...new Set(onlyLayouts.sections.map(change => change.section))], ['layouts'])

      const applied = yield* target.service.import({ document: exported.document, apply: true, confirm: true })
      assert.isTrue(applied.applied)
      assert.sameMembers(
        (yield* target.kernel.invoke(layoutPresetsList, {})).presets.map(preset => preset.name),
        ['Review', 'Current layout'],
      )
      assert.deepStrictEqual((yield* target.kernel.invoke(layoutGet, { device: 'laptop' })).document, null, 'a device layout travels only as a preset')
      assert.strictEqual((yield* target.kernel.invoke(skillsGet, { name: 'checklist', files: true })).contents?.['SKILL.md'], skillMd)
      const again = yield* target.service.import({ document: exported.document })
      assert.isTrue(again.sections.every(change => change.action === 'unchanged'))

      const ownerless = yield* side('ownerless', { owners: false })
      const skipped = yield* ownerless.service.import({ document: exported.document, apply: true, confirm: true })
      assert.isTrue(skipped.sections.every(change => change.action === 'skipped'))
      assert.include(skipped.sections[0]?.hint, 'notre plugins enable docklayout')
    }),
  )

  live('the active composition travels and arrives as a proposal a person approves, never applied by the import', () =>
    Effect.gen(function* () {
      const source = yield* side('compose-source')
      yield* source.kernel.invoke(operationsConfigure, { changes: [{ contribution: 'greeter/tag', enabled: false, reason: 'quiet' }], message: 'quiet' })
      const exported = yield* source.service.export({ sections: ['compositions'] })
      assert.deepInclude(exported.document.sections?.compositions?.document, {
        contributions: [{ contribution: 'greeter/tag', enabled: false, reason: 'quiet' }],
      })

      const target = yield* side('compose-target')
      assert.strictEqual(yield* target.kernel.invoke(greet, { name: 'ada' }), 'hi ada!')
      const preview = yield* target.service.import({ document: exported.document })
      assert.deepStrictEqual(
        preview.sections.map(change => [change.section, change.item, change.action]),
        [['compositions', 'active composition', 'propose']],
      )
      assert.include(preview.sections[0]?.hint, 'notre compositions approve')
      yield* target.service.import({ document: exported.document, apply: true, confirm: true })
      const pending = (yield* target.kernel.invoke(compositionsProposals, { status: 'pending' })).proposals
      assert.lengthOf(pending, 1)
      assert.strictEqual(yield* target.kernel.invoke(greet, { name: 'ada' }), 'hi ada!', 'an import never changes which code runs')

      yield* target.kernel.invoke(compositionsApprove, { id: pending[0]?.id ?? '', confirm: true })
      assert.strictEqual(yield* target.kernel.invoke(greet, { name: 'ada' }), 'hi ada')
      const again = yield* target.service.import({ document: exported.document })
      assert.deepStrictEqual(
        again.sections.map(change => change.action),
        ['unchanged'],
      )
    }),
  )
})
