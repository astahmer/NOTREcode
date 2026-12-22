import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { GateCache } from '../gate-cache/cache.ts'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'

/**
 * Whether the committed captures still show the code (r34: "screenshots must refresh when a view's code changes"). A
 * capture group is one plugin's scene captures (`scene:<plugin>`, `apps/web/artifacts/scene-*.webp`) or its proofs:generate
 * panel and Settings captures (`panel:<plugin>`, `apps/web/artifacts/generated/*.webp`). Its stamp is the content hash of
 * the plugin's UI files (`GateCache.fingerprint`), written by the runner that took the pictures into its own file
 * (`apps/web/artifacts/capture-stamps/<kind>.<plugin>.txt`, so two lines that retake different groups never touch the
 * same file); a group whose hash moved since is stale, and names the command that retakes it.
 *
 * Content, never mtimes: a checkout, a rebase or a copy to a test host rewrites every mtime, and a picture must not look
 * fresh or stale because of one. Shared kit or token changes are deliberately not inputs: they would mark every picture
 * stale at once, and the scene matrix proves those.
 */

type Kind = 'scene' | 'panel'

interface CaptureGroup {
  readonly key: string
  readonly kind: Kind
  readonly plugin: string
  readonly captures: ReadonlyArray<string>
}

interface StaleGroup extends CaptureGroup {
  /** The command that retakes the group's pictures and writes its stamp. */
  readonly refresh: string
}

const stampsDir = 'apps/web/artifacts/capture-stamps'
const stampFileOf = (key: string) => `${key.replace(':', '.')}.txt`
const keyOfStampFile = (file: string) => file.replace(/\.txt$/u, '').replace('.', ':')
const GeneratedTargets = Schema.Struct({
  targets: Schema.Array(Schema.Struct({ kind: Schema.Literals(['panel', 'settings']), plugin: Schema.String, id: Schema.String })),
})

/** The command that retakes one group: a panel group alone, so a stale plugin never costs every other picture. */
const refreshOf = (group: CaptureGroup) =>
  group.kind === 'scene'
    ? 'NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/web/test/scene-captures.system.test.ts'
    : `NOTRECODE_SCREENSHOTS=1 node --run proofs:generate -- --group ${group.key}`

/** The UI a plugin draws: its island modules, its scene declarations and fixtures, and its UI declarations. */
const sourcesOf = (plugin: string) => [`plugins/${plugin}/src/ui/**`, `plugins/${plugin}/ui/**`, `plugins/${plugin}/src/ui-metadata.ts`]

/** proofs:generate's capture name for a target (`verification/src/proofs/plan.ts`). */
const generatedName = (target: { readonly kind: string; readonly id: string }) => `${target.kind}-${target.id.replaceAll(/[^a-z0-9-]+/giu, '-').toLowerCase()}`

const existing = Effect.fn('capture freshness existing')(function* (root: string, files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return yield* Effect.filter(
    files.flatMap(file => [file, file.replace(/\.webp$/u, '.png')]),
    file => fs.exists(path.join(root, file)).pipe(Effect.orElseSucceed(() => false)),
  )
})

const sceneGroups = Effect.fn('capture freshness scenes')(function* (root: string) {
  const index = yield* SceneIndex.discover(root)
  return yield* Effect.forEach(index, entry =>
    Effect.map(
      existing(
        root,
        entry.scenes.scenes.map(scene => `apps/web/artifacts/scene-${scene.id}-${scene.viewport === 'phone' ? 390 : 1280}-dark.webp`),
      ),
      (captures): CaptureGroup => ({ key: `scene:${entry.scenes.plugin}`, kind: 'scene', plugin: entry.scenes.plugin, captures }),
    ),
  )
})

const panelGroups = Effect.fn('capture freshness panels')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(root, 'verification/features/generated.json')).pipe(Effect.option)
  const decoded = Option.flatMap(text, Schema.decodeUnknownOption(Schema.fromJsonString(GeneratedTargets)))
  const targets = Option.isSome(decoded) ? decoded.value.targets : []
  const plugins = [...new Set(targets.map(target => target.plugin))].sort()
  return yield* Effect.forEach(plugins, plugin =>
    Effect.map(
      existing(
        root,
        targets
          .filter(target => target.plugin === plugin)
          .flatMap(target => ['desktop', 'phone'].map(viewport => `apps/web/artifacts/generated/${generatedName(target)}-${viewport}.webp`)),
      ),
      (captures): CaptureGroup => ({ key: `panel:${plugin}`, kind: 'panel', plugin, captures }),
    ),
  )
})

/** Every group with at least one committed picture and a UI source to hash. */
const groups = Effect.fn('capture freshness groups')(function* (root: string) {
  const all = [...(yield* sceneGroups(root)), ...(yield* panelGroups(root))].filter(group => group.captures.length > 0)
  return yield* Effect.forEach(all, group =>
    Effect.map(GateCache.fingerprint({ root, globs: sourcesOf(group.plugin) }), fingerprint => ({ group, fingerprint })),
  ).pipe(Effect.map(rows => rows.filter(row => row.fingerprint.files > 0)))
})

const readStamps = Effect.fn('capture freshness read stamps')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = path.join(root, stampsDir)
  const files = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const entries = yield* Effect.forEach(
    files.filter(file => file.endsWith('.txt')),
    file => Effect.map(fs.readFileString(path.join(dir, file)).pipe(Effect.orElseSucceed(() => '')), text => [keyOfStampFile(file), text.trim()] as const),
  )

  return Object.fromEntries(entries)
})

/** The groups whose UI source moved since their pictures were taken, sorted by key. */
const stale = Effect.fn('capture freshness stale')(function* (root: string) {
  const stamps = yield* readStamps(root)
  const rows = yield* groups(root)

  return rows
    .filter(row => stamps[row.group.key] !== row.fingerprint.key)
    .map((row): StaleGroup => ({ ...row.group, refresh: refreshOf(row.group) }))
    .toSorted((left, right) => left.key.localeCompare(right.key))
})

/**
 * Records that one kind of captures was just retaken from the UI on disk: called by the runner that wrote them (the scene
 * capture suite, proofs:generate), never by hand, with the plugins whose pictures it retook. The runner names them,
 * because proofs:generate writes the index that lists a new target only after its pictures: groups read from that index
 * left every first-time plugin unstamped.
 */
const stamp = Effect.fn('capture freshness stamp')(function* (options: {
  readonly root: string
  readonly kind: Kind
  readonly plugins: ReadonlyArray<string>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = path.join(options.root, stampsDir)
  yield* fs.makeDirectory(dir, { recursive: true })
  for (const plugin of new Set(options.plugins)) {
    const fingerprint = yield* GateCache.fingerprint({ root: options.root, globs: sourcesOf(plugin) })
    if (fingerprint.files > 0) yield* fs.writeFileString(path.join(dir, stampFileOf(`${options.kind}:${plugin}`)), `${fingerprint.key}\n`)
  }
})

/** Removes the stamps of groups whose pictures were deleted, so `captures:check` stops naming them. */
const forget = Effect.fn('capture freshness forget')(function* (options: {
  readonly root: string
  readonly kind: Kind
  readonly plugins: ReadonlyArray<string>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (const plugin of new Set(options.plugins)) yield* fs.remove(path.join(options.root, stampsDir, stampFileOf(`${options.kind}:${plugin}`)), { force: true })
})

export class CaptureFreshness {
  static readonly stampsDir = stampsDir
  static readonly stale = stale
  static readonly stamp = stamp
  static readonly forget = forget
}
