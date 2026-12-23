/**
 * Where the bytes of a release binary go (tooling/composition/README.md, the CLI core split): an empty Bun binary, the core-only set
 * (S1 bootstrap + S15 offline) and today's full set, each compiled with and without `--bytecode` and with and without
 * the embedded UI (`apps/web/dist` and every plugin's `ui/` folder). C3–C7 wait on these numbers: they say what a
 * standard pack can take out of the binary.
 *
 * The core-only bundle is today's bundle with every other plugin package left external, in rolldown and in Bun, so its
 * size is the floor of a binary that carries only the core: an import of an external package fails when it is reached,
 * and the bench reports which external packages the core still imports (the leaks C1's guard refuses) and whether the
 * compiled core answers `--version` and `--help` on a scratch home.
 *
 *     node apps/cli/bench/binary-size.ts --root ~/fleet/tmp-ci/c0b [--set full,core] [--no-ui-variants]
 *
 * `--root` is a new scratch directory; the markdown table goes to stdout and `<root>/binary-size.json` keeps every cell.
 * Measured on emi; the numbers live in `apps/cli/bench/binary-size.md`.
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Record, Schema, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { buildCoreBundle } from '../../../tooling/composition/core-bundle.ts'
import { CompositionWorkspace } from '../../../tooling/composition/workspace.ts'
import { readUiFolders, uiAssetsPlugin } from '../ui-assets.ts'
import { prepareWebAssets, webAssetsPlugin } from '../web-assets.ts'

/** S1: what boots, explains itself and installs the rest (the `packages/*` libraries are always in). */
const bootstrap = ['@notrecode/config', '@notrecode/plugin-manager', '@notrecode/mcp']
/** S15: what works offline from the binary alone: threads, models, the loop and its core tools, terminal, the web shell. */
const offline = [
  '@notrecode/threads',
  '@notrecode/runs',
  '@notrecode/models',
  '@notrecode/agent-loop',
  '@notrecode/tools-core',
  '@notrecode/instructions',
  '@notrecode/memory',
  '@notrecode/health',
  '@notrecode/usage',
  '@notrecode/tracing',
  '@notrecode/inbox',
  '@notrecode/processes',
  '@notrecode/terminal',
  '@notrecode/paired-servers',
  '@notrecode/web-app',
  '@notrecode/web-auth',
  '@notrecode/ui-kit',
]

class BenchFailed extends Schema.TaggedError<BenchFailed>()('BenchFailed', { message: Schema.String }) {}

interface Cell {
  readonly name: string
  readonly set: 'empty' | 'core' | 'full'
  readonly ui: boolean
  readonly bytecode: boolean
  readonly binaryBytes: number
  readonly bundleBytes: number
  readonly webCompressedBytes: number
  readonly pluginUiBytes: number
}

const flag = (argv: ReadonlyArray<string>, name: string) => {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}

const mib = (bytes: number) => (bytes / 1024 / 1024).toFixed(1)

