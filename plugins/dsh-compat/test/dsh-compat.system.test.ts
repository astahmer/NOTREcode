import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, layer } from '@effect/vitest'
import { dshCompatPlugin, dshImport, dshInspect, dshProfile, type DshReport } from '@notrecode/dsh-compat'
import { layerNode } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type LanguagePluginSpec, makeLanguageHost } from '@notrecode/language-host'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { Cause, Context, Effect, Exit, FileSystem, Layer, Option, Path, Schema } from 'effect'

/** The real dshfiles checkout, read-only: nothing here writes under it. Without it the suite is skipped. */
const dshfiles = `${globalThis.process.env.HOME ?? ''}/dev/dshfiles/plugins/@dshfiles`
const platform = Layer.mergeAll(NodeServices.layer, layerNode)
const hasDshfiles = await Effect.runPromise(
  Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(`${dshfiles}/policies/dist/index.js`)).pipe(
    Effect.orElseSucceed(() => false),
    Effect.provide(platform),
  ),
)

const demoEcho = defineOperation({
  id: 'demo.echo',
  kind: 'mutation',
  description: 'Echoes a command; stands in for a notrecode operation a DSH tool guard admits.',
  input: Schema.Struct({ command: Schema.String }),
  output: Schema.String,
})

/** The base every kernel here serves: `tools.exposed` (exposure marks extend it) and the operation the policy guards. */
const base = definePlugin({
  id: 'demo',
  version: '1.0.0',
  operations: [toolsExposed, demoEcho],
  setup: Effect.succeed([
    contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
    contribute(demoEcho).impl({ name: 'echo', run: input => Effect.succeed(input.command) }),
  ]),
})

/** A secret-looking profile value: it must never reach a report, a generated file or an operation output. */
const planted = 'sk-planted-never-shown-1234'

const profileYaml = `
- insert:
    - id: dshfiles-policies
      name: '@dshfiles/policies'
      config:
        rules:
          - name: no force push
            tool: demo_echo
            match: 'push.*--force'
            reason: history rewrites are reviewed first
            enabled: true
- id: dshfiles-ui-styles
  name: '@dshfiles/ui-styles'
  config:
    preset: moss
    apiToken: ${planted}
    sceneFrameRate: !!js process.env.FRAMES
- id: session-query-sqlite
  name: '@deepseek-ai/dsh-session-query-sqlite'
  disabled: true
- id: bundle-row-only
  disabled: true
`

const ManifestCommand = Schema.Struct({ id: Schema.String, version: Schema.String, command: Schema.Array(Schema.String) })

class Served extends Context.Service<
  Served,
  {
    readonly compat: KernelShape
    readonly imported: KernelShape
    readonly home: string
    readonly profile: string
    readonly reports: ReadonlyMap<string, DshReport>
  }
>()('dsh-compat/test/Served') {}

const noGrant = { read: [], write: [], childProcess: false, net: false, secrets: [], operations: [] }

/**
 * One home, one profile, two kernels for the whole file: `compat` serves the dsh.* operations; `imported` serves the
 * plugins dsh.import generated (dry run, so plugins.install is not needed), each started by the language host from its
 * generated directory exactly as an installed plugin would be.
 */
