import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { distributionBuiltins } from '../../../packages/runtime/src/builtins.ts'
import { pluginLoaders } from '../../../packages/runtime/src/plugin-loaders.gen.ts'
import { distributionProfile, UserProfileFile } from '../../../packages/runtime/src/config.ts'
import { bundleExternals } from '../../build-externals.ts'
import { classifyDependencies, CliDependencies } from '../dependencies.ts'
import { readDistribution, surfaceNames } from '../distribution.ts'
import { CompositionImports, type ImportKind, type PluginPackage } from '../imports.ts'
import { CompositionWorkspace } from '../workspace.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * The distribution's shipped plugin packages as written, so a name listed twice shows. Its surfaces (the core, the
 * default profile) are profile documents `readDistribution` reads.
 */
const DistributionFile = Schema.Struct({
  format: Schema.Literal('notrecode.distribution'),
  version: Schema.Literal(1),
  packages: Schema.Array(Schema.String),
})

/** One package manifest of the workspace, as this check needs it: the name its imports and declarations are written with. */
const WorkspaceManifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String }))

/**
 * Every package the workspace holds — `apps/*`, `packages/*` and `plugins/*` — by manifest name. A distribution names its
 * core from this set, and libaries of it (`@notrecode/cli-plugin`) are as legitimate a core entry as a plugin.
 */
const workspacePackageNames = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names: Array<string> = []
    for (const group of ['apps', 'packages', 'plugins']) {
      for (const directory of yield* fs.readDirectory(path.join(root, group))) {
        const file = path.join(root, group, directory, 'package.json')
        if (!(yield* fs.exists(file))) continue
        names.push((yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(WorkspaceManifest)))).name)
      }
    }

    return new Set(names)
  })

