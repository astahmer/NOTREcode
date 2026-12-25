import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Array, Console, Effect, FileSystem, Option, Path, Result, Schema, Stdio } from 'effect'
import * as Yaml from 'effect/encoding/Yaml'
import { Tree } from '../composition/tree.ts'
import { FanInGraph } from '../fan-in/graph.ts'
import { ImportScan } from '../tree-rules/rules/imports.ts'

/**
 * `node tooling/land-queue/consumer-packages.ts <from> <to>`: whether `pnpm-lock.yaml` gives the landing consumer other
 * installed packages at `<to>` than at `<from>`. It prints `same`, or the first package that differs, or why it cannot
 * tell. The consumer's self-update holds new batches back for a lockfile change on every answer but `same`
 * (`plugins/integration-queue/src/landing-checkout.ts`).
 *
 * The packages are those the consumer's import closure and the queue's own tooling name in an import, each resolved from
 * the workspace package its file sits in, and everything those packages depend on, as the lockfile writes it.
 */

const entry = 'plugins/integration-queue/src/landing-ledger-main.ts'
const spawned = ['tooling/land-queue', 'tooling/land-line']

const Versions = Schema.Record(Schema.String, Schema.String)
const Importer = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Struct({ version: Schema.String })))
const Snapshot = Schema.Struct({ dependencies: Schema.optionalKey(Versions), optionalDependencies: Schema.optionalKey(Versions) })
const Lockfile = Schema.Struct({
  importers: Schema.Record(Schema.String, Importer),
  packages: Schema.Record(Schema.String, Schema.Unknown),
  snapshots: Schema.Record(Schema.String, Snapshot),
})

const Sections = Schema.Record(Schema.String, Schema.Unknown)

/** The sections whose part in a package is in its key or its own entry: a catalog's version and a patch's hash too. */
const covered: ReadonlySet<string> = new Set(['importers', 'packages', 'snapshots', 'catalogs', 'patchedDependencies'])

/** An installed package a file imports, and the workspace package (`.` is the root) the file sits in. */
export interface PackageUse {
  readonly importer: string
  readonly name: string
}

interface Resolved {
  /** Each package the queue runs with, by its lockfile key, with all the lockfile says about it. */
  readonly packages: ReadonlyMap<string, string>
  /** What the lockfile says outside its lists of packages: settings, overrides and pnpm's own version. */
  readonly rest: string
}

const own = <A>(record: Readonly<Record<string, A>>, key: string) => (Object.hasOwn(record, key) ? record[key] : undefined)

/** The snapshot a dependency's version names. The version is the whole key for an alias and for a package named by a URL. */
const snapshotKey = (lock: typeof Lockfile.Type, name: string, version: string) =>
  [`${name}@${version}`, version].find(key => own(lock.snapshots, key) !== undefined)

/** Where Node looks for a package a file imports: its own workspace package, then the root. */
const versionOf = (lock: typeof Lockfile.Type, use: PackageUse) =>
  [use.importer, '.']
    .flatMap(importer => Object.values(own(lock.importers, importer) ?? {}))
    .map(section => own(section, use.name)?.version)
    .find(version => version !== undefined)

const resolve = (text: string, uses: ReadonlyArray<PackageUse>): Result.Result<Resolved, string> =>
  Result.gen(function* () {
    const documents = yield* Result.mapError(Yaml.parseAll(text), () => 'the lockfile could not be read')
    const last = documents.at(-1)
    const lock = yield* Result.mapError(Schema.decodeUnknownResult(Lockfile)(last), () => 'the lockfile has another shape')
    const whole = yield* Result.mapError(Schema.decodeUnknownResult(Sections)(last), () => 'the lockfile has another shape')
    const packages = new Map<string, string>()
    const next: globalThis.Array<readonly [string, string]> = []
    for (const use of uses) {
      const version = versionOf(lock, use)
      if (version === undefined) return yield* Result.fail(`${use.name} is not in the lockfile for ${use.importer}`)
      // Another workspace package: its files are in the import closure, not in the lockfile.
      if (version.startsWith('link:')) continue
      next.push([use.name, version])
    }
    for (let at = next.pop(); at !== undefined; at = next.pop()) {
      const key = snapshotKey(lock, ...at)
      const snapshot = key === undefined ? undefined : own(lock.snapshots, key)
      const facts = key === undefined ? undefined : own(lock.packages, key.replace(/\(.*$/u, ''))
      if (key === undefined || snapshot === undefined || facts === undefined) return yield* Result.fail(`${at[0]}@${at[1]} is not in the lockfile`)
      if (packages.has(key)) continue
      packages.set(key, JSON.stringify([facts, snapshot]))
      next.push(...Object.entries({ ...snapshot.dependencies, ...snapshot.optionalDependencies }))
    }
    const rest = Object.entries(whole).filter(([section]) => !covered.has(section))

    return { packages, rest: JSON.stringify([documents.slice(0, -1), rest]) }
  })

/** `same`, the first package that differs between two lockfiles, or why nobody can tell. */
export const comparePackages = (input: { readonly from: string; readonly to: string; readonly uses: ReadonlyArray<PackageUse> }): string => {
  if (Array.isReadonlyArrayEmpty(input.uses)) return 'the queue names no installed package'
  const read = Result.all([resolve(input.from, input.uses), resolve(input.to, input.uses)])
  if (Result.isFailure(read)) return read.failure
  const [from, to] = read.success
  if (from.rest !== to.rest) return 'the settings of the lockfile changed'
  const changed = [...new Set([...from.packages.keys(), ...to.packages.keys()])].find(key => from.packages.get(key) !== to.packages.get(key))

  return changed ?? 'same'
}

const packageName = (specifier: string) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')

/** Every installed package the consumer and the tooling it spawns import, once per workspace package. */
export const consumerPackages = Effect.fn('consumer packages')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const tooling = yield* Effect.forEach(spawned, folder =>
    Effect.map(fs.readDirectory(path.join(root, folder)), names => names.filter(name => name.endsWith('.ts')).map(name => `${folder}/${name}`)),
  )
  const files = yield* Tree.read({ root, paths: yield* FanInGraph.closure({ root, entries: [entry, ...tooling.flat()] }) })
  const uses = new Map<string, PackageUse>()
  for (const file of files) {
    const [top = '', directory = ''] = file.path.split('/')
    const importer = `${top}/${directory}`
    for (const specifier of ImportScan.edges(file, { lazy: true })) {
      if (specifier.startsWith('.') || specifier.startsWith('node:')) continue
      const name = packageName(specifier)
      uses.set(`${importer} ${name}`, { importer, name })
    }
  }

  return [...uses.values()]
})

if (import.meta.main) {
  Effect.gen(function* () {
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(new URL('../..', import.meta.url))
    const [from = '', to = ''] = yield* (yield* Stdio.Stdio).args
    const lockfile = (sha: string) =>
      captureProcess({
        command: 'git',
        args: ['show', `${sha}:pnpm-lock.yaml`],
        cwd: root,
        timeout: '30 seconds',
        maxBytes: 16 * 1024 * 1024,
      }).pipe(
        Effect.map(ran => (ran.exitCode === 0 ? Option.some(ran.stdout) : Option.none())),
        Effect.catchTag('OutputCut', () => Effect.succeedNone),
      )
    const texts = Option.all(yield* Effect.all([lockfile(from), lockfile(to)]))
    const uses = yield* consumerPackages(root)
    yield* Console.log(
      Option.match(texts, {
        onNone: () => 'a lockfile could not be read from git',
        onSome: ([before, after]) => comparePackages({ from: before, to: after, uses }),
      }),
    )
  }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
}