const served = Layer.effect(
  Served,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-dsh-home-' }))
    const profile = path.join(home, 'profiles', 'test')
    yield* fs.makeDirectory(profile, { recursive: true })
    yield* fs.writeFileString(path.join(profile, 'cordis.patch.yml'), profileYaml)
    const compat = yield* makeKernel([base, dshCompatPlugin({ home, pluginsRoot: dshfiles, expose: true })])
    const imports = [
      { name: 'policies', guard: ['demo.echo'] },
      { name: 'plugin-guide', guard: [] },
      { name: 'ui-styles', guard: [] },
      { name: 'capabilities-hub', guard: [] },
    ]
    const results = yield* Effect.forEach(
      imports,
      each =>
        Effect.map(
          compat.invoke(dshImport, { path: `${dshfiles}/${each.name}`, profile, guard: each.guard, dryRun: true }),
          result => [each.name, result.report] as const,
        ),
      { concurrency: 'unbounded' },
    )
    const languages = yield* makeLanguageHost()
    const specs = yield* Effect.forEach(results, ([, report]) =>
      Effect.gen(function* () {
        const root = path.join(home, 'dsh-compat', report.pluginId)
        const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ManifestCommand))(
          yield* fs.readFileString(path.join(root, 'notrecode.plugin.json')),
        )

        return { id: manifest.id, version: manifest.version, kind: 'stdio', root, entry: manifest.command, grant: noGrant } satisfies LanguagePluginSpec
      }),
    )
    const imported = yield* makeKernel([base, ...specs.map(spec => languages.plugin(spec))])

    return { compat, imported, home, profile, reports: new Map(results) }
  }),
).pipe(Layer.provideMerge(platform))

/** The typed failure an encoded call ended with, unwrapped, or the defect message. */
const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return 'success'
  const error = Cause.findErrorOption(exit.cause)
  return Option.match(error, { onNone: () => `defect: ${String(Cause.squash(exit.cause))}`, onSome: value => JSON.stringify(value) })
}

const Theme = Schema.Struct({ preset: Schema.String, isDefault: Schema.Boolean })
const Check = Schema.Struct({ denied: Schema.Boolean, reason: Schema.NullOr(Schema.String) })
const Guide = Schema.Struct({ total: Schema.Number, entries: Schema.Array(Schema.Struct({ key: Schema.String })) })
const Overview = Schema.Struct({ sections: Schema.Array(Schema.Struct({ id: Schema.String })) })

