import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { HeavyRuns, Host } from '@notrecode/host'
import { Console, DateTime, Effect, FileSystem, Option, Path, Runtime, Schema, Stdio, Stream } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { GateCache } from '../gate-cache/cache.ts'
import { expandInclude, plan } from './affected.ts'
import { typecheckInputs } from './inputs.ts'
import { checkersOverride, defaultCheckerCount } from './limits.ts'
import { MachineLock } from './machine-lock.ts'
import { Outside } from './outside.ts'
import { packageScopes, resolvePackageTokens } from './packages.ts'
import { TypecheckState } from './state.ts'
import { Orchestrator } from '../test-remote/orchestrator.ts'

/**
 * `node --run typecheck`: typecheck what a change can affect, with a bounded amount of memory, and skip the run when
 * nothing it reads has changed since its last green one.
 *
 * Measured on this Mac (verification/bench/typecheck/README.md): the whole repository at tsrs' own ten checkers peaks at 2.18 GiB,
 * which is what several agents running this at once did to a 16 GiB Linux box. Four checkers peak at 1.51 GiB, and a
 * change in one plugin costs 0.35 GiB and 0.4 s instead of 2.18 GiB and 1.7 s, because the run covers that plugin, the
 * packages that depend on it and tsrs' persisted incremental state.
 *
 * `node --run typecheck:all` is the whole-repository run the landing checklist and CI use. Both read their answer from
 * `tooling/gate-cache`: a green run whose inputs did not move is skipped, and a red run is never cached.
 *
 * On a machine with fleet workers configured (the orchestrator that hosts the agent threads) every entry refuses before
 * anything starts and names `node --run test:remote -- typecheck`, which runs the whole repository on a fleet host: a
 * scoped run there starts the same multi-GiB checker and competes with the threads the machine hosts.
 */

const usage = [
  'node tooling/typecheck/main.ts [--all] [--include <dir>...] [--no-cache] [<pkg>...] [-- <tsrs flags>]',
  '',
  '`node --run typecheck`: typecheck the packages a change can reach, plus the incremental state tsrs keeps for them.',
  '`node --run typecheck -- <pkg>`: typecheck one workspace package (full name, short name or directory).',
  '`node --run typecheck:all`: typecheck the whole repository, as CI and `node --run land` do.',
  'On a machine with fleet workers configured every one of them refuses and names the fleet command instead: one checker',
  'here slows every agent thread that machine hosts (`--allow-local` or NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1 runs it here).',
  '',
  '--all        typecheck the whole repository',
  '--include    typecheck these repo-relative directories (comma separated), as the result cache names the units that moved',
  '--no-cache   run tsrs even when no input changed',
  '--allow-local run it here on the orchestrator (a machine with fleet workers configured), which refuses every typecheck by default',
  '<pkg>...     workspace package name (@notrecode/acp), short name (acp) or directory (plugins/a)',
  '-- <flags>   pass everything after -- to tsrs, over the whole repository, uncached',
  '',
  'Environment:',
  '  NOTRECODE_TEST_REMOTE_ALLOW_LOCAL  1: the same opt-in as --allow-local',
  '  NOTRECODE_TYPECHECK_BASE      the revision the changed files are read against (default: origin/main, then main)',
  '  NOTRECODE_TYPECHECK_CHECKERS  tsrs checker threads, 1 to 32 (default: 4)',
  '  NOTRECODE_TYPECHECK_LOCK      off: skip the one-typecheck-per-machine wait (CI, a machine with memory to spare)',
  '  NOTRECODE_TYPECHECK_LOCK_DIR  where that lock lives (default: $XDG_CACHE_HOME/notrecode, then ~/.cache/notrecode)',
  '  NOTRECODE_TYPECHECK_STATE_DIR where tsbuildinfo is cached across workspaces (default: $XDG_CACHE_HOME/notrecode/typecheck-state)',
].join('\n')

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

