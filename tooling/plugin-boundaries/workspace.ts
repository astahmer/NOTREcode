import { Effect, FileSystem, Path, Schema } from 'effect'
import type { PluginPackage } from './imports.ts'

/** The `exports` field a plugin manifest carries: a single entry path, or one entry per specifier. */
const ExportsField = Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Json)])
type ExportsField = typeof ExportsField.Type

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    exports: Schema.optionalKey(ExportsField),
  }),
)

/**
 * The specifiers one plugin's `exports` map publishes: `@notrecode/x` for `.`, `@notrecode/x/contracts` for `./contracts`.
 * A string exports field publishes the package name only, like `exports: "./src/index.ts"`.
 */
const specifiersIn = (options: { readonly name: string; readonly exports: ExportsField | undefined }): ReadonlySet<string> => {
  if (options.exports === undefined) return new Set()
  if (typeof options.exports === 'string') return new Set([options.name])
  return new Set(Object.keys(options.exports).flatMap(key => (key === '.' ? [options.name] : key.startsWith('./') ? [`${options.name}/${key.slice(2)}`] : [])))
}

/** Every plugin package of the workspace: its directory, its name, and the specifiers its exports map publishes. */
const pluginPackages = Effect.fn('plugin packages')(function* (
  root: string,
): Effect.fn.Return<ReadonlyArray<PluginPackage>, unknown, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directories = yield* fs.readDirectory(path.join(root, 'plugins'))
  const packages = yield* Effect.forEach(
    directories,
    directory =>
      Effect.gen(function* () {
        const file = path.join(root, 'plugins', directory, 'package.json')
        if (!(yield* fs.exists(file))) return undefined
        const manifest = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Manifest)))

        return {
          directory: `plugins/${directory}`,
          name: manifest.name,
          specifiers: specifiersIn({ name: manifest.name, exports: manifest.exports }),
        } satisfies PluginPackage
      }),
    { concurrency: 8 },
  )

  return packages.filter((entry): entry is PluginPackage => entry !== undefined)
})

/** The workspace as this check reads it: every plugin package and what it publishes. */
export class PluginWorkspace {
  static readonly specifiers = specifiersIn
  static readonly packages = pluginPackages
}