describe.skipIf(!hasDshfiles)('dsh-compat: real dshfiles plugins, unmodified', () => {
  // Each generation starts one confined Node child per plugin (real Cordis, real dshx runtime) plus one describe child
  // per import: about 1 s each on an idle M4, several under this machine's load.
  layer(served, { timeout: '120 seconds' })(it => {
    it.effect('tools only (plugin-guide): its tool is an operation and runs through the kernel', () =>
      Effect.gen(function* () {
        const { imported, reports } = yield* Served
        const report = reports.get('plugin-guide')
        assert.strictEqual(report?.state, 'active')
        assert.deepStrictEqual(
          report?.mapped.filter(row => row.kind === 'tool').map(row => row.from),
          ['plugin_guide_search'],
        )
        assert.isTrue(report?.skipped.some(row => row.kind === 'tool' && row.name === 'cordis_inspect_list'))
        const output = yield* Schema.decodeUnknownEffect(Guide)(
          yield* imported.invokeEncoded('dsh-plugin-guide.pluginGuideSearch', { query: 'settings', limit: 3 }),
        )
        assert.isAbove(output.total, 0)
        assert.isAtMost(output.entries.length, 3)
      }),
    )

    it.effect('settings (ui-styles): the profile row is its config, decoded by its settings Schema; secrets and !!js stay out', () =>
      Effect.gen(function* () {
        const { imported, reports, home } = yield* Served
        const fs = yield* FileSystem.FileSystem
        const report = reports.get('ui-styles')
        assert.strictEqual(report?.settings?.namespace, 'dshfiles-ui-styles')
        assert.include(report?.settings?.keys ?? [], 'preset')
        assert.notInclude(report?.settings?.keys ?? [], 'apiToken')
        assert.isTrue(report?.skipped.some(row => row.kind === 'setting' && row.name === 'apiToken'))
        assert.isTrue(report?.skipped.some(row => row.kind === 'setting' && row.name === 'sceneFrameRate'))
        const theme = yield* Schema.decodeUnknownEffect(Theme)(yield* imported.invokeEncoded('dsh-ui-styles.themeGet', {}))
        assert.deepStrictEqual(theme, { preset: 'moss', isDefault: false })
        const generated = yield* fs.readFileString(`${home}/dsh-compat/dsh-ui-styles/dsh.json`)
        assert.notInclude(generated, planted)
        assert.notInclude(JSON.stringify([...reports.values()]), planted)
      }),
    )

    it.effect('interceptors (policies): its tools run, and its tools.guard admits its own and the granted operations', () =>
      Effect.gen(function* () {
        const { imported, reports } = yield* Served
        const report = reports.get('policies')
        assert.isTrue(report?.mapped.some(row => row.kind === 'guard' && row.to.includes('demo.echo')))
        const check = yield* Schema.decodeUnknownEffect(Check)(
          yield* imported.invokeEncoded('dsh-policies.policyCheck', { tool: 'demo_echo', arguments: { command: 'git push --force' } }),
        )
        assert.strictEqual(check.denied, true)
        assert.strictEqual(yield* imported.invokeEncoded('demo.echo', { command: 'git status' }), 'git status')
        const denied = yield* Effect.exit(imported.invokeEncoded('demo.echo', { command: 'git push origin main --force' }))
        assert.include(failureOf(denied), 'history rewrites are reviewed first')
      }),
    )

    it.effect('a fourth plugin (capabilities-hub) runs too', () =>
      Effect.gen(function* () {
        const { imported } = yield* Served
        const overview = yield* Schema.decodeUnknownEffect(Overview)(yield* imported.invokeEncoded('dsh-capabilities-hub.capabilitiesHubOverview', {}))
        assert.isAbove(overview.sections.length, 0)
      }),
    )

    it.effect('services + events (apply-patch): an unsupported shape is a clear report naming the services and the NOTREcode equivalents', () =>
      Effect.gen(function* () {
        const { compat } = yield* Served
        const report = yield* compat.invoke(dshInspect, { path: `${dshfiles}/apply-patch` })
        assert.strictEqual(report.state, 'waiting')
        assert.strictEqual(report.importable, false)
        assert.deepStrictEqual(
          report.skipped.filter(row => row.kind === 'service').map(row => row.name),
          ['fs', 'workingDirectory', 'sessions'],
        )
        assert.include(report.hint, 'notre plugins create')
        assert.include(report.hint, 'tools-core fs.*')
        const imported = yield* compat.invoke(dshImport, { path: `${dshfiles}/apply-patch`, dryRun: true })
        assert.isNull(imported.installed)
      }),
    )

    it.effect('client UI (mermaid-diagrams) loads but serves nothing; a library (jj-cli) is reported as not a Host plugin', () =>
      Effect.gen(function* () {
        const { compat } = yield* Served
        const mermaid = yield* compat.invoke(dshInspect, { path: `${dshfiles}/mermaid-diagrams` })
        assert.strictEqual(mermaid.state, 'active')
        assert.strictEqual(mermaid.importable, false)
        assert.isTrue(mermaid.skipped.some(row => row.kind === 'client'))
        const library = yield* compat.invoke(dshInspect, { path: `${dshfiles}/jj-cli` })
        assert.strictEqual(library.state, 'unsupported')
        assert.include(library.skipped[0]?.reason ?? '', 'library')
      }),
    )

    it.effect('a DSH profile maps onto notrecode: imports, native equivalents, unresolved bundle patches; keys, never values', () =>
      Effect.gen(function* () {
        const { compat, profile } = yield* Served
        const plan = yield* compat.invoke(dshProfile, { profile })
        const byId = new Map(plan.rows.map(row => [row.id, row]))
        assert.strictEqual(byId.get('dshfiles-policies')?.action, 'import')
        assert.strictEqual(byId.get('session-query-sqlite')?.action, 'native')
        assert.strictEqual(byId.get('session-query-sqlite')?.enabled, false)
        assert.deepStrictEqual(byId.get('dshfiles-ui-styles')?.secretKeys, ['apiToken'])
        assert.deepStrictEqual(
          plan.patches.map(row => row.name),
          ['bundle-row-only'],
        )
        assert.notInclude(JSON.stringify(plan), planted)
      }),
    )
  })
})
