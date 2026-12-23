import { Effect, FileSystem, Option, Path, Record, Schema } from 'effect'
import { holdDurations, Results } from '../test-select/hold-durations.ts'

/**
 * `--record`'s merge of every shard's Vitest `dependencies.json`, `results.json`, read traces and coverage into the
 * files beside the merged answer: module lists re-interned, durations scaled by each host's speed so the plan keeps one
 * reference unit, traces keyed by test file and sorted, and each test file's coverage (tooling/vitest/trace-coverage.ts)
 * with every module record it shares with other files stored once (`coverage.json`, read by the selector's
 * `coverageOf`).
 *
 * `host-durations.json` keeps each host's own unscaled durations, for the split of the next run (`ShardPlan.planStatic`):
 * a file moves between hosts from run to run, so the earlier times (`previous`) stay for every file that still runs, and
 * a fresh one is held like the test map's (`holdDurations`).
 */

type FileResult = Results['projects'][string]['files'][string]

const ModuleRef = Schema.Struct({ at: Schema.optionalKey(Schema.Number), deps: Schema.Array(Schema.Number) })
type ModuleRef = typeof ModuleRef.Type

const DependencyProject = Schema.Struct({
  modules: Schema.Array(Schema.String),
  config: Schema.optionalKey(ModuleRef),
  globalSetup: Schema.optionalKey(ModuleRef),
  files: Schema.Record(Schema.String, ModuleRef),
})

const DependencyRecord = Schema.Struct({
  version: Schema.optionalKey(Schema.Number),
  projects: Schema.Record(Schema.String, DependencyProject),
})

const Trace = Schema.Struct({
  file: Schema.optionalKey(Schema.String),
  read: Schema.optionalKey(Schema.Array(Schema.String)),
  listed: Schema.optionalKey(Schema.Array(Schema.String)),
  probed: Schema.optionalKey(Schema.Array(Schema.String)),
})

const decodeDependencies = Schema.decodeUnknownOption(Schema.fromJsonString(DependencyRecord))
const decodeResults = Schema.decodeUnknownOption(Schema.fromJsonString(Results))
const decodeTrace = Schema.decodeUnknownOption(Schema.fromJsonString(Trace))

/** One test file's coverage as the recorder writes it; the module records pass through as they are. */
const Covered = Schema.Struct({ file: Schema.String, passed: Schema.Boolean, modules: Schema.Record(Schema.String, Schema.Unknown) })
const decodeCovered = Schema.decodeUnknownOption(Schema.fromJsonString(Covered))

interface DependencyProjectOut {
  readonly modules: ReadonlyArray<string>
  readonly files: globalThis.Record<string, ModuleRef>
  readonly config?: ModuleRef | undefined
  readonly globalSetup?: ModuleRef | undefined
}

interface ProjectBuilder {
  readonly modules: Array<string>
  readonly index: Map<string, number>
  readonly files: globalThis.Record<string, ModuleRef>
  config?: ModuleRef | undefined
  globalSetup?: ModuleRef | undefined
}

const remap = (input: { readonly project: typeof DependencyProject.Type; readonly into: ProjectBuilder; readonly row: ModuleRef }): ModuleRef => {
  const intern = (at: number) => {
    const module = input.project.modules[at] ?? ''
    const known = input.into.index.get(module)
    if (known !== undefined) return known
    input.into.index.set(module, input.into.modules.length)
    input.into.modules.push(module)

    return input.into.modules.length - 1
  }

  const deps = input.row.deps.map(intern)
  return input.row.at === undefined ? { deps } : { at: input.row.at, deps }
}