/** tsrs reported a type error: its own output is above, and the run is red (a red run is never cached). */
class TypecheckFailed extends Schema.TaggedError<TypecheckFailed>()('TypecheckFailed', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

/** The repository root: `tooling/typecheck/main.ts` is two directories below it. */
const repoRoot = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.resolve(import.meta.dirname, '..', '..')
})

/** Where the generated scoped tsconfigs and the incremental state live: ignored with `node_modules`, never committed. */
const storeOf = Effect.fn('store of')(function* (root: string) {
  const path = yield* Path.Path

  return path.join(root, 'node_modules', '.cache', 'notrecode-typecheck')
})

/** A command's stdout, or `None` when it exits non-zero: a repository this cannot read is a run that covers everything. */
const capture = (options: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(options.command, options.args, { cwd: options.cwd, stdin: 'ignore' }))
      const [stdout] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))], {
        concurrency: 2,
      })
      const code = yield* handle.exitCode

      return code === 0 ? Option.some(stdout) : Option.none<string>()
    }),
  )

/** The revision the changed files are read against: the configured base, `origin/main`, then `main`. */
const baseOf = Effect.fn('base of')(function* (options: { readonly root: string; readonly configured: string | undefined }) {
  const candidates = [options.configured, 'origin/main', 'main'].filter((candidate): candidate is string => candidate !== undefined && candidate !== '')
  for (const candidate of candidates) {
    const merged = yield* capture({ command: 'git', args: ['merge-base', 'HEAD', candidate], cwd: options.root })
    if (Option.isSome(merged) && merged.value.trim() !== '') return Option.some(merged.value.trim())
  }

  return Option.none<string>()
})

/**
 * The changed files against a base commit: everything tracked that differs from it, plus every untracked file. A
 * deleted path counts: deleting a module breaks the imports of it, and the packages that import it are its dependents.
 */
const changedFilesOf = Effect.fn('changed files of')(function* (options: { readonly root: string; readonly base: string }) {
  const tracked = yield* capture({ command: 'git', args: ['diff', '--name-only', '--no-renames', '-z', options.base], cwd: options.root })
  const untracked = yield* capture({ command: 'git', args: ['ls-files', '--others', '--exclude-standard', '-z'], cwd: options.root })

  const names = [...Option.getOrElse(tracked, () => '').split('\u0000'), ...Option.getOrElse(untracked, () => '').split('\u0000')]
  return [...new Set(names.filter(name => name !== ''))].toSorted()
})

/** A short stable name for one scope: the generated config and its incremental state are named after it. */
const scopeNameOf = (include: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest
    const key = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(include.join('\n')))

    return key.slice(0, 16)
  }).pipe(Effect.provide(Digest.layerWebCrypto))

/**
 * The tsconfig an `affected` run checks: the root compiler options, and the `include` directories of the affected
 * packages as absolute paths, because tsconfig patterns resolve against the config's own directory and tsrs matches an
 * absolute entry where a `../` entry selects nothing (measured). Every ambient declaration file of the whole repository
 * (every `.d.ts` under the root include directories) rides along: an affected package reaches another package's module through an import, but never
 * that package's ambient `declare module` file, which the whole-repository check does see.
 */
