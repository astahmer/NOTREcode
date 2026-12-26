import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { StartersProjectNotFound } from './contracts.ts'

/**
 * What the starter tasks may be built from, read from the project with a fixed bound: the derivation (derive.ts) is a
 * pure function of these facts, so what a first message suggests is testable without a filesystem.
 */

interface TodoFact {
  /** Repository-relative, slash-separated: what a click writes into the composer. */
  readonly path: string
  readonly line: number
  readonly text: string
}

export interface ProjectFacts {
  /** The package name when the manifest has one, else the folder name. */
  readonly name: string
  /** pnpm, npm, yarn or bun, from the lockfile at the project root; null when none is there. */
  readonly packageManager: string | null
  readonly readme: { readonly path: string; readonly title: string } | null
  readonly scripts: ReadonlyArray<{ readonly name: string; readonly command: string }>
  /** The script that runs the tests, when the project declares one. */
  readonly testScript: string | null
  readonly testFiles: number
  /** Open TODOs and FIXMEs, in path order, bounded: the first one names a task and the rest only count. */
  readonly todos: ReadonlyArray<TodoFact>
  /** Directories and files the scan could not read. */
  readonly unreadable: number
}

/** The directories no task should be derived from: generated output, dependencies and the version-control store. */
const skippedDirectories: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.jj',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'vendor',
  '.runtime',
  'artifacts',
])

/** Files a TODO is read from: code only. A document, a plan or a research note writes about TODOs, and none of it is a task. */
const scannedExtensions: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.rb',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.cs',
  '.sh',
  '.sql',
  '.css',
  '.yml',
  '.yaml',
  '.toml',
  '.swift',
  '.php',
  '.lua',
  '.ex',
  '.exs',
])

const readmeNames = ['README.md', 'readme.md', 'Readme.md', 'README.markdown', 'README.rst', 'README.txt', 'README'] as const

const lockfiles: ReadonlyArray<{ readonly file: string; readonly manager: string }> = [
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'bun.lock', manager: 'bun' },
  { file: 'bun.lockb', manager: 'bun' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'package-lock.json', manager: 'npm' },
]

/** The scan bounds: a first message never needs a whole repository, and the empty page cannot wait for one. */
const bounds = {
  directories: 400,
  files: 2_000,
  scannedBytes: 4 * 1024 * 1024,
  fileBytes: 128 * 1024,
  manifestBytes: 512 * 1024,
  todos: 24,
} as const

const Manifest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Manifest))

const testFileNames = /\.(?:test|spec)\.[a-z]+$/u
/** A TODO someone left: it opens a comment. The word inside a sentence or a string is no task. */
const todoLine = /(?:^|\s)(?:\/\/+|\/?\*+|#+|--|<!--)\s*(?:TODO|FIXME)\b(?:\([^)]*\))?[\s:]*(.*)$/u

const todoText = (line: string) => {
  const match = todoLine.exec(line)
  const written = (match?.[1] ?? '').replace(/^[-\u2013\u2014:]+\s*/u, '').trimEnd()
  // The comment's end goes by plain string steps: one pattern for it takes minutes on a line with a long run of spaces.
  const end = ['*/', '-->'].find(mark => written.endsWith(mark)) ?? ''
  const text = written.slice(0, written.length - end.length).trimEnd()
  return text.length === 0 ? line.trim() : text
}

/** The README's first heading, or its first line of prose when it has none: what the task names the project with. */
const readmeTitle = (text: string) => {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('#')) return trimmed.replace(/^#+/u, '').trim()
    if (trimmed === '' || trimmed.startsWith('![') || trimmed.startsWith('[![')) continue
    return trimmed
  }
  return ''
}

const firstTestScript = (scripts: ReadonlyArray<{ readonly name: string }>) =>
  ['test', 'test:unit', 'tests'].find(name => scripts.some(script => script.name === name)) ??
  scripts.find(script => /^test(?::|$)/u.test(script.name))?.name ??
  null

/** Every directory that may hold a TODO, how many test files it holds, and what could not be read. */
const boundedText = Effect.fn('bounded text')(function* (fs: FileSystem.FileSystem, file: string, limit: number) {
  const info = yield* fs.lstat(file)
  if (info.type !== 'File') return null
  const chunks = yield* Stream.runCollect(fs.stream(file, { bytesToRead: limit }))

  const decoder = new TextDecoder()
  return Array.from(chunks, chunk => decoder.decode(chunk, { stream: true })).join('') + decoder.decode()
})

