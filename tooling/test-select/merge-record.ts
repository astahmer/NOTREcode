import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, FileSystem, Option, Order, Path, Record, Runtime, Schema, Stdio } from 'effect'
import { holdDurations, Results } from './hold-durations.ts'

/**
 * `node tooling/test-select/merge-record.ts --into <map dir> --from <record dir>`: fold the unit rows a partial run
 * recorded into the lander's map, so a test file the map does not know stops running on every gate (owner, 2026-12-13:
 * the map from Dec 8 left 201 unit files unrecorded, and each ran on every landing until main-check refreshed it).
 *
 * Only the rows the map lacks are taken: a gate runs main plus one line, and a line that is refused would otherwise
 * rewrite the rows of files main still has. A file the map knows keeps its row until main-check's full run replaces the
 * map. Durations (`results.json`) are folded the same way, so the budget prices the new file instead of guessing.
 *
 * `--newer` is the other direction, for main-check installing a fresh map over the lander's: `--into` is the fresh map,
 * `--from` the lander's, and only the rows the gates recorded after the fresh run started are kept (Vitest stamps each
 * row with its run's start, `at`). Those are files added since the fresh run's sha; an older row the fresh map lacks is
 * a file main no longer has, and goes with the old map. A file both maps know has its fresh duration held to
 * `HELD_GROWTH` times the lander's (`holdDurations`): the gate budget is spent in these seconds, and a run on a busy host
 * measures every file longer (2026-12-23: 34,242 s against 11,014 s for the same files, so a gate took 607 files where
 * it had taken 971).
 */

const Row = Schema.Struct({ at: Schema.optionalKey(Schema.Number), deps: Schema.Array(Schema.Number) })
const ProjectRecord = Schema.Struct({
  modules: Schema.Array(Schema.String),
  config: Schema.optionalKey(Row),
  globalSetup: Schema.optionalKey(Row),
  files: Schema.Record(Schema.String, Row),
})
const DependencyRecord = Schema.Struct({ version: Schema.optionalKey(Schema.Number), projects: Schema.Record(Schema.String, ProjectRecord) })
type DependencyRecord = typeof DependencyRecord.Type

/** When the run that recorded `record` started: its earliest row stamp, or none for a record with no stamped row. */
const recordedSince = (record: DependencyRecord): Option.Option<number> => {
  const stamps = Object.values(record.projects).flatMap(project => Object.values(project.files).flatMap(row => Option.toArray(Option.fromUndefinedOr(row.at))))
  return Array.isReadonlyArrayNonEmpty(stamps) ? Option.some(Array.min(stamps, Order.Number)) : Option.none()
}

/**
 * `into` with every file row of `from` it lacks, the modules re-interned into `into`'s list; the files taken, sorted.
 * With `newer`, only rows stamped after `into`'s own run started are taken, and none when `into` has no stamped row (it
 * cannot tell a newer row from a stale one then).
 *
 * With `unite`, a row both have keeps the modules of both when `from`'s is the later one (`tooling/test-select/t.ts`: a
 * checkout's own run knows an import the fleet's map does not, and a run that failed while loading knows fewer).
 */
export const mergeRecord = (input: {
  readonly into: DependencyRecord
  readonly from: DependencyRecord
  readonly newer?: boolean | undefined
  readonly unite?: boolean | undefined
}) => {
  const taken: Array<string> = []
  const since = input.newer === true ? recordedSince(input.into) : Option.none()
  const keeps = (at: number | undefined) => input.newer !== true || (Option.isSome(since) && at !== undefined && at > since.value)
  const projects = Record.map(input.into.projects, (project, name) => {
    const source = input.from.projects[name]
    if (source === undefined) return project
    const modules = [...project.modules]
    const index = new Map(modules.map((module, at) => [module, at]))
    const intern = (module: string) => {
      const known = index.get(module)
      if (known !== undefined) return known
      index.set(module, modules.length)
      modules.push(module)
      return modules.length - 1
    }
    const files = { ...project.files }
    for (const [file, row] of Object.entries(source.files)) {
      const known = files[file]
      if (known !== undefined && (input.unite !== true || (row.at ?? 0) <= (known.at ?? 0))) continue
      if (!keeps(row.at)) continue
      const loaded = row.deps.flatMap(at => Option.toArray(Option.fromUndefinedOr(source.modules[at])).map(intern))
      const deps = [...new Set([...(known?.deps ?? []), ...loaded])]
      files[file] = row.at === undefined ? { deps } : { at: row.at, deps }
      taken.push(`${name}:${file}`)
    }
    return { ...project, modules, files }
  })
  return { record: { ...input.into, projects }, taken: taken.sort() }
}

