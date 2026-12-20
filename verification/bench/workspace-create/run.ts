/**
 * What a new workspace costs to ready when its recipe copies a large untracked payload: `workspaces.create` cold and warm,
 * plus what the same copy costs as a clone instead of a read-and-write, on this box's filesystem.
 *
 *   node verification/bench/workspace-create/run.ts [--runs 15] [--mb 200] [--files 400] [--keep]
 *
 * The fixture is a scratch jj repository in the box's temp directory: a tracked `README.md` with `main` as its bookmark, a
 * `.gitignore` naming `vendor/`, a `.notrecode/workspace.json` with `copy: ["vendor/**"]` and one `setup` command, and
 * `vendor/` holding `--files` files of `--mb` MiB in total. The payload is not called `node_modules`: the recipe's copy
 * globs exclude it on purpose (`defaultCopyExcludes` in plugins/workspace/src/recipe.ts), and the `exclusion` line
 * measures that instead of assuming it.
 *
 * *warm* is a `workspaces.create` on a kernel built once, after the fixture is in memory. *cold* is the same call in a
 * fresh Node process (`--once`), so process start and kernel build land in `processMs`. Both always make a brand-new
 * workspace directory and delete it again, so `dstAllocBytes` is what one workspace wrote. Nothing flushes the page cache:
 * this is a cold start with a warm OS cache, the definition verification/bench/boot/README.md uses.
 *
 * The copy comparison runs the same `vendor/` copy directly with the box's `cp`: plain, and cloning when the filesystem
 * offers it (`cp --reflink=auto` on btrfs/XFS, `cp -c` — clonefile(2) — on APFS). That is what `copyInto` would pay if it
 * cloned instead of reading and writing every file.
 *
 * One JSON line per sample, then one summary line. A bench, not a test: it never asserts on time.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, type PlatformError, Schema, type Scope, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { makeKernel } from '@notrecode/kernel/kernel'
import { temporaryDatabase } from '../../../packages/kernel/test/database.ts'
import { ShellJobs, toolsCorePlugin, Workspace } from '../../../plugins/tools-core/src/index.ts'
import { workspacesCreate, workspacesRecipe, workspacesRemove } from '../../../plugins/workspace/src/contracts.ts'
import { workspacePlugin } from '../../../plugins/workspace/src/index.ts'
import { makeJj } from '../../../plugins/workspace/src/jj.ts'

class BenchFailed extends Schema.TaggedError<BenchFailed>()('WorkspaceCreateBenchFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** JJ has no identity on a fresh machine: the fixture's child processes get one explicitly. */
const jjEnvironment = { JJ_USER: 'Notrecode Bench', JJ_EMAIL: 'bench@notrecode.local' }

const recipe = { copy: ['vendor/**'], setup: ['printf ready > setup.txt'] }

const megabytes = (bytes: number) => Math.round((bytes / 1_048_576) * 10) / 10

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? 0)
}

const round = (value: number) => Math.round(value * 10) / 10

const series = (values: ReadonlyArray<number>) =>
  values.length === 0 ? null : { runs: values.length, median: round(median(values)), min: round(Math.min(...values)), max: round(Math.max(...values)) }

/** One `cp` variant's samples: time, what `du` charges the destination, and what the volume lost. */
const copySeries = (samples: ReadonlyArray<{ copyMs: number; dstAllocBytes: number; spaceDeltaBytes: number }>) => ({
  copyMs: series(samples.map(sample => sample.copyMs)),
  dstMb: megabytes(median(samples.map(sample => sample.dstAllocBytes))),
  spaceDeltaMb: megabytes(median(samples.map(sample => sample.spaceDeltaBytes))),
})

interface Options {
  readonly runs: number
  readonly mb: number
  readonly files: number
  readonly keep: boolean
  readonly once: boolean
  readonly project: string | undefined
  readonly thread: string
}

