import { ByteSize, Effect, FileSystem, Layer, Option, PlatformError } from 'effect'

/**
 * An Effect `FileSystem` over one folder the person picked in the browser: the `FileSystemDirectoryHandle` from
 * `showDirectoryPicker()` (or `navigator.storage.getDirectory()` in tests). Paths are posix and absolute, `/` being the
 * picked folder: `/a/b.txt` is `b.txt` in its subfolder `a`.
 *
 * The folder is the whole world: there is no symbolic link, no executable bit and no way to reach a parent. A path that
 * climbs above the root is refused with `BadArgument` instead of being normalized, so a caller cannot read a sibling of
 * the folder the person agreed to share.
 */

const moduleName = 'FileSystem'

const outsideRoot = (method: string, input: string): PlatformError.PlatformError =>
  PlatformError.badArgument({
    module: moduleName,
    method,
    description: `${input} is outside the folder you picked, and the browser reaches only inside it. Use a path inside that folder.`,
  })

const notFound = (method: string, input: string): PlatformError.PlatformError =>
  PlatformError.systemError({ _tag: 'NotFound', module: moduleName, method, description: 'No such file or directory', pathOrDescriptor: input })

const alreadyExists = (method: string, input: string): PlatformError.PlatformError =>
  PlatformError.systemError({ _tag: 'AlreadyExists', module: moduleName, method, description: `${input} already exists`, pathOrDescriptor: input })

const invalid = (method: string, input: string, description: string): PlatformError.PlatformError =>
  PlatformError.badArgument({ module: moduleName, method, description: `${input}: ${description}` })

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'Unknown')

/**
 * The browser reports a failure as a `DOMException` name, and Effect's callers match on a `PlatformError` reason:
 * `NotFound` keeps `isNotFound` working, a denied permission is recoverable by picking the folder again, and the rest
 * keeps the browser's own name in the message.
 */
const platformErrorOf = (options: { readonly method: string; readonly input: string; readonly error: unknown }): PlatformError.PlatformError => {
  const name = errorName(options.error)
  const description = describe(options.error)
  if (name === 'NotFoundError') return notFound(options.method, options.input)
  if (name === 'NotAllowedError' || name === 'NoModificationAllowedError')
    return PlatformError.systemError({
      _tag: 'PermissionDenied',
      module: moduleName,
      method: options.method,
      description: `${options.input}: ${description}. Choose the folder again from this page and allow editing.`,
      pathOrDescriptor: options.input,
      cause: options.error,
    })
  if (name === 'TypeMismatchError') return invalid(options.method, options.input, 'the path names a file where a folder is needed, or the other way around')
  if (name === 'InvalidModificationError')
    return PlatformError.systemError({
      _tag: 'Busy',
      module: moduleName,
      method: options.method,
      description: `${options.input} is not empty: remove it with \`recursive: true\` to remove its contents too`,
      pathOrDescriptor: options.input,
    })
  return PlatformError.systemError({
    _tag: 'Unknown',
    module: moduleName,
    method: options.method,
    description: `${name}: ${description}`,
    pathOrDescriptor: options.input,
    cause: options.error,
  })
}

const call = <A>(options: { readonly method: string; readonly input: string; readonly run: () => Promise<A> }): Effect.Effect<A, PlatformError.PlatformError> =>
  Effect.tryPromise({ try: options.run, catch: error => platformErrorOf({ method: options.method, input: options.input, error }) })

/** The path's segments below the root, `[]` for the root itself; `undefined` when it climbs above the root. */
const segmentsOf = (input: string): ReadonlyArray<string> | undefined => {
  const segments: Array<string> = []
  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.length === 0) return undefined
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments
}

const insideRoot = (method: string, input: string): Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError> => {
  const segments = segmentsOf(input)
  return segments === undefined ? Effect.fail(outsideRoot(method, input)) : Effect.succeed(segments)
}

const absoluteOf = (segments: ReadonlyArray<string>): string => (segments.length === 0 ? '/' : `/${segments.join('/')}`)

interface Entry {
  readonly name: string
  readonly handle: FileSystemFileHandle | FileSystemDirectoryHandle
}

const entriesOf = (options: {
  readonly directory: FileSystemDirectoryHandle
  readonly method: string
  readonly input: string
}): Effect.Effect<ReadonlyArray<Entry>, PlatformError.PlatformError> =>
  call({
    method: options.method,
    input: options.input,
    run: async () => {
      const entries: Array<Entry> = []
      for await (const [name, handle] of options.directory.entries()) entries.push({ name, handle })
      return entries.sort((left, right) => (left.name < right.name ? -1 : 1))
    },
  })