/** A package manifest as the dependency classification reads it: the two sections a direct dependency can sit in. */
const DirectDependencies = Schema.Struct({
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

/** The two manifests a thin CLI is argued on: the client, and the core that assembles the built-ins. */
const manifests = ['apps/cli', 'packages/runtime']

const plugin = (directory: string, name: string): PluginPackage => ({ directory, name })

/** Two plugins and one test kit: enough for every kind, and no workspace read in the fixture tests. */
const context = {
  plugins: [plugin('plugins/threads', '@notrecode/threads'), plugin('plugins/drop', '@notrecode/drop')],
  testKits: new Set(['@notrecode/kernel-test']),
}

/** The kinds of one fixture file, one per line, so the fixture reads like the table it asserts. */
const kindsOf = (text: string): ReadonlyArray<ImportKind> =>
  CompositionImports.classified({ file: { path: 'apps/cli/src/fixture.ts', text }, context }).map(entry => entry.kind)

/**
 * The plugin sets `packages/runtime/distribution.json` carried inline before each surface became its own profile
 * document (plans/work/composition-from-profiles.md A9). Moving them must not change what any surface boots or ships.
 */
const inlineSets = {
  core: 'agent-loop checkpoints cli-repl config federation inbox memory plugin-manager processes tui web-auth',
  bootstrap: 'config doctor events-bus mcp plugin-manager storage-sqlite toolchain',
  offline:
    'agent-loop cli-repl decisions health inbox instructions leftovers memory models paired-servers processes runs terminal threads tools-core tracing ui-kit usage web-app web-auth web-preferences',
}

/** The default profile's built-in switches as they were, in order; `:off` marks one it names but turns off. */
const inlineDefaultBuiltins =
  'threads runs inbox notification-routing mcp usage decisions tracing health budgets triggers delegation goals decide plans handoff host-open project-scripts host-monitor branch-map guards advisor reviews code-viewer pairing relay replay carrier-lan carrier-iroh backlog best-of evals workflows swarm agent-browser integration-queue cache agent-mail thread-notify thread-titles vision:off bubblify:off workstream workstream-github fleet:off compute:off compute-local:off compute-ssh:off compute-hetzner:off compute-microvm:off federation:off task-collab skills skill-bench prompt-stash whiteboard ui-kit launcher web-tools artifacts share-links portals team chat-bridge chat-discord chat-slack backup doctor toolchain secrets secret-stores secret-vaults secret-sharing pr-steward pools federation-discovery drafts spaces members presence:off participants server-clients ui-host docklayout webmcp tui-mcp web web-app paired-servers web-auth notification-os invites multiplayer:off drop tweet-context compositions external-hooks dsh-compat policies references agent-plan project-checks self-improve agent-presets agents agent-toolkit timestamps diagrams fork-sync inspect annotations cli-repl comments keep-awake starters side-chat leftovers activity catch-up themes tailscale tunnel:off disk models:off tools:off instructions:off memory:off checkpoints:off processes:off processes-supervisor:off terminal:off code-intel:off agent-loop:off codemode:off watchtower:off sessions:off ai-accounts:off agent-runtimes:off workspace:off'

const packagesOf = (names: string) => names.split(' ').map(name => `@notrecode/${name}`)

describe('composition boundary', () => {
  it('classifies a type clause, a contract subpath, a plugin entry, a test kit and a built-in registry', () => {
    const text = [
      "import { a } from '@notrecode/threads'",
      "import type { B } from '@notrecode/threads'",
      "import { type C } from '@notrecode/threads/contracts'",
      "import { D } from '@notrecode/threads/contracts'",
      "import { E } from '@notrecode/drop/settings'",
      "import type { F } from '@notrecode/drop'",
      "import { G } from '@notrecode/plugin-manager/builtin'",
      "import { H } from '@notrecode/kernel-test'",
      "export { I } from '@notrecode/threads'",
      "export type { J } from '@notrecode/threads/contracts'",
      "const k = await import('@notrecode/threads')",
      "import { l } from '@notrecode/kernel'",
    ].join('\n')
    assert.deepStrictEqual(kindsOf(text), [
      'runtime',
      'type-only',
      'type-only',
      'contract',
      'contract',
      'type-only',
      'built-in registry',
      'test-kit',
      'runtime',
      'type-only',
      'runtime',
      'contract',
    ])
  })

  it('reads a dynamic import, and neither a comment nor a plain string', () => {
    const text = [
      "// import { a } from '@notrecode/threads'",
      "const b = '@notrecode/threads/cli/threads'",
      "const c = await import('@notrecode/threads/cli/threads')",
    ].join('\n')
    const found = CompositionImports.of({ path: 'apps/cli/src/fixture.ts', text })
    assert.deepStrictEqual(
      found.map(entry => `${entry.line}:${entry.specifier}:${entry.dynamic}`),
      ['3:@notrecode/threads/cli/threads:true'],
    )
  })

  it('reports only a plugin’s runtime code as a crossing, and an exact specifier or a whole file reviews it', () => {
    const text = [
      "import { a } from '@notrecode/threads/contracts'",
      "import { b } from '@notrecode/threads'",
      "const c = await import('@notrecode/threads')",
    ].join('\n')
    const crossings = CompositionImports.cross({ files: [{ path: 'apps/cli/src/fixture.ts', text }], context })
    assert.deepStrictEqual(crossings.map(CompositionImports.describe), [
      'apps/cli/src/fixture.ts:2 imports @notrecode/threads (plugins/threads runtime code)',
      'apps/cli/src/fixture.ts:3 imports @notrecode/threads (plugins/threads runtime code, dynamically)',
    ])
    assert.isFalse(CompositionImports.allowed(crossings[0]!, []))
    assert.isTrue(
      CompositionImports.allowed(crossings[0]!, [{ file: 'apps/cli/src/fixture.ts', specifier: '@notrecode/threads', reason: 'fixture' }]),
      'an exact pair matches',
    )
    assert.isTrue(
      CompositionImports.allowed(crossings[0]!, [{ file: 'apps/cli/src/fixture.ts', reason: 'fixture' }]),
      'a file entry covers every specifier it writes',
    )
    assert.isFalse(
      CompositionImports.allowed(crossings[1]!, [{ file: 'apps/cli/src/other.ts', specifier: '@notrecode/threads', reason: 'fixture' }]),
      'another file does not gain the same import',
    )
  })

  // reason: reads and parses every CLI source (121 files) and, on the same run, the workspace's plugin manifests
  it.effect(
    'the CLI imports no plugin runtime code its allowlist does not review',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const [files, context, allow] = yield* Effect.all([
          CompositionWorkspace.sources(root),
          CompositionWorkspace.context(root),
          CompositionWorkspace.allowlist(root),
        ])
        // A scan that read nothing would pass whichever way the CLI imports: say what it covered.
        assert.isAbove(context.plugins.length, 40, 'the workspace lists its plugin packages')
        assert.isAbove(files.length, 100, 'the scan reads every CLI source')
        const crossings = CompositionImports.cross({ files, context })
        assert.isAbove(crossings.length, 40, 'the CLI does read plugin code today; the allowlist is where that shows')
        assert.deepStrictEqual(
          crossings.filter(crossing => !CompositionImports.allowed(crossing, allow.imports)).map(CompositionImports.describe),
          [],
          'move plugin code behind the distribution, or review the import in tooling/composition/allow.json with its reason',
        )
        // An entry that matches nothing is a decision nobody revisited: the reviewed import moved or went away.
        const stale = allow.imports.filter(
          entry => !crossings.some(crossing => crossing.from === entry.file && (entry.specifier === undefined || entry.specifier === crossing.specifier)),
        )
        assert.deepStrictEqual(stale, [], 'drop the allowlist entries that no longer match an import')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  // reason: reads and parses every CLI source once more, for the four specifiers a presentation helper must never be
  it.effect(
    'the CLI kebabs, names, renders and reads fields through the core, never through a plugin',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const files = yield* CompositionWorkspace.sources(root)
        assert.isAbove(files.length, 100, 'the scan reads every CLI source')
        // `notre mcp serve` is the plugin's own surface, and a generated table names plugin commands by design.
        const judged = files.filter(file => file.path !== 'apps/cli/src/commands/mcp.ts' && !file.path.endsWith('.gen.ts'))
        const presentation = new Set(['kebab', 'cli-naming', 'render', 'schema-fields'].map(helper => `@notrecode/mcp/${helper}`))
        assert.deepStrictEqual(
          judged.flatMap(file =>
            CompositionImports.of(file)
              .filter(entry => presentation.has(entry.specifier))
              .map(entry => `${entry.from}:${entry.line} ${entry.specifier}`),
          ),
          [],
          'import it from @notrecode/runtime-contracts/<helper> (cli-naming is exposure-presentation): kebab, cli-naming, render and schema-fields are CLI presentation, not a plugin’s runtime code',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  // reason: reads and parses every CLI source once more (121 files) and reads the distribution's core
  it.effect(
    'the CLI reaches a plugin through a generated table, or from a package the distribution calls core',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const context = yield* CompositionWorkspace.context(root)
        const files = yield* CompositionWorkspace.sources(root)
        const distribution = yield* readDistribution({ root })
        // A `*.gen.ts` table is the one place a plugin module may be named: a build writes it from the distribution, so a
        // release with another plugin set has another table and this client is unchanged. Every other file that reaches a
        // plugin's runtime code names a package the distribution must call core — the plugins a boot cannot defer.
        const handWritten = files.filter(file => !file.path.endsWith('.gen.ts'))
        assert.isAbove(handWritten.length, 100, 'the scan reads every hand-written CLI source')
        assert.deepStrictEqual(
          CompositionImports.cross({ files: handWritten, context })
            .filter(crossing => !distribution.core.includes(crossing.packageName))
            .map(CompositionImports.describe),
          [],
          'a hand-written file names a plugin package the distribution does not call core: move the command to the owning plugin (its `notrecode.cli` rows and a `./cli/*` module) so a generated table loads it, or add it to packages/runtime/profiles/core.json with why the core itself must name it',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  // reason: reads and parses every CLI source once more (121 files), the distribution and the client's manifest
  it.effect(
    'the client installs the core plus what its generated tables name, and no plugin those tables dropped',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const context = yield* CompositionWorkspace.context(root)
        const files = yield* CompositionWorkspace.sources(root)
        const [distribution, manifest] = yield* Effect.all([
          readDistribution({ root }),
          fs
            .readFileString(path.join(root, 'apps/cli/package.json'))
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DirectDependencies)))),
        ])
        const expected = CliDependencies.expected({ core: distribution.core, tables: files.filter(file => file.path.endsWith('.gen.ts')) })
        const declared = CliDependencies.declared({ manifest, plugins: new Set(context.plugins.map(plugin => plugin.name)), expected })
        // A scan that declared nothing would pass either list: say what it covered.
        assert.isAbove(declared.length, 10, 'the client declares the plugin packages its generated tables load')
        // The install follows the distribution: a release whose tables change needs the same change in the manifest, so the
        // client never installs a plugin nothing loads, and never loads one it does not install.
        assert.deepStrictEqual(
          CliDependencies.gap({ declared, expected }),
          [],
          'declare what `apps/cli/src/*.gen.ts` and the distribution’s core name, drop every other plugin from apps/cli/package.json',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  // reason: reads the workspace manifests and imports the runtime's registry (every built-in entry module) once
  it.effect(
    'the distribution names the shipped plugin packages, and the registry reads its built-in set from its default profile',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const allow = yield* CompositionWorkspace.allowlist(root)
        const context = yield* CompositionWorkspace.context(root)
        const distribution = yield* fs
          .readFileString(path.join(root, allow.manifest))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DistributionFile))))
        const surfaces = yield* readDistribution({ root })
        // The defaults a distribution ships are a profile: the same document a person writes, not a format of our own.
        const profile = yield* Schema.decodeUnknownEffect(UserProfileFile)(surfaces.profile)
        const ids = Object.keys(profile.config?.plugins?.builtin ?? {})
        assert.isAbove(ids.length, 40, 'the default profile names the built-in set the release ships')
        assert.strictEqual(new Set(ids).size, ids.length, 'a built-in id appears once')
        // The registry reads that profile: the same ids and no entry the profile does not name. `requires` orders them.
        assert.deepStrictEqual(builtinPlugins.map(entry => entry.id).toSorted(), ids.toSorted())
        // The plugin packages a build ships: a minimal list of names, each a plugin of this workspace, none twice.
        const plugins = new Set(context.plugins.map(plugin => plugin.name))
        assert.isAbove(distribution.packages.length, 40, 'the distribution lists the plugin packages a release ships')
        assert.strictEqual(new Set(distribution.packages).size, distribution.packages.length, 'a package appears once')
        assert.deepStrictEqual(
          distribution.packages.filter(name => !plugins.has(name)),
          [],
          'every shipped package is a workspace plugin',
        )
        // The core: the plugin packages the `notre` core still names itself (`packages/runtime/profiles/core.json`). It is
        // required and non-empty, each name is a package this workspace holds, and a plugin among them is one the release ships —
        // otherwise the client would name a package the distribution does not install.
        const workspace = yield* workspacePackageNames(root)
        assert.isNotEmpty(surfaces.core, 'a release that names no core ships a client whose own boot cannot run')
        assert.strictEqual(new Set(surfaces.core).size, surfaces.core.length, 'a core package appears once')
        assert.deepStrictEqual(
          surfaces.core.filter(name => !workspace.has(name)),
          [],
          'the core names packages this workspace holds',
        )
        assert.deepStrictEqual(
          surfaces.core.filter(name => plugins.has(name) && !distribution.packages.includes(name)),
          [],
          'a plugin the core names is one the distribution ships',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  // reason: parses the runtime's 99 sources once more, for the imports a boot cannot defer
  it.effect(
    'the core keeps only the plugin imports its own layer composition needs, and reviews each of them',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const allow = yield* CompositionWorkspace.allowlist(root)
        const context = yield* CompositionWorkspace.context(root)
        const files = yield* CompositionWorkspace.runtimeSources(root)
        // A static import is a module edge the importer evaluates: only the boot's own Layer composition may keep one.
        const statics = files
          .flatMap(file => CompositionImports.classified({ file, context }))
          .filter(entry => entry.kind === 'runtime' && !entry.dynamic)
          .map(entry => `${entry.from} ${entry.specifier}`)
        assert.deepStrictEqual(
          statics,
          allow.runtimeStatic.map(entry => `${entry.file} ${entry.specifier}`),
          'defer the import with loadPlugin(...), move the module to a contract subpath, or review it in tooling/composition/allow.json with its reason',
        )
        assert.isBelow(statics.length, 20, 'a boot that statically imports every plugin is the problem, not a reviewed exception')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  // reason: parses the runtime's 99 sources and imports the generated loader table once
  it.effect(
    'the core names a plugin package through the generated loader table, never with its own specifier',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const allow = yield* CompositionWorkspace.allowlist(root)
        const context = yield* CompositionWorkspace.context(root)
        const files = yield* CompositionWorkspace.runtimeSources(root)
        const shipped = new Set(context.plugins.map(plugin => plugin.name))
        // A package root a source writes itself is a loader row nobody generated: the table is the only place for it.
        const handWritten = files
          .filter(file => !file.path.endsWith('plugin-loaders.gen.ts'))
          .flatMap(file => CompositionImports.of(file))
          .filter(entry => entry.dynamic && entry.subpath === '' && shipped.has(entry.specifier))
          .map(entry => `${entry.from}:${entry.line} ${entry.specifier}`)
        assert.deepStrictEqual(handWritten, [], 'load it with loadPlugin(...) from packages/runtime/src/plugin-loaders.gen.ts')
        // The table is generated from that manifest: it can only name a package the distribution ships.
        const distribution = yield* fs
          .readFileString(path.join(root, allow.manifest))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DistributionFile))))
        const listed = Object.keys(pluginLoaders)
        assert.isAbove(listed.length, 0, 'the core loads the built-in plugins by name')
        assert.deepStrictEqual(
          listed.filter(name => !distribution.packages.includes(name)),
          [],
          'a package the distribution does not ship cannot be in the loader table',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  // reason: parses both packages' sources (228 files) once, to judge every direct dependency of their manifests
  it.effect(
    'a direct dependency is what the package’s own imports say it is, never what its manifest section claims',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        for (const directory of manifests) {
          const manifest = yield* fs
            .readFileString(path.join(root, directory, 'package.json'))
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DirectDependencies))))
          const sources = yield* CompositionWorkspace.packageSources(root, directory)
          // A scan that read nothing would pass whichever way the manifest is written: say what it covered.
          assert.isAbove(sources.src.length, 60, `${directory} reads its whole \`src/\``)
          const classes = classifyDependencies({ manifest, src: sources.src, other: sources.other, externals: bundleExternals })
          assert.isAbove(classes.filter(entry => entry.verdict === 'runtime').length, 25, `${directory} imports the packages it declares at runtime`)
          // A package nothing names is what the loader table and the distribution own, not a direct declaration: it
          // would ship, install and be reported as a dependency while no line of the package reaches it.
          assert.deepStrictEqual(
            classes
              .filter(entry => entry.verdict === 'unused')
              .map(entry => `${directory}/package.json declares ${entry.name} in ${entry.section}, and no import names it`),
            [],
            'drop the declaration, or import the package where it belongs (a command surface loads through the generated table)',
          )
          // The section is the other half: `src/` loading a package needs it at runtime, so a dev dependency there is a
          // release that fails to resolve, and a type-only or test-only package in `dependencies` is one an install pays for.
          assert.deepStrictEqual(
            classes
              .filter(entry => (entry.verdict === 'runtime' || entry.verdict === 'built-in registry') !== (entry.section === 'dependencies'))
              .map(entry => `${directory}/package.json puts ${entry.name} in ${entry.section}, but it is ${entry.verdict}`),
            [],
            'a package `src/` loads belongs in `dependencies`; one `src/` only erases, or only the tests name, belongs in `devDependencies`',
          )
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})

