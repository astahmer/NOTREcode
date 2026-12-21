import { Effect, FileSystem, Path, Schema } from 'effect'
import { type PluginScenes, SceneDeclarationError } from './contracts.ts'

/**
 * Discovery ([plans/sandbox.md] §4.4): every in-repo `plugins/<id>/ui/scenes.ts`, found and decoded without loading a
 * plugin's UI or running installed code. A declaration holds data only — no `Html`, no DOM — so the feature check, the
 * capture runner and the `.effect` suite read one sorted index.
 */

const declarationFile = /^plugins\/([a-z][a-z\d]*(?:-[a-z\d]+)*)\/ui\/scenes\.ts$/u

/** A declaration whose module could not be imported or decoded: reported with its file, never silently skipped. */
export class SceneIndexError extends Schema.TaggedError<SceneIndexError>()('SceneIndexError', {
  file: Schema.String,
  reason: Schema.String,
  hint: Schema.String,
}) {
  override get message(): string {
    return `scene index: ${this.file}: ${this.reason} — ${this.hint}`
  }
}

/** One discovered declaration and the file it came from. */
export interface SceneIndexEntry {
  readonly file: string
  readonly scenes: PluginScenes
}

/** The scene declarations of a checkout: where each lives, and the one index every consumer reads. */
export class SceneIndex {
  /** Where a plugin's declaration lives, relative to the repository root. */
  static fileOf(plugin: string): string {
    return `plugins/${plugin}/ui/scenes.ts`
  }

  /** The sorted index: plugins by id, a scene id declared twice refused whichever plugin owns it. */
  static of(entries: ReadonlyArray<SceneIndexEntry>): ReadonlyArray<SceneIndexEntry> {
    const seen = new Map<string, string>()
    for (const entry of entries)
      for (const scene of entry.scenes.scenes) {
        const earlier = seen.get(scene.id)
        if (earlier !== undefined)
          throw new SceneDeclarationError({
            scene: scene.id,
            reason: `also declared in ${earlier}`,
            hint: 'One id is one deep link, one capture and one feature reference: rename one of the two scenes.',
          })
        seen.set(scene.id, entry.file)
      }
    return [...entries].sort((left, right) => left.scenes.plugin.localeCompare(right.scenes.plugin))
  }

  /** Every scene id the index declares, sorted: what a feature reference and the capture runner both look up. */
  static ids(index: ReadonlyArray<SceneIndexEntry>): ReadonlyArray<string> {
    return index.flatMap(entry => entry.scenes.scenes.map(scene => scene.id)).sort()
  }

  /** The index as the capture runner and the catalog read it: data only, no component and no module reference. */
  static toJson(index: ReadonlyArray<SceneIndexEntry>): string {
    return `${JSON.stringify(
      index.map(entry => ({ plugin: entry.scenes.plugin, file: entry.file, scenes: entry.scenes.scenes })),
      null,
      2,
    )}\n`
  }

  /** One line per plugin, then the total: what `node packages/ui-scenes/src/main.ts` prints. */
  static describe(index: ReadonlyArray<SceneIndexEntry>): string {
    return [
      ...index.map(entry => `${entry.scenes.plugin} (${entry.file}): ${entry.scenes.scenes.map(scene => scene.id).join(', ')}`),
      `${index.length} plugin(s), ${SceneIndex.ids(index).length} scene(s)`,
    ].join('\n')
  }

  /**
   * Every in-repo declaration, imported by path and decoded by its own `defineScenes`, so a broken declaration fails here
   * naming its file instead of surfacing later as a scene that renders nothing.
   */
  static readonly discover = Effect.fn('ui scenes discover')(function* (root: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const plugins = path.join(root, 'plugins')
    if (!(yield* fs.exists(plugins))) return []
    const entries: Array<SceneIndexEntry> = []
    for (const name of (yield* fs.readDirectory(plugins)).sort()) {
      const file = SceneIndex.fileOf(name)
      const source = path.join(root, file)
      if (!(yield* fs.exists(source))) continue
      if (!declarationFile.test(file))
        return yield* new SceneIndexError({
          file,
          reason: 'not a plugins/<id>/ui/scenes.ts path',
          hint: 'Declare scenes beside the plugin UI: plugins/<id>/ui/scenes.ts.',
        })
      // Importing the module runs its `defineScenes`, so a bad declaration throws here with the scene and its fix.
      const module: { readonly default?: PluginScenes } = yield* Effect.tryPromise({
        try: () => import(source),
        catch: error =>
          new SceneIndexError({
            file,
            reason: String(error),
            hint: 'Keep a declaration free of top-level work beyond `export default defineScenes({ … })`, and fix what its own error names.',
          }),
      })
      const scenes = module.default
      if (scenes === undefined)
        return yield* new SceneIndexError({
          file,
          reason: 'no default export',
          hint: 'Export the declaration as the default: `export default defineScenes({ plugin, scenes })`.',
        })
      entries.push({ file, scenes })
    }

    return SceneIndex.of(entries)
  })
}