const parse = (args: ReadonlyArray<string>): Options => {
  const flag = (name: string) => {
    const index = args.indexOf(name)
    return index === -1 ? undefined : args[index + 1]
  }
  const count = (name: string, fallback: number) => {
    const parsed = Number(flag(name))
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
  }
  return {
    runs: count('--runs', 15),
    mb: count('--mb', 200),
    files: count('--files', 400),
    keep: args.includes('--keep'),
    once: args.includes('--once'),
    project: flag('--project'),
    thread: flag('--thread') ?? 'bench-warm',
  }
}

interface ToolResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

const run = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string | undefined } = {},
): Effect.Effect<ToolResult, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner | Scope.Scope> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, { cwd: options.cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', forceKillAfter: '30 seconds' }),
    )
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      { concurrency: 'unbounded' },
    )

    return { stdout, stderr, exitCode: Number(exitCode) }
  })

/** A command whose output the bench needs: a nonzero exit is a defect in the bench's environment, not a measurement. */
const output = (command: string, args: ReadonlyArray<string>) =>
  run(command, args).pipe(
    Effect.flatMap(result =>
      result.exitCode === 0
        ? Effect.succeed(result.stdout.trim())
        : Effect.die(new Error(`${command} ${args.join(' ')} exited ${result.exitCode}: ${result.stderr.trim()}`)),
    ),
  )

/** Allocated bytes under a directory: `du` counts blocks, so a clone counts the blocks it shares with its source. */
const allocatedBytes = (directory: string) =>
  output('du', ['-sk', directory]).pipe(
    Effect.map(text => Number(text.split(/\s+/u)[0]) * 1024),
    Effect.orElseSucceed(() => 0),
  )

/**
 * Bytes the volume reports as free. `du` cannot tell a clone from a copy — APFS and btrfs both charge a shared extent at
 * its full size — so what a copy actually wrote is the drop in free space, noisy on a box other agents share.
 */
const availableBytes = (directory: string) =>
  output('df', ['-P', '-k', directory]).pipe(
    Effect.map(text => Number(text.trim().split('\n')[1]?.split(/\s+/u)[3] ?? 0) * 1024),
    Effect.orElseSucceed(() => 0),
  )

/** An absolute path of an installed binary, found on PATH without spawning a shell. */
const executable = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const directory of (globalThis.process.env.PATH ?? '').split(':')) {
      if (directory.length === 0) continue
      const candidate = path.join(directory, name)
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
    }
    return yield* new BenchFailed({
      message: `${name} is not installed on PATH`,
      hint: `Install ${name}: the fixture is a real jj repository and the copy comparison uses the real cp.`,
    })
  })

/** The filesystem holding a directory: the `-T` column where `df` has one, else the mount table's type for that path. */
const filesystemOf = (directory: string) =>
  Effect.gen(function* () {
    const df = yield* run('df', ['-P', '-T', directory]).pipe(Effect.orElseSucceed(() => undefined))
    const columns = df?.stdout.trim().split('\n')[1]?.split(/\s+/u) ?? []
    if (df !== undefined && df.exitCode === 0 && columns.length > 1) return columns[1] ?? 'unknown'
    const mounts = yield* output('mount', []).pipe(Effect.orElseSucceed(() => ''))

    const matching = mounts
      .split('\n')
      .flatMap(line => {
        const match = /^.+ on (.+) \(([\w-]+)[,)]/u.exec(line)
        return match === null ? [] : [{ path: match[1] ?? '', type: match[2] ?? '' }]
      })
      .filter(mount => (mount.path === '/' ? directory.startsWith('/') : directory === mount.path || directory.startsWith(`${mount.path}/`)))
      .sort((left, right) => right.path.length - left.path.length)
    return matching[0]?.type ?? 'unknown'
  })

const hardware = Effect.gen(function* () {
  const platform = globalThis.process.platform
  const darwin = platform === 'darwin'
  const cpu = yield* (
    darwin ? output('sysctl', ['-n', 'machdep.cpu.brand_string']) : output('sh', ['-c', "lscpu | sed -n 's/^Model name: *//p' | head -1"])
  ).pipe(Effect.orElseSucceed(() => 'unknown cpu'))
  const cores = yield* (darwin ? output('sysctl', ['-n', 'hw.ncpu']) : output('nproc', [])).pipe(Effect.orElseSucceed(() => '?'))

  return { platform, cpu: cpu.trim(), cores: cores.trim(), node: globalThis.process.version }
})