/** `into` with the durations of the files it lacks from `from`; with `only` (`project:file` ids), of those files alone. */
export const mergeResults = (input: { readonly into: Results; readonly from: Results; readonly only?: ReadonlyArray<string> | undefined }): Results => ({
  ...input.into,
  projects: Record.map(input.into.projects, (project, name) => ({
    files: {
      ...Record.filter(input.from.projects[name]?.files ?? {}, (_, file) => input.only === undefined || input.only.includes(`${name}:${file}`)),
      ...project.files,
    },
  })),
})

export const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(DependencyRecord))
const decodeResults = Schema.decodeUnknownOption(Schema.fromJsonString(Results))

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
}

const usage = 'node tooling/test-select/merge-record.ts --into <map dir> --from <record dir> [--newer]'

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const value = (flag: string) => Option.fromUndefinedOr(args[args.indexOf(flag) + 1]).pipe(Option.filter(() => args.includes(flag)))
  const into = value('--into')
  const from = value('--from')
  if (Option.isNone(into) || Option.isNone(from))
    return yield* new UsageError({ message: `merge-record: ${usage}`, hint: "Name the lander map with --into and the run's record folder with --from." })
  const read = <A>(decode: (text: string) => Option.Option<A>, file: string) =>
    Effect.map(Effect.option(fs.readFileString(file)), text => Option.flatMap(text, decode))
  const mapDeps = path.join(into.value, 'dependencies.json')
  const [left, right] = [yield* read(decodeRecord, mapDeps), yield* read(decodeRecord, path.join(from.value, 'dependencies.json'))]
  // No map, or no run record: nothing to fold, and never a map built from one partial run.
  if (Option.isNone(left) || Option.isNone(right)) return yield* Console.log('merge-record: nothing to fold (no map or no run record)')
  const newer = args.includes('--newer')
  const merged = mergeRecord({ into: left.value, from: right.value, newer })
  if (Array.isReadonlyArrayNonEmpty(merged.taken)) yield* fs.writeFileString(mapDeps, JSON.stringify(merged.record))
  const mapResults = path.join(into.value, 'results.json')
  const [was, ran] = [yield* read(decodeResults, mapResults), yield* read(decodeResults, path.join(from.value, 'results.json'))]
  if (Option.isSome(was) && Option.isSome(ran)) {
    const held = newer ? Option.some(holdDurations({ fresh: was.value, old: ran.value })) : Option.none()
    const base = Option.match(held, { onNone: () => was.value, onSome: ({ results }) => results })
    if (Option.isSome(held) || Array.isReadonlyArrayNonEmpty(merged.taken))
      yield* fs.writeFileString(mapResults, JSON.stringify(mergeResults({ into: base, from: ran.value, only: newer ? merged.taken : undefined })))
    if (Option.isSome(held)) yield* Console.log(held.value.line)
  }
  yield* Console.log(
    `merge-record: ${String(merged.taken.length)} unit file row(s) the map lacked${Array.isReadonlyArrayNonEmpty(merged.taken) ? `: ${merged.taken.slice(0, 5).join(', ')}` : ''}`,
  )
})

if (import.meta.main)
  NodeRuntime.runMain(
    program.pipe(
      Effect.catchTag('UsageError', error => Effect.andThen(Console.error(`${error.message}\n${error.hint}`), Effect.fail(error))),
      Effect.provide(NodeServices.layer),
    ),
  )