const writeScopedConfig = Effect.fn('scoped config write')(function* (options: {
  readonly root: string
  readonly include: ReadonlyArray<string>
  readonly ambient: ReadonlyArray<string>
  readonly name: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const store = yield* storeOf(options.root)
  const file = path.join(store, `tsconfig-${options.name}.json`)
  const body = {
    extends: path.join(options.root, 'tsconfig.base.json'),
    include: [
      ...options.include.map(directory => path.join(options.root, directory)),
      ...options.ambient.filter(entry => !entry.endsWith('.ts')).map(directory => path.join(options.root, directory, '**', '*.d.ts')),
    ],
  }
  yield* fs.makeDirectory(store, { recursive: true })
  yield* fs.writeFileString(file, `${JSON.stringify(body, undefined, 2)}\n`)

  return file
})

/** tsrs over one config, with the checker bound and the incremental state it keeps between runs. */
const tsrs = (options: {
  readonly root: string
  readonly config: string
  readonly buildInfo: string
  readonly checkers: number
  readonly extra: ReadonlyArray<string>
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const args = [
        '--noEmit',
        '--fast',
        '--checkers',
        String(options.checkers),
        '--incremental',
        '--tsBuildInfoFile',
        options.buildInfo,
        '-p',
        options.config,
        ...options.extra,
      ]
      yield* fs.makeDirectory(path.dirname(options.buildInfo), { recursive: true })
      const handle = yield* spawner.spawn(
        ChildProcess.make(host.execPath, [path.join(options.root, 'node_modules', 'tsrs', 'bin', 'tsrs'), ...args], {
          cwd: options.root,
          stdin: 'ignore',
        }),
      )
      const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))], {
        concurrency: 2,
      })
      for (const line of `${stdout}${stderr}`.split('\n')) if (line !== '') yield* Console.error(line)
      if ((yield* handle.exitCode) !== 0) {
        return yield* new TypecheckFailed({
          message: 'tsrs found type errors',
          hint: 'Fix the errors above, then run node --run typecheck again.',
        })
      }

      return true
    }),
  )

/**
 * tsrs behind the machine-wide lock (`machine-lock.ts`): a second typecheck on this machine waits for the first,
 * printing who holds it, instead of starting another multi-GiB checker.
 */
const typecheck = Effect.fn('typecheck run')(function* (options: Parameters<typeof tsrs>[0]) {
  const host = yield* Host
  const env = yield* host.env
  const directory = MachineLock.directoryOf(env)
  if (MachineLock.disabled(env) || directory === undefined) return yield* tsrs(options)
  const since = `${DateTime.formatIso(yield* DateTime.now).slice(11, 19)} UTC`
  return yield* MachineLock.hold({
    directory,
    pid: host.pid,
    token: `${options.root} since ${since}`,
    isAlive: host.isAlive,
    pollEvery: '1 second',
    onWait: holder =>
      Console.log(`typecheck: waiting for the typecheck already running on this machine, ${holder} (NOTRECODE_TYPECHECK_LOCK=off skips the wait)`),
    run: tsrs(options),
  })
})

interface Arguments {
  readonly all: boolean
  readonly noCache: boolean
  readonly allowLocal: boolean
  /** Repo-relative directories to check, when the result cache decided which units moved. */
  readonly include: ReadonlyArray<string> | undefined
  /** Workspace package tokens named after `--` (`node --run typecheck -- <pkg>`). */
  readonly packages: ReadonlyArray<string>
  readonly extra: ReadonlyArray<string>
}

const flags = new Set(['--all', '--no-cache', '--allow-local'])