const load = output('uptime', []).pipe(
  Effect.map(text => /load averages?: ([\d.,\s]+)/u.exec(text)?.[1]?.trim() ?? 'unknown'),
  Effect.orElseSucceed(() => 'unknown'),
)

/** A repeatable payload: not zeros, so the copy cannot ride a sparse-file or zero-page optimisation. */
const payload = (bytes: number) => {
  const buffer = new Uint8Array(bytes)
  let state = 1
  for (let index = 0; index < bytes; index++) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    buffer[index] = state % 256
  }
  return buffer
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const options = parse(yield* (yield* Stdio.Stdio).args)
  const command = yield* executable('jj')
  const git = yield* executable('git')
  const jj = yield* makeJj({ command, environment: jjEnvironment })
  const kernel = yield* makeKernel([workspacePlugin({ command, git: { command: git }, environment: jjEnvironment }), toolsCorePlugin()])

  /** One `workspaces.create`: time to the returned (already provisioned) workspace, its bytes, then remove it again. */
  const create = (project: string, thread: string) =>
    Effect.gen(function* () {
      const started = performance.now()
      const workspace = yield* kernel.invoke(workspacesCreate, { thread, project })
      const createMs = performance.now() - started
      const dstAllocBytes = yield* allocatedBytes(workspace.path)
      yield* kernel.invoke(workspacesRemove, { thread, confirm: true, force: true })

      return { createMs: round(createMs), dstAllocBytes }
    })

  // `--once`: the cold sample. One create in a fresh process, then exit; the parent times the whole process.
  if (options.once) {
    const project = options.project
    if (project === undefined)
      return yield* new BenchFailed({ message: '--once needs --project', hint: 'Run the bench without --once: it spawns the cold samples itself.' })
    yield* Console.log(JSON.stringify({ kind: 'create', phase: 'cold', run: 0, ...(yield* create(project, options.thread)) }))
    return
  }

  const root = yield* fs.makeTempDirectory({ prefix: 'notrecode-workspace-create-' })
  yield* Effect.gen(function* () {
    const main = path.join(root, 'project')
    const filesystem = yield* filesystemOf(root)
    const machine = yield* hardware
    const loadBefore = yield* load
    yield* Console.log(JSON.stringify({ kind: 'machine', filesystem, ...machine, load: loadBefore }))

    // The fixture: a real jj repository whose `main` is the base every workspace branches from.
    const write = (file: string, content: string | Uint8Array) =>
      Effect.gen(function* () {
        const target = path.join(main, file)
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        if (typeof content === 'string') yield* fs.writeFileString(target, content)
        else yield* fs.writeFile(target, content)
      })
    const initRepo = (repository: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(repository, { recursive: true })
        yield* jj.text(['git', 'init'], { cwd: repository })
        yield* fs.writeFileString(path.join(repository, 'README.md'), 'base\n')
        yield* jj.text(['describe', '-m', 'base'], { cwd: repository })
        yield* jj.text(['bookmark', 'create', 'main', '-r', '@'], { cwd: repository })
        yield* jj.text(['new'], { cwd: repository })
      })
    yield* initRepo(main)
    yield* write('.gitignore', 'vendor/\n')
    yield* write(path.join('.notrecode', 'workspace.json'), `${JSON.stringify(recipe, null, 2)}\n`)
    const bytesPerFile = Math.floor((options.mb * 1_048_576) / options.files)
    const chunk = payload(bytesPerFile)
    yield* Effect.forEach(
      Array.from({ length: options.files }, (_, index) => index),
      index => write(path.join('vendor', `${String(index).padStart(3, '0')}.bin`), chunk),
      { concurrency: 8, discard: true },
    )
    const fixtureBytes = bytesPerFile * options.files
    yield* Console.log(JSON.stringify({ kind: 'fixture', files: options.files, bytes: fixtureBytes, mb: megabytes(fixtureBytes) }))

    // What the recipe plans to copy, before any workspace exists — and what a `node_modules` glob gets instead.
    const preview = yield* kernel.invoke(workspacesRecipe, { thread: 'preview', project: main })
    yield* Console.log(
      JSON.stringify({ kind: 'recipe', copy: preview.copy, files: preview.files.length, withheld: preview.withheld.length, setup: recipe.setup }),
    )
    const excluded = path.join(root, 'excluded')
    yield* initRepo(excluded)
    yield* fs.writeFileString(path.join(excluded, '.gitignore'), 'node_modules/\n')
    yield* fs.makeDirectory(path.join(excluded, '.notrecode'), { recursive: true })
    yield* fs.writeFileString(path.join(excluded, '.notrecode', 'workspace.json'), JSON.stringify({ copy: ['node_modules/**'] }))
    yield* fs.makeDirectory(path.join(excluded, 'node_modules', 'pkg'), { recursive: true })
    yield* fs.writeFileString(path.join(excluded, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    const nodeModules = yield* kernel.invoke(workspacesRecipe, { thread: 'excluded', project: excluded })
    yield* Console.log(
      JSON.stringify({ kind: 'exclusion', pattern: 'node_modules/**', files: nodeModules.files.length, withheld: nodeModules.withheld.length }),
    )

    const warm: Array<{ createMs: number; dstAllocBytes: number }> = []
    const cold: Array<{ createMs: number; dstAllocBytes: number; processMs: number }> = []
    // Interleaved, so a machine that drifts (another agent building, a browser opening) moves both series together.
    for (let index = 0; index < options.runs; index++) {
      const sample = yield* create(main, `warm-${index}`)
      warm.push(sample)
      yield* Console.log(JSON.stringify({ kind: 'create', phase: 'warm', run: index + 1, ...sample }))

      const started = performance.now()
      const spawned = yield* run(globalThis.process.execPath, [
        path.join(import.meta.dirname, 'run.ts'),
        '--once',
        '--project',
        main,
        '--thread',
        `cold-${index}`,
      ])
      const processMs = round(performance.now() - started)
      const line = spawned.stdout
        .split('\n')
        .map(text => text.trim())
        .filter(text => text.startsWith('{'))
        .at(-1)
      if (spawned.exitCode !== 0 || line === undefined)
        return yield* new BenchFailed({
          message: `cold sample ${index + 1} exited ${spawned.exitCode}: ${spawned.stderr.trim().split('\n').slice(-3).join(' ')}`,
          hint: 'Run `node verification/bench/workspace-create/run.ts --once --project <repository> --thread cold-0` by hand to see the failure.',
        })
      const parsed: { createMs: number; dstAllocBytes: number } = JSON.parse(line)
      cold.push({ ...parsed, processMs })
      yield* Console.log(JSON.stringify({ kind: 'create', phase: 'cold', run: index + 1, ...parsed, processMs }))
    }

    // What the same create costs without the payload: the jj workspace, the record and the setup step alone, so the copy
    // is the difference between this row and the warm one.
    const bare = path.join(root, 'bare')
    yield* initRepo(bare)
    yield* fs.makeDirectory(path.join(bare, '.notrecode'), { recursive: true })
    yield* fs.writeFileString(path.join(bare, '.notrecode', 'workspace.json'), JSON.stringify({ setup: recipe.setup }))
    const baseline: Array<{ createMs: number; dstAllocBytes: number }> = []
    for (let index = 0; index < Math.min(5, options.runs); index++) {
      const sample = yield* create(bare, `bare-${index}`)
      baseline.push(sample)
      yield* Console.log(JSON.stringify({ kind: 'create', phase: 'baseline', run: index + 1, ...sample }))
    }

    // The same copy, without version control or the setup step, straight through the box's `cp`.
    const probeSource = path.join(root, 'probe-source')
    yield* fs.writeFileString(probeSource, 'probe\n')
    const cloneFlag = yield* Effect.gen(function* () {
      for (const candidate of ['--reflink=auto', '-c']) {
        const result = yield* run('cp', [candidate, probeSource, path.join(root, `probe-${candidate.replaceAll(/[^a-z]/gu, '')}`)]).pipe(
          Effect.orElseSucceed(() => undefined),
        )
        if (result !== undefined && result.exitCode === 0) return candidate
      }

      return undefined
    })
    yield* Console.log(JSON.stringify({ kind: 'clone', flag: cloneFlag ?? null }))
    const plain: Array<{ copyMs: number; dstAllocBytes: number; spaceDeltaBytes: number }> = []
    const cloned: Array<{ copyMs: number; dstAllocBytes: number; spaceDeltaBytes: number }> = []
    const copy = (variant: 'plain' | 'clone', index: number) =>
      Effect.gen(function* () {
        const destination = path.join(root, 'copy', `${variant}-${index}`)
        yield* fs.makeDirectory(destination, { recursive: true })
        const flags = variant === 'plain' || cloneFlag === undefined ? [] : [cloneFlag]
        const freeBefore = yield* availableBytes(root)
        const started = performance.now()
        const result = yield* run('cp', ['-R', ...flags, path.join(main, 'vendor'), path.join(destination, 'vendor')])
        const copyMs = round(performance.now() - started)
        const dstAllocBytes = yield* allocatedBytes(destination)
        const spaceDeltaBytes = freeBefore - (yield* availableBytes(root))
        yield* fs.remove(destination, { recursive: true, force: true })
        if (result.exitCode !== 0)
          return yield* new BenchFailed({
            message: `cp -R ${flags.join(' ')} exited ${result.exitCode}: ${result.stderr.trim()}`,
            hint: `Run \`cp -R ${flags.join(' ')} vendor <dir>\` by hand to see why.`,
          })

        return { copyMs, dstAllocBytes, spaceDeltaBytes }
      })
    for (let index = 0; index < options.runs; index++) {
      const sample = yield* copy('plain', index)
      plain.push(sample)
      yield* Console.log(JSON.stringify({ kind: 'copy', variant: 'plain', run: index + 1, ...sample }))
      if (cloneFlag !== undefined) {
        const clonedSample = yield* copy('clone', index)
        cloned.push(clonedSample)
        yield* Console.log(JSON.stringify({ kind: 'copy', variant: 'clone', run: index + 1, ...clonedSample }))
      }
    }

    yield* Console.log(
      JSON.stringify({
        kind: 'summary',
        filesystem,
        ...machine,
        fixture: { files: options.files, bytes: fixtureBytes, mb: megabytes(fixtureBytes) },
        clone: cloneFlag ?? null,
        load: { before: loadBefore, after: yield* load },
        warm: {
          createMs: series(warm.map(sample => sample.createMs)),
          dstMb: megabytes(median(warm.map(sample => sample.dstAllocBytes))),
        },
        cold: {
          createMs: series(cold.map(sample => sample.createMs)),
          processMs: series(cold.map(sample => sample.processMs)),
          dstMb: megabytes(median(cold.map(sample => sample.dstAllocBytes))),
        },
        baseline: {
          createMs: series(baseline.map(sample => sample.createMs)),
          dstMb: megabytes(median(baseline.map(sample => sample.dstAllocBytes))),
        },
        copy: {
          plain: copySeries(plain),
          clone: cloned.length === 0 ? null : copySeries(cloned),
        },
      }),
    )
  }).pipe(
    Effect.ensuring(
      Console.log(JSON.stringify({ kind: 'scratch', root, removed: !options.keep })).pipe(
        Effect.andThen(options.keep ? Effect.void : fs.remove(root, { recursive: true, force: true })),
        Effect.ignore,
      ),
    ),
  )
}).pipe(
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  Effect.provide(temporaryDatabase('workspace-create-bench.db')),
  Effect.provide(Workspace.layer('/notrecode-bench-installation')),
  Effect.provide(ShellJobs.layer),
)

await Effect.runPromise(program)