const directoryAt = Effect.fn('directory at')(function* (options: {
  readonly root: FileSystemDirectoryHandle
  readonly segments: ReadonlyArray<string>
  readonly method: string
  readonly input: string
  readonly create?: boolean
}): Effect.fn.Return<FileSystemDirectoryHandle, PlatformError.PlatformError> {
  const [name, ...rest] = options.segments
  if (name === undefined) return options.root
  const opened = yield* call({
    method: options.method,
    input: options.input,
    run: () => options.root.getDirectoryHandle(name, { create: options.create ?? false }),
  })
  return yield* directoryAt({ ...options, root: opened, segments: rest })
})

const entryAt = Effect.fn('entry at')(function* (options: {
  readonly root: FileSystemDirectoryHandle
  readonly segments: ReadonlyArray<string>
  readonly method: string
  readonly input: string
}): Effect.fn.Return<FileSystemFileHandle | FileSystemDirectoryHandle, PlatformError.PlatformError> {
  const name = options.segments.at(-1)
  if (name === undefined) return yield* Effect.fail(notFound(options.method, options.input))
  const parent = yield* directoryAt({ ...options, segments: options.segments.slice(0, -1) })
  const entries = yield* entriesOf({ directory: parent, method: options.method, input: options.input })
  const found = entries.find(entry => entry.name === name)
  if (found === undefined) return yield* Effect.fail(notFound(options.method, options.input))

  return found.handle
})

/** What the browser knows: a file's size and modification time, and only the kind for a folder. */
const infoOf = (options: {
  readonly type: FileSystem.File.Type
  readonly size: bigint
  readonly mtime: Option.Option<Date>
  readonly mode: number
}): FileSystem.File.Info => ({
  type: options.type,
  mtime: options.mtime,
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  ino: Option.none(),
  mode: options.mode,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(options.size),
  blksize: Option.none(),
  blocks: Option.none(),
})

const infoAt = Effect.fn('info at')(function* (options: {
  readonly handle: FileSystemFileHandle | FileSystemDirectoryHandle
  readonly method: string
  readonly input: string
}): Effect.fn.Return<FileSystem.File.Info, PlatformError.PlatformError> {
  const handle = options.handle
  if (handle.kind === 'directory') return infoOf({ type: 'Directory', size: 0n, mtime: Option.none(), mode: 0o755 })
  const file = yield* call({ method: options.method, input: options.input, run: () => handle.getFile() })

  return infoOf({ type: 'File', size: BigInt(file.size), mtime: Option.some(new Date(file.lastModified)), mode: 0o644 })
})

const isMissing = (error: PlatformError.PlatformError): boolean => error.reason._tag === 'NotFound'

const typeOf = (handle: FileSystemFileHandle | FileSystemDirectoryHandle): FileSystem.File.Type => (handle.kind === 'directory' ? 'Directory' : 'File')

