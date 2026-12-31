import { Effect, FileSystem, Option, Path } from 'effect'
import { editors, type EditorDefinition, type EditorId } from './editors.ts'

/**
 * `machine.editors`: which editors this machine has, found server-side by walking `PATH` and, on macOS, the app bundles a
 * Finder-launched server's `PATH` does not hold (t3code's `buildAvailableEditors`, adapted: no D-Bus probe, no spawn, no
 * `which`). Detection is a handful of `stat`s, so it runs on every menu open and the plugin caches it for a minute.
 */

/** One editor the machine has, and the exact program to start for it. */
export interface FoundEditor {
  readonly id: EditorId
  readonly label: string
  /** An absolute executable path; for the file manager the platform's own opener. */
  readonly command: string
}

export interface DetectEditorsOptions {
  /** `darwin`, `linux`, `win32`. */
  readonly platform: string
  /** `PATH` and `HOME`, as the server process sees them (`Host.env`). */
  readonly env: Readonly<Record<string, string | undefined>>
  /** Where macOS app bundles live. Default `/Applications` and `$HOME/Applications`. */
  readonly applicationsDirs?: ReadonlyArray<string> | undefined
}

/** A program this machine can start: a regular file with an execute bit. A missing or unreadable path is not one. */
const isExecutable = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map(metadata => metadata.type === 'File' && (Number(metadata.mode) & 0o111) !== 0),
    Effect.catch(() => Effect.succeed(false)),
  )

const searchDirectories = (path: Path.Path, searchPath: string): ReadonlyArray<string> =>
  [
    ...new Set(
      searchPath
        .split(path.sep === '\\' ? ';' : ':')
        .filter(directory => directory.length > 0)
        .map(directory => path.resolve(directory)),
    ),
  ].slice(0, 256)

/** The first executable `name` in the search directories, `undefined` when it is not installed. */
const findOnPath = (options: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly directories: ReadonlyArray<string> }) =>
  Effect.fnUntraced(function* (name: string) {
    for (const directory of options.directories) {
      const candidate = options.path.join(directory, name)
      if (yield* isExecutable(options.fs, candidate)) return candidate
    }

    return undefined
  })

const homeOf = (path: Path.Path, env: Readonly<Record<string, string | undefined>>) => env.HOME ?? env.USERPROFILE ?? path.sep

const applicationsDirsOf = (path: Path.Path, options: DetectEditorsOptions): ReadonlyArray<string> =>
  options.applicationsDirs ?? [path.join(path.sep, 'Applications'), path.join(homeOf(path, options.env), 'Applications')]

/** The macOS bundle paths to try for one editor, in applications-dir order then bundle-path order. */
const macBundlePaths = (path: Path.Path, editor: EditorDefinition, options: DetectEditorsOptions): ReadonlyArray<string> => {
  const app = editor.macApp
  if (app === undefined) return []
  return applicationsDirsOf(path, options).flatMap(directory => app.binaries.map(binary => path.join(directory, app.name, binary)))
}

const toolboxScriptsDirectory = (path: Path.Path, options: DetectEditorsOptions) =>
  path.join(homeOf(path, options.env), 'Library', 'Application Support', 'JetBrains', 'Toolbox', 'scripts')

/** JetBrains Toolbox's launcher scripts, the CLI a Toolbox install has and `PATH` often does not. */
const toolboxScriptPath = (path: Path.Path, editor: EditorDefinition, options: DetectEditorsOptions): string | undefined =>
  editor.toolboxScript === undefined ? undefined : path.join(toolboxScriptsDirectory(path, options), editor.toolboxScript)

/**
 * What a detection's answer depends on: `PATH` and the folders it searches, each by its mtime, which moves when a program
 * or an app is added, removed or renamed in it. Equal keys mean the same editors, for a few stats instead of a probe per
 * editor per folder.
 */
export const detectionKey = Effect.fnUntraced(function* (options: DetectEditorsOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folders = [
    ...searchDirectories(path, options.env.PATH ?? ''),
    ...(options.platform === 'darwin' ? [...applicationsDirsOf(path, options), toolboxScriptsDirectory(path, options)] : []),
  ]
  const stamps = yield* Effect.forEach(folders, folder =>
    fs.stat(folder).pipe(
      Effect.map(info => `${folder}\t${Option.match(info.mtime, { onNone: () => 'unknown', onSome: date => String(date.getTime()) })}`),
      Effect.orElseSucceed(() => `${folder}\tmissing`),
    ),
  )

  return [options.platform, options.env.PATH ?? '', ...stamps].join('\n')
})

/** The platform's own folder opener: macOS and Windows always have it, Linux only with `xdg-open`. */
const fileManagerCommand = Effect.fn('file manager find')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly platform: string
  readonly directories: ReadonlyArray<string>
}) {
  if (options.platform === 'darwin') return '/usr/bin/open'
  if (options.platform === 'win32') return 'C:\\Windows\\explorer.exe'
  return yield* findOnPath(options)('xdg-open')
})

/**
 * The editors this machine has, in table order. A macOS app bundle only counts when its CLI is executable inside it, so a
 * half-installed app is not offered; the file manager is on macOS and Windows always, and on Linux only when the desktop
 * has `xdg-open` to open a folder with.
 */
export const detectEditors = Effect.fn('editors detect')(function* (options: DetectEditorsOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directories = searchDirectories(path, options.env.PATH ?? '')
  const commandOf = (editor: EditorDefinition) =>
    Effect.gen(function* () {
      if (editor.kind === 'file-manager') return yield* fileManagerCommand({ fs, path, platform: options.platform, directories })
      for (const name of editor.commands) {
        const resolved = yield* findOnPath({ fs, path, directories })(name)
        if (resolved !== undefined) return resolved
      }
      if (options.platform !== 'darwin') return undefined
      for (const bundle of macBundlePaths(path, editor, options)) {
        if (yield* isExecutable(fs, bundle)) return bundle
      }
      const script = toolboxScriptPath(path, editor, options)
      if (script !== undefined && (yield* isExecutable(fs, script))) return script

      return undefined
    })
  // Each editor's probe is a few stats; running them one by one keeps the table's order and the disk quiet.
  const found = (yield* Effect.forEach(editors, editor =>
    commandOf(editor).pipe(
      Effect.map((command): ReadonlyArray<FoundEditor> => (command === undefined ? [] : [{ id: editor.id, label: editor.label, command }])),
    ),
  )).flat()
  yield* Effect.annotateCurrentSpan({ count: found.length })

  return found
})