const benchBinarySize = Effect.fn('bench binary-size')(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const argv = yield* (yield* Stdio.Stdio).args
  const cliRoot = path.join(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '..')
  const repo = path.join(cliRoot, '..', '..')
  const rootFlag = flag(argv, '--root')
  if (rootFlag === undefined) return yield* new BenchFailed({ message: 'pass --root <new scratch directory>' })
  const root = path.resolve(rootFlag)
  if (yield* fs.exists(root)) return yield* new BenchFailed({ message: `${root} exists: pass a new directory` })
  yield* fs.makeDirectory(root, { recursive: true })
  const sets = (flag(argv, '--set') ?? 'full,core').split(',').filter(set => set === 'full' || set === 'core')
  const uiVariants = argv.includes('--no-ui-variants') ? [true] : [true, false]
  // `--target bun-darwin-arm64` cross-compiles (Bun downloads that runtime once); a foreign binary is not smoke-run.
  const target = flag(argv, '--target')

  const coreSet = new Set([...bootstrap, ...offline])
  const plugins = yield* CompositionWorkspace.packages(repo).pipe(Effect.mapError(() => new BenchFailed({ message: 'cannot read plugins/' })))
  const coreDirectories = new Set(plugins.filter(plugin => coreSet.has(plugin.name)).map(plugin => plugin.directory.slice('plugins/'.length)))

  const webAssets = yield* prepareWebAssets({ root: repo }).pipe(Effect.mapError(error => new BenchFailed({ message: error.message })))
  const allUi = yield* readUiFolders({ root: repo }).pipe(Effect.mapError(error => new BenchFailed({ message: error.message })))
  // A plugin's `ui/` key starts with its served id; `web-push` lives in the inbox package.
  const coreUiIds = new Set([...coreDirectories, ...(coreSet.has('@notrecode/inbox') ? ['web-push'] : [])])
  const uiFor = (set: 'core' | 'full') => {
    if (set === 'full') return allUi
    const files = Record.filter(allUi.files, (_, key) => coreUiIds.has(key.split('/')[0] ?? ''))
    return {
      files,
      count: Object.keys(files).length,
      bytes: Object.values(files).reduce((sum, source) => sum + new TextEncoder().encode(source).byteLength, 0),
    }
  }

  const compile = (input: { readonly entry: string; readonly outfile: string; readonly bytecode: boolean; readonly externals: ReadonlyArray<string> }) =>
    spawner
      .exitCode(
        ChildProcess.make(
          'bun',
          [
            'build',
            '--compile',
            '--minify',
            ...(input.bytecode ? ['--bytecode', '--format=esm'] : []),
            ...(target === undefined ? [] : [`--target=${target}`]),
            ...['vite', '@lydell/node-pty', 'oxc-parser', ...input.externals].flatMap(name => ['--external', name]),
            '--outfile',
            input.outfile,
            input.entry,
          ],
          { cwd: cliRoot, stdout: 'ignore', stderr: 'inherit' },
        ),
      )
      .pipe(
        Effect.filterOrFail(
          code => code === 0,
          () => new BenchFailed({ message: `bun could not compile ${input.outfile}` }),
        ),
        Effect.andThen(fs.stat(input.outfile)),
        Effect.map(info => Number(info.size)),
      )

  const cells: Array<Cell> = []
  const smoke: Array<{ readonly binary: string; readonly command: string; readonly exitCode: number; readonly firstLine: string }> = []
  let staticLeaks: ReadonlyArray<string> = []
  let dynamicLeaks: ReadonlyArray<string> = []

  const emptyEntry = path.join(root, 'empty.mjs')
  yield* fs.writeFileString(emptyEntry, 'console.log("empty")\n')
  for (const bytecode of [false, true]) {
    const binaryBytes = yield* compile({ entry: emptyEntry, outfile: path.join(root, `empty${bytecode ? '-bytecode' : ''}`), bytecode, externals: [] })
    cells.push({
      name: `empty${bytecode ? ' · bytecode' : ''}`,
      set: 'empty',
      ui: false,
      bytecode,
      binaryBytes,
      bundleBytes: 21,
      webCompressedBytes: 0,
      pluginUiBytes: 0,
    })
    yield* Console.log(`empty bytecode=${bytecode}\t${mib(binaryBytes)} MiB`)
  }

  for (const set of sets) {
    for (const ui of uiVariants) {
      const label = `${set}-${ui ? 'ui' : 'no-ui'}`
      const dist = path.join(root, label)
      const uiAssets = uiFor(set)
      const bundle = yield* buildCoreBundle({
        root: repo,
        outDir: dist,
        keep: set === 'core' ? coreSet : undefined,
        plugins: ui ? [webAssetsPlugin(webAssets), uiAssetsPlugin(uiAssets)] : [],
      }).pipe(Effect.mapError(error => new BenchFailed({ message: error.message })))
      const bundleBytes = bundle.bytes
      const outside = bundle.outside
      if (set === 'core') {
        staticLeaks = bundle.staticOutside
        dynamicLeaks = bundle.dynamicOutside
      }
      for (const bytecode of [false, true]) {
        const outfile = path.join(root, `notre-${label}${bytecode ? '-bytecode' : ''}`)
        const binaryBytes = yield* compile({
          entry: path.join(dist, 'notre.mjs'),
          outfile,
          bytecode,
          externals: set === 'core' ? outside.flatMap(name => [name, `${name}/*`]) : [],
        })
        cells.push({
          name: `${set} · ${ui ? 'ui' : 'no ui'}${bytecode ? ' · bytecode' : ''}`,
          set,
          ui,
          bytecode,
          binaryBytes,
          bundleBytes,
          webCompressedBytes: ui ? webAssets.compressedBytes : 0,
          pluginUiBytes: ui ? uiAssets.bytes : 0,
        })
        yield* Console.log(`${label} bytecode=${bytecode}\t${mib(binaryBytes)} MiB\tbundle ${mib(bundleBytes)} MiB`)
        if (target === undefined && (!bytecode || ui)) {
          for (const command of ['--version', '--help']) {
            const home = path.join(root, 'homes', `${label}${bytecode ? '-bc' : ''}${command}`)
            yield* fs.makeDirectory(home, { recursive: true })
            const handle = ChildProcess.make(outfile, [command], { env: { NOTRECODE_HOME: home }, extendEnv: true, stdin: 'ignore' })
            const result = yield* spawner.string(handle).pipe(
              Effect.map(text => ({ exitCode: 0, firstLine: text.split('\n')[0] ?? '' })),
              Effect.catch(() => Effect.succeed({ exitCode: 1, firstLine: '' })),
            )
            smoke.push({ binary: path.basename(outfile), command, ...result })
          }
        }
      }
    }
  }

  yield* fs.writeFileString(
    path.join(root, 'binary-size.json'),
    `${JSON.stringify({ bun: yield* spawner.string(ChildProcess.make('bun', ['--version'])), cells, smoke, staticLeaks, dynamicLeaks, core: [...coreSet].sort() }, null, 2)}\n`,
  )
  const rows = cells.map(
    cell =>
      `| ${cell.name} | ${cell.binaryBytes.toLocaleString('en-US')} | ${mib(cell.binaryBytes)} | ${mib(cell.bundleBytes)} | ${mib(cell.webCompressedBytes)} | ${mib(cell.pluginUiBytes)} |`,
  )
  yield* Console.log(
    ['', '| binary | bytes | MiB | JS bundle MiB | web gz MiB | plugin ui MiB |', '| --- | ---: | ---: | ---: | ---: | ---: |', ...rows].join('\n'),
  )
  yield* Console.log(`\nsmoke: ${smoke.map(row => `${row.binary} ${row.command} → ${row.exitCode}`).join('; ')}`)
  yield* Console.log(`core → outside, static (${staticLeaks.length}): ${staticLeaks.join(' ')}`)
  yield* Console.log(`core → outside, dynamic only (${dynamicLeaks.length}): ${dynamicLeaks.join(' ')}`)
})

benchBinarySize().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