describe('one profile document per surface', () => {
  // reason: reads the distribution and its four profile documents once
  it.effect(
    'each surface keeps the plugin set the distribution carried inline',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const distribution = yield* readDistribution({ root })
        assert.deepStrictEqual(distribution.core, packagesOf(inlineSets.core))
        assert.deepStrictEqual(distribution.bootstrap, packagesOf(inlineSets.bootstrap))
        assert.deepStrictEqual(distribution.offline, packagesOf(inlineSets.offline))
        assert.deepStrictEqual(
          distribution.surfaces.get('minimal-distribution'),
          [...new Set([...distribution.core, ...distribution.bootstrap])].sort(),
          'minimal-distribution is core ∪ bootstrap',
        )
        const profile = yield* Schema.decodeUnknownEffect(UserProfileFile)(distribution.profile)
        const builtins = Object.entries(profile.config?.plugins?.builtin ?? {})
        assert.strictEqual(builtins.map(([id, entry]) => (entry.enabled === false ? `${id}:off` : id)).join(' '), inlineDefaultBuiltins)
        assert.deepStrictEqual(distributionProfile.document, profile, 'the runtime boots the default profile the distribution points at')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect('each surface profile is a profile document the loader reads on its own', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
      for (const surface of surfaceNames) {
        const file = path.join(root, 'packages/runtime/profiles', `${surface === 'default' ? 'standard' : surface}.json`)
        const document = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(UserProfileFile))))
        assert.strictEqual(`${document.name}.json`, path.basename(file), 'a profile document is named after its file')
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
