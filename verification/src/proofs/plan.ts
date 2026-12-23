import { Option, Schema } from 'effect'
import type { Feature, GeneratedIndex, GeneratedSurface, UiTarget } from '../features/schema.ts'

/**
 * What `proofs:generate` derives, as pure data: from the feature catalogs, the exposed-operation table, the UI the
 * plugins contribute and the TUI snapshots the tests keep, which recordings and captures to make and which files each
 * feature's surfaces then point at. The runner (`main.ts`) performs it; nothing here reads a disk or starts a process.
 */

/** What the generator may run beyond its default, declared as data (`inputs.json`). */
export const ProofInputs = Schema.Struct({
  /** Safe argv (after `notre <path>`) for an operation whose input is required, or for a mutation that is safe to run. */
  invoke: Schema.Record(Schema.String, Schema.Struct({ args: Schema.Array(Schema.String), why: Schema.String })),
  /** Operations whose invocation is never recorded (their help still is), with the reason. */
  skip: Schema.Record(Schema.String, Schema.String),
  /** Panel kinds or Settings sections never captured, with the reason. */
  captureSkip: Schema.Record(Schema.String, Schema.String),
  /** A plugin whose TUI snapshots carry another name than its id (`reviews` → `flow-review-…`). */
  snapshotPrefix: Schema.Record(Schema.String, Schema.String),
})
export type ProofInputs = typeof ProofInputs.Type

/** The part of an exposed operation the plan reads (`apps/cli/src/exposed/manifest.ts`). */
interface ExposedRow {
  readonly operation: string
  readonly kind: 'query' | 'mutation'
  readonly readOnly: boolean
  readonly inputSchema: Schema.Json
}

/** One catalog, decoded. */
export interface Catalog {
  readonly plugin: string
  readonly features: ReadonlyArray<Feature>
}

/** One recording: the operation, the words that run it, and the argv of its invocation when one is safe. */
export interface RecordingPlan {
  readonly operation: string
  readonly path: ReadonlyArray<string>
  readonly invoke: ReadonlyArray<string> | undefined
  readonly file: string
}

interface CapturePlan {
  readonly target: UiTarget
  readonly desktop: string
  readonly phone: string
}

export interface Plan {
  readonly recordings: ReadonlyArray<RecordingPlan>
  readonly captures: ReadonlyArray<CapturePlan>
  /** Per `<plugin>/<feature>`, the TUI snapshot pair derived from the files the tests keep. */
  readonly tui: Readonly<Record<string, GeneratedSurface>>
}

const RequiredFields = Schema.Struct({ required: Schema.optionalKey(Schema.Array(Schema.String)) })

/** Whether an operation's input names a required field: such an operation runs only with declared argv. */
const requiresInput = (schema: Schema.Json) =>
  Option.match(Schema.decodeUnknownOption(RequiredFields)(schema), { onNone: () => false, onSome: decoded => (decoded.required ?? []).length > 0 })

/** A recording lives with the first plugin whose owed feature names its operation. */
const recordingFile = (options: { readonly plugin: string; readonly operation: string }) =>
  `plugins/${options.plugin}/artifacts/generated/${options.operation}.txt`

const captureName = (target: UiTarget) => `${target.kind}-${target.id.replaceAll(/[^a-z0-9-]+/giu, '-').toLowerCase()}`

const captureFiles = (target: UiTarget) => ({
  desktop: `apps/web/artifacts/generated/${captureName(target)}-desktop.webp`,
  phone: `apps/web/artifacts/generated/${captureName(target)}-phone.webp`,
})

/** The surfaces of a feature that owe evidence and have no evidence block of their own: what the generator fills. */
const owed = (feature: Feature, surface: 'web' | 'cli' | 'tui') =>
  feature.surfaces.includes(surface) && feature.evidenceVersion !== 1 && feature.evidence?.[surface] === undefined

const sorted = <A>(items: ReadonlyArray<A>, key: (item: A) => string) =>
  [...items].sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0))

/** The sizes a TUI snapshot file name carries (`flow-backlog-board-120x40.txt` → `120x40`). */
const snapshotSize = (name: string) => /-(\d+x\d+)\.txt$/u.exec(name)?.[1]

/**
 * A plugin's TUI pair: the first snapshot of each of two sizes among the files named after it (`flow-<plugin>-…`),
 * 80×24 and 120×40 first. Two files of one size are not a pair.
 */
