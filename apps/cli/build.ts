// Builds the distributable CLI: the web UI (`apps/web/src/build.ts`) embedded in the bundle, then one minified rolldown
// bundle for Node, then (when bun is on PATH) the Bun bytecode binary, the default install artifact
// (`dist/notre-bun-bytecode`, installed as `notre`). `--plain-binary` also builds `dist/notre-bun`.
// `--targets <a,b>` builds the GitHub Release set instead: `dist/notre-<os>-<arch>` per target plus `dist/SHA256SUMS`.
// `--no-web` skips the UI: the bundle then serves `apps/web/dist` from disk, or answers 503 when a checkout has none. It
// embeds no plugin's `ui/` folder either, so a page served that way shows no plugin view: build with the UI to use one.
// `--web-dir <dir>` builds that UI there instead of into `apps/web/dist`, for a build beside something that reads the checkout.
// `--profile <surface>` ships only that surface's plugin packages (`packages/runtime/profiles/<surface>.json`); every other
// plugin package stays external, so the bundle reports it as not installed when a command reaches it.
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Clock, Effect, FileSystem, Option, Path, type PlatformError, Schema, Stdio } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { SecureRandom } from 'effect/crypto'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { OwnEntry } from '@notrecode/host'
import { build } from 'rolldown'
import { bundleExternals, bunCompileExternals } from '../../tooling/build-externals.ts'
import { distributionEntriesPlugin, readDistributionEntries, slimDistribution } from '../../tooling/composition/distribution-entries.ts'
import { PluginIndexBuild } from '../../tooling/composition/plugin-index-build.ts'
import { CompositionWorkspace } from '../../tooling/composition/workspace.ts'
import { cliMinify } from './build-options.ts'
import { publishDist } from './dist-swap.ts'
import { IsolationChild } from './isolation-child.ts'
import { contributedLoaders } from './src/contributed-loaders.gen.ts'
import { readUiFolders, uiAssetsPlugin } from './ui-assets.ts'
import { prepareWebAssets, webAssetsPlugin } from './web-assets.ts'

/**
 * Every file under `from` into `to` with its mode, except the tests: a `test/` folder and a `*_test.go` file are left out.
 * The approval setup builds its window and helper from these folders (`plugins/approved-command/src/programs.ts`).
 */
const copyWithoutTests = Effect.fn('build copy without tests')(function* (
  from: string,
  to: string,
): Effect.fn.Return<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(to, { recursive: true })
  const names = yield* fs.readDirectory(from)
  yield* Effect.forEach(
    names.filter(name => !name.endsWith('_test.go')),
    name =>
      Effect.gen(function* () {
        const source = path.join(from, name)
        const info = yield* fs.stat(source)
        if (info.type === 'Directory') {
          if (name !== 'test') yield* copyWithoutTests(source, path.join(to, name))
        } else if (info.type === 'File') {
          const target = path.join(to, name)
          yield* fs.copyFile(source, target)
          yield* fs.chmod(target, info.mode & 0o777)
        }
      }),
    { discard: true },
  )
})

/** The release targets, named `<os>-<arch>` like the assets, `SHA256SUMS` and the one-liner in `apps/cli/README.md`. */
const releaseTargets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'] as const
type ReleaseTarget = (typeof releaseTargets)[number]

class BuildFailed extends Schema.TaggedError<BuildFailed>()('BuildFailed', { message: Schema.String, hint: Schema.String }) {}

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

/** `--targets darwin-arm64,linux-x64`: comma-separated; an unknown name fails instead of silently shipping fewer assets. */
const parseTargets = (raw: string | undefined) =>
  Effect.gen(function* () {
    if (raw === undefined || raw.trim() === '') return undefined
    const names = raw
      .split(',')
      .map(name => name.trim())
      .filter(name => name !== '')
    const unknown = names.filter(name => !releaseTargets.some(target => target === name))
    if (unknown.length > 0)
      return yield* new BuildFailed({
        message: `unknown release target${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}`,
        hint: `Pass --targets with a comma-separated subset of: ${releaseTargets.join(', ')}.`,
      })
    const targets = releaseTargets.filter(target => names.includes(target))
    if (targets.length === 0)
      return yield* new BuildFailed({ message: '--targets was empty', hint: `Pass --targets with one of: ${releaseTargets.join(', ')}.` })

    return targets
  })

