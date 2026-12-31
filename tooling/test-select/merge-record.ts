import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Clock, Console, Effect, FileSystem, Option, Path, Record, Runtime, Schema, Stdio } from 'effect'
import { Results } from './results.ts'
import { MergeReads } from './merge-reads.ts'

/**
 * `node tooling/test-select/merge-record.ts --into <map dir> --from <record dir> [--unite]`: fold the rows a run of some
 * files recorded into the lander's map, so a test file the map does not know stops running on every gate (owner,
 * 2026-12-13: the map from Dec 8 left 201 unit files unrecorded, and each ran on every landing).
 *
 * No run holds every file any more (owner, 2026-12-24), so the map grows from the runs there are: a landing gate and
 * main-check's run of the files gates left out. With `--unite` a row both know keeps the modules and the reads of both
 * when the run's is the later one: a file is then selected for what it needed on main and for what it needs now, and a
 * run of a line that is refused only adds reasons to run it. The map's `sha` stays the commit of its oldest rows, which
 * is what its readers ask of it (`base-reds.ts`, the selection). `folded` holds the time of the last fold.
 *
 * What a file read goes with its row (`reads.json`): the selector runs a file on every gate while only its modules are
 * known. A known row without its reads takes them from the run too. `--reads <folder>` names the traces a run left per
 * file; without it they are in `--from`'s `reads.json`. Durations (`results.json`) are taken for new files only.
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

/**
 * `into` with every file row of `from` it lacks, the modules re-interned into `into`'s list; the files taken, sorted.
 * With `unite`, a row both have keeps the modules of both when `from`'s is the later one: a run knows an import the map
 * does not, and a run that failed while loading knows fewer.
 */
export const mergeRecord = (input: { readonly into: DependencyRecord; readonly from: DependencyRecord; readonly unite?: boolean | undefined }) => {
  const taken: Array<string> = []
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
      const loaded = row.deps.flatMap(at => Option.toArray(Option.fromUndefinedOr(source.modules[at])).map(intern))
      const deps = [...new Set([...(known?.deps ?? []), ...loaded])]
      files[file] = row.at === undefined ? { deps } : { at: row.at, deps }
      taken.push(`${name}:${file}`)
    }
    return { ...project, modules, files }
  })
  return { record: { ...input.into, projects }, taken: taken.sort() }
}

/** `into` with the durations of the files it lacks from `from`. */
export const mergeResults = (input: { readonly into: Results; readonly from: Results }): Results => ({
  ...input.into,
  projects: Record.map(input.into.projects, (project, name) => ({ files: { ...input.from.projects[name]?.files, ...project.files } })),
})

export const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(DependencyRecord))
const decodeResults = Schema.decodeUnknownOption(Schema.fromJsonString(Results))

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
}

const usage = 'node tooling/test-select/merge-record.ts --into <map dir> --from <record dir> [--reads <trace folder>] [--unite]'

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
  const unite = args.includes('--unite')
  const merged = mergeRecord({ into: left.value, from: right.value, unite })
  // A gate may read the map while main-check folds into it: whole or not at all.
  const replace = (file: string, text: string) =>
    Effect.andThen(fs.writeFileString(`${file}.${String(process.pid)}`, text), fs.rename(`${file}.${String(process.pid)}`, file))
  if (Array.isReadonlyArrayNonEmpty(merged.taken)) yield* replace(mapDeps, JSON.stringify(merged.record))
  const mapResults = path.join(into.value, 'results.json')
  const [was, ran] = [yield* read(decodeResults, mapResults), yield* read(decodeResults, path.join(from.value, 'results.json'))]
  if (Option.isSome(was) && Option.isSome(ran) && Array.isReadonlyArrayNonEmpty(merged.taken))
    yield* replace(mapResults, JSON.stringify(mergeResults({ into: was.value, from: ran.value })))
  const mapReads = path.join(into.value, 'reads.json')
  const traced = yield* read(MergeReads.decode, mapReads)
  const wanted = Option.match(traced, {
    onNone: () => [],
    onSome: into =>
      MergeReads.wanted({
        into,
        ran: Object.keys(right.value.projects['unit']?.files ?? {}),
        rows: new Set(Object.keys(merged.record.projects['unit']?.files ?? {})),
        taken: merged.taken,
      }),
  })
  if (Option.isSome(traced) && Array.isReadonlyArrayNonEmpty(wanted)) {
    const folder = value('--reads')
    const failed = new Set(
      Option.match(ran, {
        onNone: () => [],
        onSome: ({ projects }) => Object.entries(projects['unit']?.files ?? {}).flatMap(([file, row]) => (row.failed === true ? [file] : [])),
      }),
    )
    const traces = Option.isNone(folder)
      ? Option.match(yield* read(MergeReads.decode, path.join(from.value, 'reads.json')), { onNone: () => ({}), onSome: ({ files }) => files })
      : MergeReads.own({
          traces: (yield* Effect.forEach(
            yield* fs.readDirectory(folder.value).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
            name => read(MergeReads.decodeOwn, path.join(folder.value, name)),
            { concurrency: 32 },
          )).flatMap(Option.toArray),
          failed,
        })
    yield* replace(mapReads, JSON.stringify(MergeReads.merge({ into: traced.value, from: traces, taken: wanted })))
  }
  if (merged.taken.length + wanted.length > 0) yield* replace(path.join(into.value, 'folded'), `${String(yield* Clock.currentTimeMillis)}\n`)
  const known = (id: string) => {
    const [project = '', ...file] = id.split(':')
    return left.value.projects[project]?.files[file.join(':')] !== undefined
  }
  const added = merged.taken.filter(id => !known(id))
  const later = merged.taken.length - added.length
  yield* Console.log(
    `merge-record: ${String(added.length)} test file row(s) the map lacked${added.length === 0 ? '' : `: ${added.slice(0, 5).join(', ')}`}${unite ? `; ${String(later)} known row(s) united with this run's` : ''}`,
  )
})

if (import.meta.main)
  NodeRuntime.runMain(
    program.pipe(
      Effect.catchTag('UsageError', error => Effect.andThen(Console.error(`${error.message}\n${error.hint}`), Effect.fail(error))),
      Effect.provide(NodeServices.layer),
    ),
  )