const tuiPair = (options: { readonly prefix: string; readonly snapshots: ReadonlyArray<string>; readonly directory: string }) => {
  const own = sorted(
    options.snapshots.filter(name => name.startsWith(`flow-${options.prefix}-`) && snapshotSize(name) !== undefined),
    name => name,
  )
  const bySize = new Map<string, string>()
  for (const name of own) if (!bySize.has(snapshotSize(name) ?? '')) bySize.set(snapshotSize(name) ?? '', name)
  const preferred = ['80x24', '120x40'].flatMap(size => (bySize.has(size) ? [bySize.get(size) ?? ''] : []))
  const rest = [...bySize.values()].filter(name => !preferred.includes(name))
  const pair = [...preferred, ...rest].slice(0, 2)
  if (pair.length < 2) return undefined
  return {
    files: pair.map(name => `${options.directory}/${name}`),
    from: pair.map(name => `snapshot:${name.replace(/\.txt$/u, '')}`),
  } satisfies GeneratedSurface
}

/** One feature's index entry while it is filled, surface by surface. */
interface FeatureEntry {
  cli?: GeneratedSurface
  web?: GeneratedSurface
  tui?: GeneratedSurface
}

/** The recordings, captures and TUI pairs the uncovered surfaces call for, deterministic in its inputs. */
const plan = (options: {
  readonly catalogs: ReadonlyArray<Catalog>
  readonly operations: ReadonlyArray<ExposedRow>
  /** Operation id → the words of its command: a generated path, or the hand-written command that stands in for it. */
  readonly paths: ReadonlyMap<string, { readonly path: ReadonlyArray<string>; readonly generated: boolean }>
  readonly targets: ReadonlyArray<UiTarget>
  readonly snapshots: ReadonlyArray<string>
  readonly snapshotDirectory: string
  /** A plugin's own snapshots directory, when its TUI tests keep them inside the plugin instead of the app. */
  readonly snapshotDirectories?: Readonly<Record<string, string>> | undefined
  /** Each snapshots directory's file names, keyed by directory (`snapshotDirectory` included). */
  readonly snapshotsIn?: ReadonlyMap<string, ReadonlyArray<string>> | undefined
  readonly inputs: ProofInputs
}): Plan => {
  const rows = new Map(options.operations.map(row => [row.operation, row]))
  const recordings = new Map<string, RecordingPlan>()
  const webPlugins = new Set<string>()
  const tui: Record<string, GeneratedSurface> = {}
  for (const catalog of options.catalogs)
    for (const feature of catalog.features) {
      if (owed(feature, 'cli'))
        for (const operation of feature.operations) {
          const placed = options.paths.get(operation)
          const row = rows.get(operation)
          if (placed === undefined || row === undefined || recordings.has(operation)) continue
          const declared = options.inputs.invoke[operation]?.args
          const safe =
            placed.generated && row.kind === 'query' && row.readOnly && !requiresInput(row.inputSchema) && options.inputs.skip[operation] === undefined
          recordings.set(operation, {
            operation,
            path: placed.path,
            invoke: declared ?? (safe ? [] : undefined),
            file: recordingFile({ plugin: catalog.plugin, operation }),
          })
        }
      if (owed(feature, 'web')) webPlugins.add(catalog.plugin)
      if (owed(feature, 'tui')) {
        const prefix = options.inputs.snapshotPrefix[catalog.plugin] ?? catalog.plugin
        const own = options.snapshotDirectories?.[catalog.plugin]
        const pair =
          (own === undefined ? undefined : tuiPair({ prefix, snapshots: options.snapshotsIn?.get(own) ?? [], directory: own })) ??
          tuiPair({ prefix, snapshots: options.snapshots, directory: options.snapshotDirectory })
        if (pair !== undefined) tui[`${catalog.plugin}/${feature.id}`] = pair
      }
    }
  const captures = sorted(
    options.targets.filter(target => webPlugins.has(target.plugin) && options.inputs.captureSkip[`${target.kind}:${target.id}`] === undefined),
    target => `${target.kind}:${target.id}`,
  ).map(target => ({ target, ...captureFiles(target) }))
  return { recordings: sorted([...recordings.values()], each => each.operation), captures, tui }
}

/**
 * The index the check reads: for every owed surface, the files this run produced (or the earlier run left) that exist.
 * A feature's web evidence is its plugin's captures, its cli evidence the recordings of its own operations.
 */