const parse = (args: ReadonlyArray<string>): Effect.Effect<Arguments, UsageError> => {
  const separator = args.indexOf('--')
  const head = separator === -1 ? args : args.slice(0, separator)
  const include: Array<string> = []
  const packages: Array<string> = []
  for (let index = 0; index < head.length; index += 1) {
    const arg = head[index] ?? ''
    if (arg === '--include') {
      const value = head[index + 1]
      if (value === undefined) return Effect.fail(new UsageError({ message: '--include needs at least one directory', hint: usage }))
      include.push(...value.split(',').filter(entry => entry !== ''))
      index += 1
    } else if (arg.startsWith('--include='))
      include.push(
        ...arg
          .slice('--include='.length)
          .split(',')
          .filter(entry => entry !== ''),
      )
    else if (flags.has(arg)) continue
    else if (arg.startsWith('-')) return Effect.fail(new UsageError({ message: `unknown argument ${arg}`, hint: usage }))
    else packages.push(arg)
  }
  const all = head.includes('--all')
  if (all && (include.length > 0 || packages.length > 0)) return Effect.fail(new UsageError({ message: '--all takes no package or --include', hint: usage }))
  if (include.length > 0 && packages.length > 0) return Effect.fail(new UsageError({ message: '--include takes no package name', hint: usage }))
  return Effect.succeed({
    all,
    noCache: head.includes('--no-cache'),
    allowLocal: head.includes('--allow-local'),
    include: include.length === 0 ? undefined : include,
    packages,
    extra: separator === -1 ? [] : args.slice(separator + 1),
  })
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const root = yield* repoRoot
  const options = yield* parse((yield* (yield* Stdio.Stdio).args).filter(arg => arg !== ''))
  // Every entry refuses here before it reads a config, a scope or the result cache: whole, scoped, --include, --no-cache
  // and a run with tsrs flags each start the same checker, and the fleet command covers every one of them.
  yield* Orchestrator.refuseLocalTypecheck({ cwd: root, allowLocal: options.allowLocal })
  const env = yield* host.env
  const override = checkersOverride(env['NOTRECODE_TYPECHECK_CHECKERS'])
  if (Option.isNone(override) && env['NOTRECODE_TYPECHECK_CHECKERS'] !== undefined && env['NOTRECODE_TYPECHECK_CHECKERS'] !== '')
    return yield* new UsageError({
      message: `NOTRECODE_TYPECHECK_CHECKERS=${env['NOTRECODE_TYPECHECK_CHECKERS']} is not a checker count`,
      hint: 'Set it to a whole number of checker threads between 1 and 32, or unset it for the default of four.',
    })
  const checkers = Option.getOrElse(override, () => defaultCheckerCount)
  const text = yield* fs.readFileString(path.join(root, 'tsconfig.json'))
  const config = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ include: Schema.Array(Schema.String) })))(text)

  const scoped = yield* Effect.gen(function* () {
    if (options.all) return undefined
    if (options.include !== undefined) {
      // The result cache names the units that moved; a directory it names that is not there would check nothing.
      for (const directory of options.include ?? []) {
        const resolved = path.resolve(root, directory)
        const inside = resolved === root || resolved.startsWith(`${root}${path.sep}`)
        const info = yield* fs.stat(resolved).pipe(Effect.orElseSucceed((): { readonly type: string } | undefined => undefined))
        if (!inside || info?.type !== 'Directory')
          return yield* new UsageError({ message: `--include ${directory} is not a directory inside this checkout`, hint: usage })
      }

      return {
        mode: 'affected' as const,
        reason: `--include names ${options.include?.length ?? 0} unit directories`,
        packages: [],
        include: [...(options.include ?? [])],
      }
    }
    if (options.packages.length > 0) {
      const packages = yield* packageScopes(root)
      const include = yield* expandInclude({ root, include: config.include })
      const selected = resolvePackageTokens({ tokens: options.packages, packages, include })
      if (selected._tag === 'Invalid') return yield* new UsageError({ message: selected.message, hint: `${selected.hint}\n\n${usage}` })
      return {
        mode: 'package' as const,
        reason: selected.selection.packages.map(pkg => pkg.name).join(', '),
        packages: selected.selection.packages.map(pkg => pkg.name),
        include: selected.selection.include,
      }
    }
    const base = yield* baseOf({ root, configured: env['NOTRECODE_TYPECHECK_BASE'] })
    if (Option.isNone(base))
      return { mode: 'all' as const, reason: 'no revision to compare against (git merge-base origin/main, main)', packages: [], include: [] }
    const changed = yield* changedFilesOf({ root, base: base.value })
    const packages = yield* packageScopes(root)
    const include = yield* expandInclude({ root, include: config.include })

    // `git grep` exits 1 when nothing matches, which this repository never does: no answer keeps the whole run.
    const imports = yield* capture({
      command: 'git',
      args: ['grep', '--untracked', '--no-color', '-I', '-oE', Outside.importPattern, '--', '*.ts', '*.tsx', '*.mts', '*.cts'],
      cwd: root,
    })
    const listing = (...args: ReadonlyArray<string>) => capture({ command: 'git', args: ['ls-files', '-z', ...args], cwd: root })
    const present = yield* listing('--cached', '--others', '--exclude-standard')
    const gone = new Set(Option.getOrElse(yield* listing('--deleted'), () => '').split('\u0000'))
    const before = yield* capture({ command: 'git', args: ['show', `${base.value}:package.json`], cwd: root })
    const after = yield* fs.readFileString(path.join(root, 'package.json'))
    const outside = Option.getOrUndefined(
      Option.map(Option.all({ imports, present }), found => ({
        graph: Outside.graph({ printed: found.imports, files: new Set(found.present.split('\u0000').filter(file => !gone.has(file))) }),
        include: config.include,
        scriptsOnly: Option.isSome(before) && Outside.scriptsOnly(before.value, after),
      })),
    )

    return plan({ changed, packages, include, outside })
  })

  const chosen = scoped ?? { mode: 'all' as const, reason: '', packages: [], include: [] }
  if (chosen.mode === 'none') {
    yield* Console.log(`typecheck: nothing to check (${chosen.reason})`)
    return
  }
  if (options.all) yield* Console.log('typecheck: whole repository (--all)')
  else if (chosen.mode === 'all') yield* Console.log(`typecheck: whole repository (${chosen.reason})`)
  else if (chosen.mode === 'package') yield* Console.log(`typecheck: package ${chosen.reason}: ${chosen.include.join(', ')}`)
  else yield* Console.log(`typecheck: affected (${chosen.reason}): ${chosen.packages.join(', ')}`)

  const store = yield* storeOf(root)
  const scope = chosen.mode === 'all' ? 'all' : yield* scopeNameOf(chosen.include)
  const configPath = chosen.mode === 'all' ? 'tsconfig.json' : yield* writeScopedConfig({ root, include: chosen.include, ambient: config.include, name: scope })
  const buildInfo = path.join(store, `${scope}.tsbuildinfo`)
  const stateDirectory = TypecheckState.directoryOf(env)
  const cacheFile = stateDirectory === undefined ? undefined : path.join(stateDirectory, `${scope}.tsbuildinfo`)
  const run = (extra: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      // The whole repository is the heavy kind (orchestrator's decision, 2026-12-22; the owner may veto): it takes a slot, or inherits the one
      // a run around it holds. Queued, it says so in one line and ends with 75 rather than a failure.
      if (chosen.mode === 'all') {
        const admission = yield* HeavyRuns.admit({
          env,
          command: 'typecheck: whole repository',
          workspace: root,
          fleet: 'node --run test:remote -- typecheck',
        })
        if (admission._tag === 'Queued') {
          yield* Console.log(HeavyRuns.queuedLine({ position: admission.position, running: admission.running, fleet: 'node --run test:remote -- typecheck' }))

          return yield* Effect.sync(() => globalThis.process?.exit(75))
        }
        if (admission._tag === 'Admitted') globalThis.process.env[HeavyRuns.heavySlotVariable] = admission.token
      }
      if (cacheFile !== undefined) yield* TypecheckState.restore({ workspaceFile: buildInfo, cacheFile })
      const passed = yield* typecheck({ root, config: configPath, buildInfo, checkers, extra })
      if (cacheFile !== undefined) yield* TypecheckState.save({ workspaceFile: buildInfo, cacheFile })

      return passed
    })
  if (options.extra.length > 0) {
    yield* run(options.extra)
    return
  }
  const outcome = yield* GateCache.runCached({
    scope: {
      gate: 'typecheck',
      root,
      globs: typecheckInputs(chosen.mode === 'all' ? config.include : chosen.include),
      noCache: options.noCache,
    },
    run: run([]),
  })
  if (outcome.cached) yield* Console.log('typecheck: skipped, no input changed since the last green run (--no-cache runs it)')
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