const buildCli = Effect.fn('cli build')(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const argv = yield* (yield* Stdio.Stdio).args
  const root = path.dirname(yield* path.fromFileUrl(new URL(import.meta.url)))
  // `--out-dir <dir>` builds elsewhere, so a test can own its bundle while another build rewrites `dist/`.
  const outDirFlag = argv.indexOf('--out-dir')
  const dist = outDirFlag === -1 ? path.join(root, 'dist') : path.resolve(argv[outDirFlag + 1] ?? 'dist')
  // Everything is written beside `dist` and published at the end, so a `notre serve` running the previous bundle keeps
  // finding its chunks while this build runs and after it (`dist-swap.ts`).
  const stage = `${dist}.next`
  const binaries = !argv.includes('--no-binaries')
  const plainBinary = argv.includes('--plain-binary')
  const web = !argv.includes('--no-web')
  const webDirFlag = argv.indexOf('--web-dir')
  const webDirValue = webDirFlag === -1 ? undefined : argv[webDirFlag + 1]
  if (webDirFlag !== -1 && (webDirValue === undefined || webDirValue === '' || webDirValue.startsWith('--')))
    return yield* new BuildFailed({
      message: '--web-dir needs a directory',
      hint: 'Name the directory to build the web UI into, or drop the flag to build it into apps/web/dist.',
    })
  const webDirectory = webDirValue === undefined ? undefined : path.resolve(webDirValue)
  const targetsFlag = argv.indexOf('--targets')
  const targets = yield* parseTargets(targetsFlag === -1 ? undefined : argv[targetsFlag + 1])
  if (targets !== undefined && !binaries)
    return yield* new BuildFailed({
      message: '--targets builds release binaries, so it cannot be combined with --no-binaries',
      hint: 'Drop --no-binaries for a release build, or drop --targets for the Node bundle alone.',
    })
  const entry = path.join(root, 'src/main.ts')
  // `root` is `apps/cli`: the UI's script and dist are two levels up.
  const repo = path.join(root, '..', '..')
  const profileFlag = argv.indexOf('--profile')
  const slim =
    profileFlag === -1
      ? undefined
      : yield* slimDistribution({ root: repo, name: argv[profileFlag + 1] ?? '' }).pipe(
          Effect.mapError(error => new BuildFailed({ message: error.message, hint: error.hint })),
        )
  const keep = slim?.keep
  if (keep !== undefined && binaries)
    return yield* new BuildFailed({
      message: '--profile builds a slim Node bundle; the Bun binaries embed every package they are given',
      hint: 'Add --no-binaries (and --out-dir outside the checkout, so a left-out package is not found in its node_modules).',
    })

  // The shared server names its slot by build: `<builtAtMs base36>-<8 hex>`, injected here so a terminal and the server
  // it spawned compare numbers instead of guessing (plans/03 §2.2). Bun compiles this bundle, so the id is already in it.
  const builtAt = yield* Clock.currentTimeMillis
  const buildId = `${builtAt.toString(36)}-${hex(SecureRandom.randomBytesUnsafe(4))}`
  const ownEntry = OwnEntry.fileName(buildId)

  yield* fs.remove(stage, { recursive: true, force: true })
  yield* fs.makeDirectory(stage, { recursive: true })

  // The UI ships inside every artifact, so a binary answers `GET /` with no checkout beside it. Building it here, not in a
  // CI step, keeps `node apps/cli/build.ts` the one command that produces an installable `notre`.
  const webAssets = web
    ? yield* prepareWebAssets({ root: repo, directory: webDirectory }).pipe(
        Effect.mapError(error => new BuildFailed({ message: error.message, hint: error.hint })),
      )
    : undefined
  if (webAssets !== undefined) yield* Console.log(`web assets\t${webAssets.files} files\t${(webAssets.compressedBytes / 1024).toFixed(0)} KiB br`)

  // The `ui/` folder of every plugin this build ships rides along too, embedded like the UI's own files: a binary has no
  // folder to read, so without this map every panel said "This view could not load" (`ui.module` served nothing). Without
  // the web UI there is no page to load a view, so `--no-web` embeds none.
  const uiAssets = web
    ? yield* readUiFolders({ root: repo, keep }).pipe(Effect.mapError(error => new BuildFailed({ message: error.message, hint: error.hint })))
    : undefined
  if (uiAssets !== undefined) yield* Console.log(`plugin ui\t${uiAssets.count} files\t${(uiAssets.bytes / 1024).toFixed(0)} KiB`)

  // The commit this bundle is built from, read before the bundle so `notre --version` can name it: a bug report that says
  // `notre 0.0.1 (source 2721c4a4)` names the build, and `.source-commit` below lets a launcher compare files instead of
  // walking thousands. A tarball export has no Git metadata, and both then fall back to the bare version.
  const sourceCommit = yield* spawner.string(ChildProcess.make('git', ['rev-parse', 'HEAD'], { cwd: repo })).pipe(
    Effect.map(text => text.trim()),
    Effect.option,
  )
  const stamped = Option.filter(sourceCommit, commit => /^[0-9a-f]{40,64}$/u.test(commit))
  // The commit's own time, so `system.version` can say when this build's source was released.
  const sourceTime = Option.isSome(stamped)
    ? yield* spawner.string(ChildProcess.make('git', ['log', '-1', '--format=%cI', stamped.value], { cwd: repo })).pipe(
        Effect.map(text => text.trim()),
        Effect.option,
      )
    : Option.none<string>()

  // The literals the bundle is built with: its slot id, and the commit a bug report needs. A checkout with no Git
  // metadata defines `undefined`, which is exactly what a source run reads, so `--version` falls back to the bare version.
  const define = {
    'globalThis.NOTRE_BUILD_ID': JSON.stringify(buildId),
    'globalThis.NOTRE_SOURCE_COMMIT': Option.isSome(stamped) ? JSON.stringify(stamped.value) : 'undefined',
    'globalThis.NOTRE_SOURCE_TIME': Option.isSome(sourceTime) && sourceTime.value !== '' ? JSON.stringify(sourceTime.value) : 'undefined',
  }

  // The default profile's built-in entries, from the plugin index: each package's `./builtin` becomes a lazy chunk the
  // bundled runtime imports by package name instead of by a path a bundle does not have.
  const distributionEntries = (yield* readDistributionEntries()).filter(file => keep === undefined || keep.has(file.package))
  yield* Console.log(`plugin index\t${distributionEntries.length} built-in entry packages`)

  // The isolated plugin child a binary carries (M73): self-contained, since a home has no `node_modules` for its imports,
  // built before the bundle so the bundle can embed it, and dropped from the stage once packed. Only a binary needs it:
  // the Node bundle runs `dist/isolation/` (below), so `--no-binaries` leaves the placeholder `null`.
  const embeddedChild = binaries
    ? yield* Effect.gen(function* () {
        const directory = path.join(stage, '.isolation-embedded')
        yield* Effect.promise(() =>
          build({
            input: {
              'isolate-runner': path.join(repo, 'packages/plugin-host/src/isolation/isolate-runner.ts'),
              'plugin-api': path.join(repo, 'packages/runtime/src/plugin-api-child.ts'),
            },
            platform: 'node',
            external: [...bundleExternals],
            logLevel: 'warn',
            output: { dir: directory, entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs', format: 'esm', minify: true },
          }),
        )
        const packed = yield* IsolationChild.pack(directory)
        yield* fs.remove(directory, { recursive: true })

        return packed
      })
    : undefined
  if (embeddedChild !== undefined)
    yield* Console.log(`isolation child\t${embeddedChild.files} files\t${(embeddedChild.bytes / 1024).toFixed(0)} KiB gz\tembedded ${embeddedChild.id}`)

  // The codemode sandbox child a binary carries: `node --permission` cannot read a binary's embedded file system, so
  // the runner is bundled, packed and written under the installation's data directory the first time a program runs.
  // Only a binary needs it: a Node bundle runs `dist/codemode/` (below), so `--no-binaries` leaves the placeholder `null`.
  const embeddedRunner = binaries
    ? yield* Effect.gen(function* () {
        const directory = path.join(stage, '.codemode-embedded')
        yield* Effect.promise(() =>
          build({
            input: { 'sandbox-runner': path.join(repo, 'plugins/codemode/src/sandbox-runner.ts') },
            platform: 'node',
            external: [...bundleExternals],
            logLevel: 'warn',
            output: { dir: directory, entryFileNames: '[name].mjs', format: 'esm', minify: true },
          }),
        )
        const packed = yield* IsolationChild.pack(directory)
        yield* fs.remove(directory, { recursive: true })

        return packed
      })
    : undefined
  if (embeddedRunner !== undefined)
    yield* Console.log(`codemode child\t${embeddedRunner.files} file\t${(embeddedRunner.bytes / 1024).toFixed(0)} KiB gz\tembedded ${embeddedRunner.id}`)

  // Dynamic imports stay lazy only when they are real chunks; the entry is one file and each command keeps its own.
  const commandResolutions = PluginIndexBuild.resolutions()
  const output = yield* Effect.promise(() =>
    build({
      input: entry,
      platform: 'node',
      transform: { define },
      // `bun:sqlite` has no ESM specifier for a Node bundle, and the iroh addon cannot be bundled at all.
      // A slim build leaves out the runtime code of every plugin package outside its profile (`slimDistribution`).
      external: [...bundleExternals, ...(slim?.external === undefined ? [] : [slim.external])],
      // The only modules these maps replace; `--no-web` leaves both UI placeholders `null`.
      plugins: [
        commandResolutions.plugin,
        distributionEntriesPlugin(distributionEntries),
        ...(webAssets === undefined ? [] : [webAssetsPlugin(webAssets)]),
        ...(uiAssets === undefined ? [] : [uiAssetsPlugin(uiAssets)]),
        ...(embeddedChild === undefined ? [] : [IsolationChild.plugin(embeddedChild)]),
        ...(embeddedRunner === undefined ? [] : [IsolationChild.runnerPlugin(embeddedRunner)]),
      ],
      logLevel: 'warn',
      output: { dir: stage, entryFileNames: ownEntry, format: 'esm', minify: cliMinify, codeSplitting: true, chunkFileNames: 'chunks/[name]-[hash].mjs' },
    }),
  )

  // The command's stable name only imports the build's entry. Chunks import what they share with the entry back from it,
  // so an entry named `notre.mjs` handed a running server's chunks the next build's modules, and booted twice under a copy.
  // The skills plugin reads the shipped pack beside the bundle, including in an out-of-tree distribution.
  yield* fs.copy(path.resolve(root, '../../packs/notrecode-skills/skills'), path.join(stage, 'skills'))
  // The approval setup builds its window and helper from the plugin's `mac/`, `native/` and `install/` folders, which the
  // plugin finds beside the bundle (`sourcesFolderOf`). A slim build that leaves the plugin out ships none of them.
  if (keep === undefined || keep.has('@notrecode/approved-command')) {
    const pluginFolder = path.resolve(root, '../../plugins/approved-command')
    yield* Effect.forEach(
      ['mac', 'native', 'install'],
      folder => copyWithoutTests(path.join(pluginFolder, folder), path.join(stage, 'approved-command', folder)),
      { discard: true },
    )
  }
  const entryFile = path.join(stage, ownEntry)
  const [shebang] = (yield* fs.readFileString(entryFile)).split('\n', 1)
  yield* fs.writeFileString(path.join(stage, 'notre.mjs'), `${shebang?.startsWith('#!') === true ? `${shebang}\n` : ''}import './${ownEntry}'\n`)
  const bundle = yield* fs.stat(entryFile)
  yield* Console.log(`dist/${ownEntry}\t${(Number(bundle.size) / 1024).toFixed(0)} KiB\tbuild ${buildId}`)

  // The release half of the plugin index (tooling/composition/README.md, how a surface composes): the chunk each embedded entry
  // landed in and each command's chunk closure, read from rolldown's own output beside the bundle it describes.
  const indexFailed = (error: { readonly message: string }) =>
    new BuildFailed({ message: error.message, hint: 'Run node --run regen, then rebuild: the plugin index reads the generated tables.' })
  const loaderTable = yield* fs.readFileString(path.join(repo, PluginIndexBuild.loaderTableFile))
  const commands = yield* PluginIndexBuild.checkCommands({ rows: PluginIndexBuild.commandsOf(loaderTable), registered: [...contributedLoaders.keys()] }).pipe(
    Effect.mapError(indexFailed),
  )
  const builtIndex = PluginIndexBuild.releaseIndex({
    root: repo,
    plugins: yield* CompositionWorkspace.packages(repo).pipe(
      Effect.mapError(() => indexFailed({ message: 'could not read the plugin packages under plugins/' })),
    ),
    chunks: output.output.flatMap(file => (file.type === 'chunk' ? [file] : [])),
    entries: distributionEntries,
    commands,
    resolved: commandResolutions.resolved,
  })
  // A slim bundle's index names only what it ships: a command of a package left out is not this build's to describe.
  const releaseIndex = keep === undefined ? builtIndex : { ...builtIndex, commands: builtIndex.commands.filter(row => keep.has(row.package)) }
  const homeless = releaseIndex.entries.filter(entry => entry.chunk === null).map(entry => entry.package)
  if (homeless.length > 0)
    return yield* new BuildFailed({
      message: `no chunk carries the built-in entry of ${homeless.join(', ')}`,
      hint: 'Check that tooling/composition/distribution-entries.ts still replaces packages/runtime/src/distribution-bundle.ts in this build.',
    })
  yield* fs.writeFileString(path.join(stage, 'plugin-index.json'), `${JSON.stringify(releaseIndex, null, 2)}\n`)
  const unknown = releaseIndex.commands.filter(row => row.closure.status === 'unknown').length
  yield* Console.log(
    `dist/plugin-index.json\t${releaseIndex.entries.length} entries, ${releaseIndex.commands.length} commands (${unknown} unknown closure${unknown === 1 ? '' : 's'})`,
  )

  // An isolated plugin child runs `node <runner>`: a bundle has no source tree to point at, so it ships the two files that
  // child needs beside itself. `plugin-api.mjs` is the one module the child reads the plugin API from (a bundle inlined the
  // packages, so there is no per-package file), and every bare import stays external so the child resolves them from the
  // installation the runner is imported from, never a second copy inlined here.
  yield* Effect.promise(() =>
    build({
      // Absolute, like the entry above: a build run from another directory (a test, a packaged checkout) still resolves
      // the sources it ships beside the bundle.
      input: {
        'isolate-runner': path.join(repo, 'packages/plugin-host/src/isolation/isolate-runner.ts'),
        'plugin-api': path.join(repo, 'packages/runtime/src/plugin-api-child.ts'),
      },
      platform: 'node',
      external: [...bundleExternals, /^[^./]/u],
      logLevel: 'warn',
      output: { dir: path.join(stage, 'isolation'), entryFileNames: '[name].mjs', format: 'esm', minify: true },
    }),
  )
  yield* Console.log(`dist/isolation/\tisolate-runner.mjs, plugin-api.mjs\tisolated plugin child`)

  // The codemode sandbox child runs `node --permission <runner>`: a bundle has no source tree to point at, so it ships
  // the single self-contained runner file beside itself, and a program's permission is the read of that file only.
  yield* Effect.promise(() =>
    build({
      input: { 'sandbox-runner': path.join(repo, 'plugins/codemode/src/sandbox-runner.ts') },
      platform: 'node',
      external: [...bundleExternals, /^[^./]/u],
      logLevel: 'warn',
      output: { dir: path.join(stage, 'codemode'), entryFileNames: '[name].mjs', format: 'esm', minify: true },
    }),
  )
  yield* Console.log(`dist/codemode/\tsandbox-runner.mjs\tcodemode sandbox child`)

  // The bundle is current while the checkout still points at the commit it was built from, so the build records that
  // commit beside it: a launcher compares two files instead of walking thousands of them on every `notre` call.
  if (Option.isSome(stamped)) {
    yield* fs.writeFileString(path.join(stage, '.source-commit'), `${stamped.value}\n`)
    yield* Console.log(`dist/.source-commit\t${stamped.value.slice(0, 12)}\tsource commit`)
  } else yield* Console.log('dist/.source-commit\tskipped (no Git commit here: a launcher will run the sources)')
  if (!binaries) return yield* publishDist({ stage, dist, build: buildId })

  // Bun rebundles the Rolldown output. Keep the dev-only Vite loader external there too, including for an out-of-tree dist,
  // and node-pty: a binary opens terminals through Bun's own PTY (`plugins/processes/src/supervisor/pty.ts`) and never
  // loads the addon, whose platform package Bun could not embed. `oxc-parser` is Rolldown's external too, so Bun must be
  // told the same: resolving it against the bundle's directory failed the release compile (`tooling/build-externals.ts`).
  const bunExternals = bunCompileExternals.flatMap(name => ['--external', name])

  // `--compile-executable-path` is not used: Bun downloads the target's own runtime (one ~80 MiB fetch per new target), so
  // a release build needs the network; it does not need the target's OS, which is what lets one host build every asset.
  const crossCompile = (target: ReleaseTarget) => {
    const name = `notre-${target}`
    const command = [
      'build',
      '--compile',
      '--minify',
      '--bytecode',
      '--format=esm',
      ...bunExternals,
      `--target=bun-${target}`,
      '--outfile',
      path.join(stage, name),
      entryFile,
    ]
    return spawner.exitCode(ChildProcess.make('bun', command, { cwd: root, stdout: 'inherit', stderr: 'inherit' })).pipe(
      Effect.mapError(
        () =>
          new BuildFailed({
            message: `release binaries need bun, and it is not on PATH (target ${target})`,
            hint: `Run \`nix run nixpkgs#bun -- node apps/cli/build.ts --targets ${target}\`, or install Bun 1.4 or newer.`,
          }),
      ),
      Effect.filterOrFail(
        code => code === 0,
        () =>
          new BuildFailed({
            message: `bun could not compile the ${target} binary`,
            hint: `Run \`bun ${command.join(' ')}\` in ${root} to see Bun's own error (a download failure needs the network: Bun fetches the target's runtime).`,
          }),
      ),
      Effect.andThen(fs.stat(path.join(stage, name))),
      Effect.andThen(info => Console.log(`dist/${name}\t${(Number(info.size) / 1024 / 1024).toFixed(0)} MiB`)),
    )
  }

  const sha256 = (name: string) =>
    Effect.gen(function* () {
      const digest = yield* Digest.Digest
      return yield* digest.digestHex(Digest.sha256, yield* fs.readFile(path.join(stage, name)))
    }).pipe(Effect.provide(Digest.layerWebCrypto))

  if (targets !== undefined) {
    yield* Effect.forEach(targets, crossCompile, { discard: true })
    // `shasum -a 256 -c SHA256SUMS` and `sha256sum -c SHA256SUMS` both accept this format from inside `dist/`; the names
    // are relative so one file verifies the set wherever it is unpacked, and sorted so a rebuild produces the same file.
    const names = targets.map(target => `notre-${target}`).sort()
    const lines = yield* Effect.forEach(names, name => Effect.map(sha256(name), hash => `${hash}  ${name}`))
    yield* fs.writeFileString(path.join(stage, 'SHA256SUMS'), `${lines.join('\n')}\n`)
    yield* Console.log(`dist/SHA256SUMS\t${names.length} file${names.length === 1 ? '' : 's'}\tverify with \`shasum -a 256 -c SHA256SUMS\` in ${dist}`)
    return yield* publishDist({ stage, dist, build: buildId })
  }

  // Release binary: `bun build --compile --bytecode --format=esm` clears the startup budgets the Node bundle cannot
  // (README "Build and packaging" has the numbers). `--format=esm`: the bytecode variant defaults to CJS, which rejects
  // the entry's top-level await. It compiles rolldown's output, not the sources: Bun 1.4.2 drops the binding of `export * from
  // "ws"` in `@effect/platform-node-shared/NodeWS`, so `notre serve` died with `ReferenceError: ws is not defined`
  // (plans/upstream-issues.md row 4).
  const bun = (name: string, args: ReadonlyArray<string>) =>
    spawner
      .exitCode(
        ChildProcess.make('bun', ['build', '--compile', '--minify', ...bunExternals, ...args, '--outfile', path.join(stage, name), entryFile], {
          cwd: root,
          stdout: 'inherit',
          stderr: 'inherit',
        }),
      )
      .pipe(
        Effect.filterOrFail(code => code === 0),
        Effect.andThen(fs.stat(path.join(stage, name))),
        Effect.andThen(info => Console.log(`dist/${name}\t${(Number(info.size) / 1024 / 1024).toFixed(0)} MiB`)),
      )
  yield* Effect.andThen(bun('notre-bun-bytecode', ['--bytecode', '--format=esm']), plainBinary ? bun('notre-bun', []) : Effect.void).pipe(
    Effect.catch(() => Console.log('bun not available (nix run nixpkgs#bun -- node apps/cli/build.ts); skipped the compiled binary')),
  )
  yield* publishDist({ stage, dist, build: buildId })
})

// The failure report Node prints carries the message only; the hint is what tells a maintainer how to fix the build.
buildCli()
  .pipe(Effect.tapErrorTag('BuildFailed', error => Console.error(`hint: ${error.hint}`)))
  .pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