const index = (options: {
  readonly catalogs: ReadonlyArray<Catalog>
  readonly plan: Plan
  readonly targets: ReadonlyArray<UiTarget>
  readonly exists: (file: string) => boolean
}): GeneratedIndex => {
  const recordings = new Map(options.plan.recordings.filter(each => options.exists(each.file)).map(each => [each.operation, each]))
  const available = (file: string) => (options.exists(file) ? file : file.replace(/\.webp$/u, '.png'))
  const captures = options.plan.captures
    .map(each => ({ target: each.target, desktop: available(each.desktop), phone: available(each.phone) }))
    .filter(each => options.exists(each.desktop) && options.exists(each.phone))
  const features: Record<string, FeatureEntry> = {}
  for (const catalog of sorted(options.catalogs, each => each.plugin))
    for (const feature of sorted(catalog.features, each => each.id)) {
      const key = `${catalog.plugin}/${feature.id}`
      const cli = owed(feature, 'cli') ? feature.operations.flatMap(operation => recordings.get(operation) ?? []) : []
      const web = owed(feature, 'web') ? captures.filter(each => each.target.plugin === catalog.plugin) : []
      const tui = owed(feature, 'tui') ? options.plan.tui[key] : undefined
      const entry: FeatureEntry = {}
      if (cli.length > 0) entry.cli = { files: cli.map(each => each.file), from: cli.map(each => `op:${each.operation}`) }
      if (web.length > 0) entry.web = { files: web.flatMap(each => [each.desktop, each.phone]), from: web.map(each => `${each.target.kind}:${each.target.id}`) }
      if (tui !== undefined) entry.tui = tui
      if (Object.keys(entry).length > 0) features[key] = entry
    }
  return { targets: sorted(options.targets, target => `${target.kind}:${target.id}`), features }
}

/** A target's capture group as `captures:check` names it (`tooling/capture-freshness`): its plugin's panel captures. */
const groupOf = (target: UiTarget) => `panel:${target.plugin}`

/**
 * The captures of the named groups only (`--group panel:<plugin>`): a filtered run retakes and stamps nothing else, and
 * records no CLI output and derives no TUI pair (the index over the full plan keeps theirs).
 */
const only = (options: { readonly plan: Plan; readonly groups: ReadonlySet<string> }): Plan => ({
  recordings: [],
  captures: options.plan.captures.filter(capture => options.groups.has(groupOf(capture.target))),
  tui: {},
})

/**
 * The targets a filtered run indexes: the named groups as this run discovered them, every other target as the index on
 * disk already holds it, so the rest of the index stays as the last full run left it.
 */
const targetsWith = (options: {
  readonly existing: ReadonlyArray<UiTarget>
  readonly discovered: ReadonlyArray<UiTarget>
  readonly groups: ReadonlySet<string>
}) =>
  sorted(
    [...options.existing.filter(target => !options.groups.has(groupOf(target))), ...options.discovered.filter(target => options.groups.has(groupOf(target)))],
    target => `${target.kind}:${target.id}`,
  )

/**
 * The groups a filtered run names that this instance draws nothing for: `retired` when the index still holds targets
 * for them (a panel removed, renamed or given a param the generator cannot fill), so the run drops them instead of
 * leaving `captures:check` naming a group nothing can retake; `unknown` when neither knows the group, which is refused.
 */
const undrawnGroups = (options: {
  readonly existing: ReadonlyArray<UiTarget>
  readonly discovered: ReadonlyArray<UiTarget>
  readonly groups: ReadonlySet<string>
}) => {
  const holds = (targets: ReadonlyArray<UiTarget>, group: string) => targets.some(target => groupOf(target) === group)
  const undrawn = [...options.groups].filter(group => !holds(options.discovered, group))
  return {
    retired: undrawn.filter(group => holds(options.existing, group)),
    unknown: undrawn.filter(group => !holds(options.existing, group)),
  }
}

/** The pictures of retired groups' targets that no drawn target also names: what a run that retires them deletes. */
const retiredCaptures = (options: {
  readonly existing: ReadonlyArray<UiTarget>
  readonly discovered: ReadonlyArray<UiTarget>
  readonly retired: ReadonlyArray<string>
}) => {
  const picturesOf = (target: UiTarget) => {
    const files = captureFiles(target)
    return [files.desktop, files.phone].flatMap(file => [file, file.replace(/\.webp$/u, '.png')])
  }
  const drawn = new Set(options.discovered.flatMap(picturesOf))
  return [...new Set(options.existing.filter(target => options.retired.includes(groupOf(target))).flatMap(picturesOf))].filter(file => !drawn.has(file))
}

/** The generator's plan and the index over it: pure, so a test proves every choice the runner then performs. */
export class ProofPlans {
  static readonly plan = plan
  static readonly index = index
  static readonly groupOf = groupOf
  static readonly only = only
  static readonly targetsWith = targetsWith
  static readonly undrawnGroups = undrawnGroups
  static readonly retiredCaptures = retiredCaptures
}