const scan = Effect.fn('starters scan')(function* (input: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly root: string }) {
  const visited = new Set<string>()
  const todos: Array<TodoFact> = []
  let unreadable = 0
  let testFiles = 0
  let files = 0
  let bytes = 0
  const directories: Array<{ readonly absolute: string; readonly relative: string }> = [{ absolute: input.root, relative: '' }]
  while (directories.length > 0 && visited.size < bounds.directories) {
    const directory = directories.shift()
    if (directory === undefined) break
    visited.add(directory.absolute)
    const entries = yield* Effect.option(input.fs.readDirectory(directory.absolute))
    if (Option.isNone(entries)) {
      unreadable += 1
      continue
    }
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one file and byte budget for the whole scan, and the walk stops early, so a directory's reads finish before the next one starts
    for (const entry of [...entries.value].sort()) {
      const absolute = input.path.join(directory.absolute, entry)
      const relative = directory.relative === '' ? entry : directory.relative + '/' + entry
      const info = yield* Effect.option(input.fs.lstat(absolute))
      if (Option.isNone(info)) {
        unreadable += 1
        continue
      }
      if (info.value.type === 'Directory') {
        if (!skippedDirectories.has(entry)) directories.push({ absolute, relative })
        continue
      }
      if (info.value.type !== 'File') continue
      files += 1
      if (files > bounds.files) break
      if (testFileNames.test(entry)) testFiles += 1
      const extension = input.path.extname(entry).toLowerCase()
      if (!scannedExtensions.has(extension) || todos.length >= bounds.todos) continue
      if (bytes >= bounds.scannedBytes) continue
      const text = yield* Effect.option(boundedText(input.fs, absolute, Math.min(bounds.fileBytes + 1, bounds.scannedBytes - bytes)))
      if (Option.isNone(text)) {
        unreadable += 1
        continue
      }
      if (text.value === null) continue
      bytes += new TextEncoder().encode(text.value).length
      if (text.value.length > bounds.fileBytes) continue
      const lines = text.value.split(/\r?\n/u)
      for (const [index, line] of lines.entries()) {
        if (todos.length >= bounds.todos) break
        if (!todoLine.test(line)) continue
        todos.push({ path: relative, line: index + 1, text: todoText(line) })
      }
    }
  }

  return { todos, testFiles, unreadable }
})

const exists = (fs: FileSystem.FileSystem, file: string) =>
  Effect.map(
    Effect.option(fs.exists(file)),
    Option.getOrElse(() => false),
  )

/** The first readable name of a list of candidate files, if any exists. */
const anyOf = Effect.fn('any of')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly root: string
  readonly names: ReadonlyArray<string>
}) {
  for (const name of input.names) {
    if (yield* exists(input.fs, input.path.join(input.root, name))) return name
  }

  return null
})

/**
 * The project's facts, bounded. A missing README, manifest or lockfile is a normal project: they are optional facts. A
 * project that is not a directory is refused, so an empty task list always means "a clean project", never "a broken
 * configuration" (a failed read is not "nothing found").
 */
export const readFacts = Effect.fn('facts read')(function* (input: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly root: string }) {
  const info = yield* Effect.option(input.fs.stat(input.root))
  if (Option.isNone(info) || info.value.type !== 'Directory')
    return yield* Effect.fail(
      new StartersProjectNotFound({
        project: input.root,
        hint: 'Start NOTREcode with an existing project directory (--project <dir>), or pass one to the command.',
      }),
    )

  const readmeName = yield* anyOf({ fs: input.fs, path: input.path, root: input.root, names: readmeNames })
  const readmeText =
    readmeName === null ? Option.none() : yield* Effect.option(boundedText(input.fs, input.path.join(input.root, readmeName), bounds.fileBytes))
  const readme =
    readmeName === null || Option.isNone(readmeText) || readmeText.value === null
      ? null
      : { path: readmeName, title: readmeTitle(readmeText.value.slice(0, bounds.fileBytes)) }

  const manifestText = yield* Effect.option(boundedText(input.fs, input.path.join(input.root, 'package.json'), bounds.manifestBytes))
  const manifest =
    Option.isNone(manifestText) || manifestText.value === null ? Option.none() : decodeManifest(manifestText.value.slice(0, bounds.manifestBytes))
  const scripts = Option.isNone(manifest)
    ? []
    : Object.entries(manifest.value.scripts ?? {})
        .map(([name, command]) => ({ name, command }))
        .sort((left, right) => left.name.localeCompare(right.name))

  const lockfile = yield* anyOf({ fs: input.fs, path: input.path, root: input.root, names: lockfiles.map(entry => entry.file) })
  const packageManager = lockfiles.find(entry => entry.file === lockfile)?.manager ?? null

  const scanned = yield* scan(input)
  const folder = input.path.basename(input.root)
  const name = Option.isNone(manifest) ? folder || input.root : (manifest.value.name ?? (folder || input.root))

  return {
    name,
    packageManager,
    readme,
    scripts,
    testScript: firstTestScript(scripts),
    testFiles: scanned.testFiles,
    todos: scanned.todos,
    unreadable: scanned.unreadable,
  } satisfies ProjectFacts
})