const implementation = (root: FileSystemDirectoryHandle): Partial<FileSystem.FileSystem> => {
  const readBytes = (method: string, input: string): Effect.Effect<Uint8Array, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      const segments = yield* insideRoot(method, input)
      if (segments.length === 0) return yield* Effect.fail(invalid(method, input, 'the picked folder is a folder, not a file'))
      const handle = yield* entryAt({ root, segments, method, input })
      if (handle.kind === 'directory') return yield* Effect.fail(invalid(method, input, 'the path is a folder, not a file'))
      const file = yield* call({ method, input, run: () => handle.getFile() })

      return new Uint8Array(yield* call({ method, input, run: () => file.arrayBuffer() }))
    })

  return {
    exists: input =>
      Effect.gen(function* () {
        const segments = yield* insideRoot('exists', input)
        if (segments.length === 0) return true
        return yield* entryAt({ root, segments, method: 'exists', input }).pipe(
          Effect.as(true),
          Effect.catchIf(isMissing, () => Effect.succeed(false)),
        )
      }),
    makeDirectory: (input, options) =>
      Effect.gen(function* () {
        const recursive = options?.recursive === true
        const segments = yield* insideRoot('makeDirectory', input)
        if (segments.length === 0) {
          if (recursive) return
          return yield* Effect.fail(alreadyExists('makeDirectory', input))
        }
        if (recursive) {
          yield* directoryAt({ root, segments, method: 'makeDirectory', input, create: true })
          return
        }
        const name = segments.at(-1) ?? ''
        const parent = yield* directoryAt({ root, segments: segments.slice(0, -1), method: 'makeDirectory', input })
        const entries = yield* entriesOf({ directory: parent, method: 'makeDirectory', input })
        if (entries.some(entry => entry.name === name)) return yield* Effect.fail(alreadyExists('makeDirectory', input))
        yield* call({ method: 'makeDirectory', input, run: () => parent.getDirectoryHandle(name, { create: true }) })
      }),
    readDirectory: (input, options) =>
      Effect.gen(function* () {
        const segments = yield* insideRoot('readDirectory', input)
        const directory = yield* directoryAt({ root, segments, method: 'readDirectory', input })
        if (options?.recursive !== true) return (yield* entriesOf({ directory, method: 'readDirectory', input })).map(entry => entry.name)
        const walk = (current: FileSystemDirectoryHandle, prefix: string): Effect.Effect<Array<string>, PlatformError.PlatformError> =>
          Effect.gen(function* () {
            const paths: Array<string> = []
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a folder is opened before its entries, so the walk is a depth-first descent
            for (const entry of yield* entriesOf({ directory: current, method: 'readDirectory', input })) {
              const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
              paths.push(path)
              if (entry.handle.kind === 'directory') paths.push(...(yield* walk(entry.handle, path)))
            }

            return paths
          })
        return yield* walk(directory, '')
      }),
    readDirectoryEntries: input =>
      Effect.gen(function* () {
        const segments = yield* insideRoot('readDirectoryEntries', input)
        const directory = yield* directoryAt({ root, segments, method: 'readDirectoryEntries', input })
        const entries = yield* entriesOf({ directory, method: 'readDirectoryEntries', input })

        return entries.map(entry => ({ name: entry.name, type: typeOf(entry.handle) }))
      }),
    readFile: input => readBytes('readFile', input),
    readFileString: (input, encoding) =>
      Effect.flatMap(readBytes('readFileString', input), bytes =>
        Effect.try({
          try: () => new TextDecoder(encoding).decode(bytes),
          catch: error => invalid('readFileString', input, `cannot decode as ${encoding ?? 'utf-8'} (${describe(error)})`),
        }),
      ),
    readLink: input => Effect.fail(invalid('readLink', input, 'the browser file system has no symbolic links, so no path can point outside the picked folder')),
    realPath: input =>
      Effect.gen(function* () {
        const segments = yield* insideRoot('realPath', input)
        if (segments.length === 0) return absoluteOf(segments)
        yield* entryAt({ root, segments, method: 'realPath', input })

        return absoluteOf(segments)
      }),
    remove: (input, options) =>
      Effect.gen(function* () {
        const segments = yield* insideRoot('remove', input)
        if (segments.length === 0)
          return yield* Effect.fail(invalid('remove', input, 'the picked folder itself cannot be removed; stop the session to drop it'))
        const name = segments.at(-1) ?? ''
        const parent = yield* directoryAt({ root, segments: segments.slice(0, -1), method: 'remove', input })
        const entry = yield* entryAt({ root, segments, method: 'remove', input }).pipe(Effect.option)
        if (entry._tag === 'None') {
          if (options?.force === true) return
          return yield* Effect.fail(notFound('remove', input))
        }
        yield* call({ method: 'remove', input, run: () => parent.removeEntry(name, { recursive: options?.recursive === true }) })
      }),
    stat: input =>
      Effect.gen(function* () {
        const segments = yield* insideRoot('stat', input)
        if (segments.length === 0) return infoOf({ type: 'Directory', size: 0n, mtime: Option.none(), mode: 0o755 })
        const handle = yield* entryAt({ root, segments, method: 'stat', input })
        return yield* infoAt({ handle, method: 'stat', input })
      }),
    writeFileString: (input, data) =>
      Effect.gen(function* () {
        const segments = yield* insideRoot('writeFileString', input)
        if (segments.length === 0) return yield* Effect.fail(invalid('writeFileString', input, 'the picked folder is a folder, not a file'))
        const name = segments.at(-1) ?? ''
        const parent = yield* directoryAt({ root, segments: segments.slice(0, -1), method: 'writeFileString', input })
        const handle = yield* call({ method: 'writeFileString', input, run: () => parent.getFileHandle(name, { create: true }) })
        yield* call({
          method: 'writeFileString',
          input,
          run: async () => {
            // The browser stages the bytes in a `.crswap` sibling until `close()`: without it the write never lands.
            const writable = await handle.createWritable()
            try {
              await writable.write(data)
            } finally {
              await writable.close()
            }
          },
        })
      }),
  }
}

export const layer = (root: FileSystemDirectoryHandle): Layer.Layer<FileSystem.FileSystem> =>
  Layer.succeed(FileSystem.FileSystem)(FileSystem.makeNoop(implementation(root)))