export const mergeRecordCaches = Effect.fn('shard record merge')(function* (input: {
  readonly out: string
  readonly directories: ReadonlyArray<string>
  /** The `host-durations.json` of the runs before; a missing file is a first run. */
  readonly previous: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const read = (file: string) => fs.readFileString(file).pipe(Effect.option)
  const decode = <A>(decoder: (text: string) => Option.Option<A>, file: string) => Effect.map(read(file), text => Option.flatMap(text, decoder))

  const projects: globalThis.Record<string, ProjectBuilder> = {}
  const results: globalThis.Record<string, { readonly files: globalThis.Record<string, FileResult> }> = {}
  const ranNow = new Set<string>()
  const byHost: globalThis.Record<string, { readonly files: globalThis.Record<string, FileResult> }> = {}
  const traced: globalThis.Record<
    string,
    { readonly read: ReadonlyArray<string>; readonly listed: ReadonlyArray<string>; readonly probed: ReadonlyArray<string> }
  > = {}
  // Most files load the same modules unchanged and observe them alike: each distinct (path, record) is kept once.
  const records: Array<readonly [string, unknown]> = []
  const recordIndex = new Map<string, number>()
  const covered: globalThis.Record<string, { readonly passed: boolean; readonly modules: ReadonlyArray<number> }> = {}

  for (const directory of input.directories) {
    const dependencies = yield* decode(decodeDependencies, path.join(directory, 'dependencies.json'))
    if (Option.isSome(dependencies)) {
      for (const [name, project] of Object.entries(dependencies.value.projects)) {
        const into: ProjectBuilder =
          projects[name] ??
          (projects[name] = {
            modules: [],
            index: new Map(),
            files: {},
          })
        if (project.config !== undefined) {
          const config = remap({ project, into, row: project.config })
          into.config ??= config
        }
        if (project.globalSetup !== undefined) {
          const globalSetup = remap({ project, into, row: project.globalSetup })
          into.globalSetup ??= globalSetup
        }
        for (const [file, row] of Object.entries(project.files)) into.files[file] = remap({ project, into, row })
      }
    }
    const speedText = Option.getOrElse(yield* read(path.join(directory, 'speed')), () => '1')
    const speed = Number(speedText) || 1
    const ran = yield* decode(decodeResults, path.join(directory, 'results.json'))
    // Vitest keeps a file's last time on a host long after another host took the file over: only this run's share counts,
    // or a host's old time replaces the fresh one another host just measured.
    const share = Option.map(yield* read(path.join(directory, 'files')), text => new Set(text.split(/\s+/u).filter(Boolean)))
    const inShare = (file: string) => Option.isNone(share) || share.value.has(file)
    if (Option.isSome(ran)) {
      for (const [name, project] of Object.entries(ran.value.projects)) {
        const into: { readonly files: globalThis.Record<string, FileResult> } = results[name] ?? (results[name] = { files: {} })
        for (const [file, row] of Object.entries(project.files)) {
          if (!inShare(file)) continue
          into.files[file] = { ...row, duration: row.duration * speed }
          ranNow.add(file)
        }
      }
      const host = Option.getOrElse(yield* read(path.join(directory, 'host')), () => '').trim()
      const unit = ran.value.projects['unit']
      if (host !== '' && unit !== undefined) byHost[host] = { files: { ...byHost[host]?.files, ...unit.files } }
    }
    const reads = yield* fs.readDirectory(path.join(directory, 'reads')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    for (const entry of reads) {
      const trace = yield* decode(decodeTrace, path.join(directory, 'reads', entry))
      if (Option.isNone(trace) || trace.value.file === undefined) continue
      traced[trace.value.file] = {
        read: trace.value.read ?? [],
        listed: trace.value.listed ?? [],
        probed: trace.value.probed ?? [],
      }
    }
    const coverage = yield* fs.readDirectory(path.join(directory, 'coverage')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    for (const entry of coverage) {
      const file = yield* decode(decodeCovered, path.join(directory, 'coverage', entry))
      if (Option.isNone(file)) continue
      const modules = Object.entries(file.value.modules).map(([module, record]) => {
        const key = JSON.stringify([module, record])
        const known = recordIndex.get(key)
        if (known !== undefined) return known
        recordIndex.set(key, records.length)
        records.push([module, record])
        return records.length - 1
      })
      covered[file.value.file] = { passed: file.value.passed, modules }
    }
  }

  const dependencyProjects: globalThis.Record<string, DependencyProjectOut> = {}
  for (const [name, project] of Object.entries(projects)) {
    dependencyProjects[name] = {
      modules: project.modules,
      files: project.files,
      ...(project.config === undefined ? {} : { config: project.config }),
      ...(project.globalSetup === undefined ? {} : { globalSetup: project.globalSetup }),
    }
  }
  yield* fs
    .writeFileString(path.join(input.out, 'dependencies.json'), JSON.stringify({ version: 2, projects: dependencyProjects }))
    .pipe(Effect.catchTag('PlatformError', () => Effect.void))
  yield* fs
    .writeFileString(path.join(input.out, 'results.json'), JSON.stringify({ version: 1, projects: results }))
    .pipe(Effect.catchTag('PlatformError', () => Effect.void))
  const old = Option.getOrElse(yield* decode(decodeResults, input.previous), (): Results => ({ projects: {} }))
  const held = holdDurations({ fresh: { projects: byHost }, old }).results.projects
  const names = [...new Set([...Object.keys(old.projects), ...Object.keys(held)])]
  const hosts = Object.fromEntries(
    names.map(name => [name, { files: Record.filter({ ...old.projects[name]?.files, ...held[name]?.files }, (_, file) => ranNow.has(file)) }]),
  )
  yield* fs
    .writeFileString(path.join(input.out, 'host-durations.json'), JSON.stringify({ version: 1, projects: hosts }))
    .pipe(Effect.catchTag('PlatformError', () => Effect.void))
  const keys = Object.keys(traced).sort()
  if (keys.length > 0) {
    const files: globalThis.Record<string, (typeof traced)[string]> = {}
    for (const key of keys) {
      const trace = traced[key]
      if (trace !== undefined) files[key] = trace
    }
    yield* fs
      .writeFileString(path.join(input.out, 'reads.json'), JSON.stringify({ version: 1, files }))
      .pipe(Effect.catchTag('PlatformError', () => Effect.void))
  }
  const coveredKeys = Object.keys(covered).sort()
  if (coveredKeys.length > 0) {
    const files: globalThis.Record<string, (typeof covered)[string]> = {}
    for (const key of coveredKeys) {
      const file = covered[key]
      if (file !== undefined) files[key] = file
    }
    yield* fs
      .writeFileString(path.join(input.out, 'coverage.json'), JSON.stringify({ version: 1, modules: records, files }))
      .pipe(Effect.catchTag('PlatformError', () => Effect.void))
  }
})
