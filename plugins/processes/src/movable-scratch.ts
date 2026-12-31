import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Context, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { Digest } from 'effect/crypto'
import {
  type Process,
  type ProcessesError as ProcessesFailure,
  ProcessStorageFailure,
  processesScratchDeclare,
  processesScratchList,
  processesScratchPark,
  processesScratchRestore,
  ScratchBlocked,
  type ScratchBlockReason,
  type ScratchDescriptor,
  ScratchEntry,
  ScratchStale,
} from './contracts.ts'
import { portEnvironment } from './supervisor/client.ts'

/**
 * A process's own state, carried to another machine. Nothing here migrates a pid or copies a live database: a declared
 * service is stopped as a group, its declared data is saved with one sha256 per file, and it is started again on the
 * target from the recipe its descriptor names, never from anything else. What an undeclared process holds is
 * `blocking` until someone declares it or the service finishes — a move never guesses.
 *
 * The state file per process (`<home>/processes/scratch/<name>.json`) is what fences a second move: every park bumps
 * `generation`, a restore accepts only the epoch of the current park, and a portal route only trusts the receipt a
 * restore wrote. An older epoch is `ScratchStale`, never a second attempt.
 */

/** How much of one service's declared data one park may copy. Past this the move stops instead of filling a disk. */
const maxParkBytes = 64 * 1024 * 1024
const maxParkFiles = 2_000
/** The most paths one descriptor may name, so a declaration cannot walk a home directory by accident. */
const maxPaths = 32
/** How deep one declared directory may nest before the walk refuses it. */
const maxDepth = 32

/** The manifest one checkpoint carries: its version, the epoch it belongs to and a hash per file. */
const ScratchManifest = Schema.Struct({
  version: Schema.Literal(1),
  name: Schema.String,
  epoch: Schema.String,
  generatedAt: Schema.Int,
  base: Schema.String,
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      sha256: Schema.String,
      bytes: Schema.Int,
    }),
  ),
  excluded: Schema.Array(Schema.String),
})
type ScratchManifest = typeof ScratchManifest.Type

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ScratchManifest))

/** What one park or restore reads back from disk, in the plugin's own vocabulary. */
interface ScratchRuntime {
  /** The process record the supervisor holds; a missing one is a `ProcessNotFound`. */
  readonly record: (name: string) => Effect.Effect<Process, ProcessesFailure, Kernel>
  /** Stops the process and its whole group, exactly as `processes.stop` does. */
  readonly stop: (name: string) => Effect.Effect<Process, ProcessesFailure, Kernel>
  /** Starts the process with the descriptor's recipe, as `processes.start` does. */
  readonly start: (request: {
    readonly name: string
    readonly command: string
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly ports: Readonly<Record<string, number>>
  }) => Effect.Effect<Process, ProcessesFailure, Kernel>
  /** Where `<name>.json` lives: one directory for every declaration of this installation. */
  readonly directory: string
}

const blocked = (name: string, reason: ScratchBlockReason, message: string, hint: string) => new ScratchBlocked({ name, reason, message, hint })

/** A file the checkpoint cannot read or write: a storage failure that names where and what to check. */
const stored = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, ProcessesFailure> =>
  Effect.mapError(
    effect,
    error =>
      new ProcessStorageFailure({
        message: `the checkpoint could not be read or written: ${error instanceof Error ? error.message : 'the filesystem refused it'}`,
        hint: 'Check that NOTRECODE_HOME/processes is writable, has room for the declared data, and is not on a read-only mount, then retry the move.',
      }),
  )

const stale = (name: string, epoch: string, message: string) =>
  new ScratchStale({
    name,
    epoch,
    message,
    hint: "Read the current move with `notre ops run processes.scratchList '{}'`: it names the epoch this installation holds. Park again with a new epoch instead of retrying this one.",
  })

const declarationHint =
  'Declare it first with `processes.scratchDeclare` (`notre ops describe processes.scratchDeclare` lists its fields): its name, the kind `restartable`, the data paths to carry and a recipe with the command and the port that says it is ready. A `discardable` one is stopped and thrown away on purpose; `blocking` means it must finish or supply a verified adapter before anything moves.'

/**
 * A declared path is relative to the workspace the process ran in and may not leave it: an absolute path, a `..`
 * segment or a symlink whose target is outside would copy something the descriptor never named.
 */
const resolvesInside = (path: Path.Path, base: string, declared: string) => {
  if (declared.length === 0 || declared.startsWith('/') || /(?:^|[/\\])\.\.(?:[/\\]|$)/u.test(declared)) return undefined
  const resolved = path.resolve(base, declared)
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`
  return resolved === base || resolved.startsWith(prefix) ? resolved : undefined
}

export interface MovableScratchDependencies {
  readonly runtime: ScratchRuntime
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** How often a restore asks the readiness port again. Default 50 ms. */
  readonly readinessPollMs?: number | undefined
}

export const movableScratchContributions = Effect.fn('movable scratch contributions')(function* ({
  runtime,
  fs,
  path,
  readinessPollMs = 50,
}: MovableScratchDependencies) {
  const digest = Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)
  const stateFile = (name: string) => path.join(runtime.directory, `${name}.json`)
  const checkpointOf = (name: string, epoch: string) => path.join(runtime.directory, 'checkpoints', name, epoch)

  const readEntry = (name: string): Effect.Effect<Option.Option<ScratchEntry>> =>
    Effect.gen(function* () {
      const file = stateFile(name)
      if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return Option.none<ScratchEntry>()
      const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))

      return Schema.decodeUnknownOption(Schema.fromJsonString(ScratchEntry))(text)
    })

  /** A state file is one small JSON document written whole, so a reader never sees half a move. */
  const writeEntry = (entry: ScratchEntry) =>
    Effect.gen(function* () {
      yield* stored(fs.makeDirectory(runtime.directory, { recursive: true }))
      const file = stateFile(entry.descriptor.name)
      const temporary = `${file}.tmp`
      yield* stored(fs.writeFileString(temporary, `${JSON.stringify(Schema.encodeSync(ScratchEntry)(entry), null, 2)}\n`))
      yield* stored(fs.rename(temporary, file))
    })

  const sha256 = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes)

  /** Every file under one declared path, in a stable order, named relative to the workspace. */
  const filesUnder = (
    options: { readonly name: string; readonly base: string },
    relative: string,
  ): Effect.Effect<ReadonlyArray<{ readonly relative: string; readonly absolute: string }>, ProcessesFailure> => {
    const walk = (
      directory: string,
      prefix: string,
      depth: number,
    ): Effect.Effect<ReadonlyArray<{ readonly relative: string; readonly absolute: string }>, ProcessesFailure> =>
      Effect.gen(function* () {
        if (depth > maxDepth)
          return yield* blocked(
            options.name,
            'path-refused',
            `${relative} nests deeper than ${maxDepth} folders`,
            'Declare the data folder itself, not a tree that nests into itself.',
          )
        const names = (yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).slice().sort()
        const nested = yield* Effect.forEach(
          names,
          entry =>
            Effect.gen(function* () {
              const absolute = path.join(directory, entry)
              const info = yield* fs.stat(absolute).pipe(Effect.orElseSucceed(() => undefined))
              if (info === undefined) return []
              if (info.type === 'Directory') return yield* walk(absolute, `${prefix}${entry}/`, depth + 1)

              // A socket, a fifo or a symlink is not data a checkpoint can hold: the reaper owns it, a move never copies it.
              if (info.type === 'File') return [{ relative: `${prefix}${entry}`, absolute }]
              return []
            }),
          { concurrency: 1 },
        )

        return nested.flat()
      })
    return Effect.gen(function* () {
      const info = yield* fs.stat(path.join(options.base, relative)).pipe(Effect.orElseSucceed(() => undefined))
      if (info === undefined) return []
      if (info.type === 'File') return [{ relative, absolute: path.join(options.base, relative) }]
      if (info.type !== 'Directory') return []
      return yield* walk(path.join(options.base, relative), `${relative}/`, 0)
    })
  }

  const readDeclared = (name: string, absolute: string) =>
    fs.readFile(absolute).pipe(
      Effect.mapError(
        () =>
          new ScratchBlocked({
            name,
            reason: 'manifest-mismatch',
            message: `the declared data ${absolute} could not be read`,
            hint: 'Check that the path is inside the workspace and readable by this installation, then park again.',
          }),
      ),
    )

  /** Copies the declared data into the checkpoint, hashing as it goes; the manifest is what a restore verifies. */
  const save = (options: {
    readonly entry: ScratchEntry
    readonly checkpoint: string
    readonly files: Array<ScratchManifest['files'][number]>
  }): Effect.Effect<{ readonly files: number; readonly bytes: number }, ProcessesFailure> =>
    Effect.gen(function* () {
      const name = options.entry.descriptor.name
      const declared = options.entry.descriptor.data ?? []
      let bytes = 0
      let count = 0
      // One path after another, one file after another: the budget is spent in a stable order, so a park that stops
      // half way always stops at the same file.
      yield* Effect.forEach(
        declared,
        declaredPath =>
          Effect.gen(function* () {
            if (resolvesInside(path, options.entry.base, declaredPath) === undefined)
              return yield* blocked(
                name,
                'path-refused',
                `${declaredPath} is not a path inside ${options.entry.base}`,
                'Declare the data as a path relative to the workspace (for example `data`), never an absolute path and never one that walks out with `..`.',
              )
            const under = yield* filesUnder({ name, base: options.entry.base }, declaredPath)
            yield* Effect.forEach(
              under,
              file =>
                Effect.gen(function* () {
                  if (count >= maxParkFiles)
                    return yield* blocked(
                      name,
                      'too-large',
                      `the declared data holds more than ${maxParkFiles} files`,
                      'Narrow the declared `data` paths to what the service cannot regenerate; caches and logs are not app data.',
                    )
                  const content = yield* readDeclared(name, file.absolute)
                  bytes += content.byteLength
                  if (bytes > maxParkBytes)
                    return yield* blocked(
                      name,
                      'too-large',
                      `the declared data is past ${Math.floor(maxParkBytes / (1024 * 1024))} MiB`,
                      'Narrow the declared `data` paths, or make the large part `discardable` so a move throws it away on purpose.',
                    )
                  const target = path.join(options.checkpoint, 'data', file.relative)
                  yield* stored(fs.makeDirectory(path.dirname(target), { recursive: true }))
                  yield* stored(fs.writeFile(target, content))
                  count += 1
                  options.files.push({ path: file.relative, sha256: yield* sha256(content), bytes: content.byteLength })
                }),
              { concurrency: 1 },
            )
          }),
        { concurrency: 1 },
      )

      return { files: count, bytes }
    })

  /** One checkpoint: the declared data, one hash per file, and the manifest that names every byte of it. */
  const writeCheckpoint = (options: { readonly entry: ScratchEntry; readonly epoch: string; readonly parkAt: number }) =>
    Effect.gen(function* () {
      const name = options.entry.descriptor.name
      const directory = checkpointOf(name, options.epoch)
      yield* stored(fs.makeDirectory(path.join(directory, 'data'), { recursive: true }))
      const files: Array<ScratchManifest['files'][number]> = []
      const saved = yield* save({ entry: options.entry, checkpoint: directory, files })
      const excluded = [
        ...(options.entry.descriptor.discard ?? []),
        ...(options.entry.descriptor.kind === 'restartable' ? [] : (options.entry.descriptor.data ?? [])),
      ]
      const manifest: ScratchManifest = {
        version: 1,
        name,
        epoch: options.epoch,
        generatedAt: options.parkAt,
        base: options.entry.base,
        files,
        excluded,
      }
      yield* stored(fs.writeFileString(path.join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`))

      return { directory, files: saved.files, bytes: saved.bytes, excluded }
    })

  const readManifest = (name: string, epoch: string) =>
    Effect.gen(function* () {
      const file = path.join(checkpointOf(name, epoch), 'manifest.json')
      if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))))
        return yield* blocked(
          name,
          'manifest-mismatch',
          `there is no manifest for the ${epoch} park of ${name}`,
          'Park the process again (`processes.scratchPark`) before restoring it: a restore reads only a checkpoint this installation wrote.',
        )
      return yield* decodeManifest(yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))).pipe(
        Effect.mapError(
          () =>
            new ScratchBlocked({
              name,
              reason: 'manifest-mismatch',
              message: `the manifest of the ${epoch} park does not decode`,
              hint: 'Park the process again: a checkpoint is trusted only when this plugin wrote and can read its manifest.',
            }),
        ),
      )
    })

  /** Writes the checkpoint into the target root and proves every file matches the hash the park recorded. */
  const materialise = (options: { readonly name: string; readonly root: string; readonly epoch: string; readonly manifest: ScratchManifest }) =>
    Effect.gen(function* () {
      for (const file of options.manifest.files) {
        const source = path.join(checkpointOf(options.name, options.epoch), 'data', file.path)
        const content = yield* fs.readFile(source).pipe(
          Effect.mapError(
            () =>
              new ScratchBlocked({
                name: options.name,
                reason: 'manifest-mismatch',
                message: `the checkpoint no longer holds ${file.path}`,
                hint: 'Park the process again: a checkpoint whose files disappeared is not a checkpoint.',
              }),
          ),
        )
        const target = path.join(options.root, file.path)
        yield* stored(fs.makeDirectory(path.dirname(target), { recursive: true }))
        yield* stored(fs.writeFile(target, content))
        const written = yield* stored(fs.readFile(target))
        if ((yield* sha256(written)) !== file.sha256 || written.byteLength !== file.bytes)
          return yield* blocked(
            options.name,
            'manifest-mismatch',
            `${file.path} does not match the hash the park recorded`,
            `Check that ${options.root} is on a filesystem that keeps bytes and modes (not a case-folding or a network store), then restore again.`,
          )
      }

      return options.manifest.files.length
    })

  /** Waits until the readiness port accepts a TCP connection; a closed port is retried, never a fixed sleep. */
  const waitListening = (port: number, deadline: number): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const reachable = yield* Effect.scoped(
        Effect.gen(function* () {
          const socket = yield* NodeSocket.makeNet({ host: '127.0.0.1', port, openTimeout: 1_000 })
          yield* socket.reader
        }),
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      if (reachable) return true
      if ((yield* Clock.currentTimeMillis) >= deadline) return false
      yield* Effect.sleep(readinessPollMs)
      return yield* waitListening(port, deadline)
    })

  const declare = (input: ScratchDescriptor) =>
    Effect.gen(function* () {
      const record = yield* runtime.record(input.name)
      const declared = [...(input.data ?? []), ...(input.discard ?? [])]
      if (declared.length > maxPaths)
        return yield* blocked(
          input.name,
          'path-refused',
          `${input.name} declares ${declared.length} paths, more than ${maxPaths}`,
          'Name the folders the service actually owns; a declaration is not a backup of the workspace.',
        )
      for (const each of declared)
        if (resolvesInside(path, record.cwd, each) === undefined)
          return yield* blocked(
            input.name,
            'path-refused',
            `${each} is not a path inside ${record.cwd}`,
            'Declare the data as a path relative to the workspace, without `..` and without a leading `/`.',
          )
      const previous = yield* readEntry(input.name)
      const kept = Option.getOrUndefined(previous)
      const entry: ScratchEntry = {
        descriptor: input,
        base: record.cwd,
        epoch: kept?.epoch ?? null,
        generation: kept?.generation ?? 0,
        park: kept?.park ?? null,
        restore: kept?.restore ?? null,
      }
      yield* writeEntry(entry)

      return entry
    }).pipe(Effect.withSpan('scratch declare'))

  const park = (input: { readonly name: string; readonly epoch: string; readonly timeoutMs?: number | undefined }) =>
    Effect.gen(function* () {
      const entry = Option.getOrUndefined(yield* readEntry(input.name))
      if (entry === undefined)
        return yield* blocked(input.name, 'undeclared', `${input.name} declares no scratch, so nothing is known about what it holds`, declarationHint)
      if (entry.descriptor.kind === 'blocking')
        return yield* blocked(
          input.name,
          'not-restartable',
          `${input.name} is declared \`blocking\``,
          'Let it finish, or add a verified adapter for it: a `blocking` process is never stopped so that a move can claim progress.',
        )
      if (entry.park !== null && entry.park.epoch === input.epoch)
        return yield* stale(input.name, input.epoch, `${input.name} is already parked under the epoch ${input.epoch}`)
      // The group stops first: a snapshot of a directory a live process still writes is not a checkpoint.
      const stopped = yield* runtime.stop(input.name)
      const parkAt = yield* Clock.currentTimeMillis
      const saved = yield* writeCheckpoint({ entry, epoch: input.epoch, parkAt })
      const receipt = {
        name: input.name,
        epoch: input.epoch,
        generation: entry.generation + 1,
        kind: entry.descriptor.kind,
        stopped: stopped.status !== 'running',
        checkpoint: saved.directory,
        files: saved.files,
        bytes: saved.bytes,
        excluded: saved.excluded,
      }
      yield* writeEntry({ ...entry, epoch: input.epoch, generation: receipt.generation, park: receipt, restore: null })

      return receipt
    }).pipe(Effect.withSpan('scratch park'))

  /** Only the current park's epoch authorises a restore: a stale source naming yesterday's move stops before a write. */
  const authorised = (entry: ScratchEntry, epoch: string): Option.Option<ProcessesFailure> => {
    if (entry.park === null)
      return Option.some(
        blocked(
          entry.descriptor.name,
          'not-restartable',
          `${entry.descriptor.name} was never parked, so there is nothing to restore`,
          `Park it first (\`processes.scratchPark\` with the move epoch ${epoch}): a restore reads only a checkpoint this installation wrote.`,
        ),
      )
    if (entry.park.epoch !== epoch)
      return Option.some(stale(entry.descriptor.name, epoch, `${entry.descriptor.name} is parked under the epoch ${entry.park.epoch}, not ${epoch}`))
    return Option.none()
  }

  const restore = (input: { readonly name: string; readonly epoch: string; readonly root: string; readonly ports: Readonly<Record<string, number>> }) =>
    Effect.gen(function* () {
      const entry = Option.getOrUndefined(yield* readEntry(input.name))
      if (entry === undefined) return yield* blocked(input.name, 'undeclared', `${input.name} declares no scratch`, declarationHint)
      const refusal = authorised(entry, input.epoch)
      if (Option.isSome(refusal)) return yield* refusal.value
      if (entry.restore !== null) return yield* stale(input.name, input.epoch, `${input.name} was already restored under the epoch ${input.epoch}`)
      const descriptor = entry.descriptor
      if (descriptor.kind !== 'restartable')
        return yield* blocked(
          input.name,
          'not-restartable',
          `${input.name} is ${descriptor.kind}, so a move throws it away instead of restoring it`,
          declarationHint,
        )
      const recipe = descriptor.recipe
      if (recipe === undefined)
        return yield* blocked(
          input.name,
          'no-recipe',
          `${input.name} declares no recipe, so nothing may start it on another machine`,
          'Declare a recipe with the command the service runs (`processes.scratchDeclare`): a restore runs only what the descriptor names.',
        )
      const port = input.ports[recipe.readiness.port]
      if (port === undefined)
        return yield* blocked(
          input.name,
          'port-missing',
          `no port was allocated for ${recipe.readiness.port}, the port the recipe says it answers on`,
          `Pass the target's ports to the restore, one key per readiness port: \`{"${recipe.readiness.port}": <free port>}\`.`,
        )
      const manifest = yield* readManifest(input.name, input.epoch)
      yield* stored(fs.makeDirectory(input.root, { recursive: true }))
      const files = yield* materialise({ name: input.name, root: input.root, epoch: input.epoch, manifest })
      const started = yield* runtime
        .start({
          name: input.name,
          command: recipe.command,
          cwd: recipe.cwd === undefined ? input.root : path.join(input.root, recipe.cwd),
          env: { ...recipe.env, ...portEnvironment(input.ports) },
          ports: input.ports,
        })
        .pipe(
          Effect.catch(error =>
            Effect.fail(
              error._tag === 'ProcessStartFailed'
                ? new ScratchBlocked({ name: input.name, reason: 'start-failed', message: error.message, hint: error.hint })
                : error,
            ),
          ),
        )
      if (started.status !== 'running')
        return yield* blocked(
          input.name,
          'start-failed',
          `the recipe exited at once${started.exitCode === null ? '' : ` with code ${started.exitCode}`}`,
          'Run the recipe command by hand in the restored root and fix what it reports; a move never starts a shell the descriptor did not name.',
        )
      const withinMs = recipe.readiness.withinMs ?? 20_000
      const ready = yield* waitListening(port, (yield* Clock.currentTimeMillis) + withinMs)
      if (!ready) {
        // A half-started service is a leftover, not a moved one: stop it, and report the blocker instead of a move.
        yield* runtime.stop(input.name).pipe(Effect.ignore)
        return yield* blocked(
          input.name,
          'readiness-failed',
          `${input.name} never answered on 127.0.0.1:${port} within ${withinMs} ms after the restore`,
          `Read its log (\`notre processes logs ${input.name}\`) and fix the recipe or that port; nothing has been routed to it.`,
        )
      }
      const receipt = {
        name: input.name,
        epoch: input.epoch,
        generation: entry.generation,
        root: input.root,
        port,
        files,
        readyAt: yield* Clock.currentTimeMillis,
      }
      yield* writeEntry({ ...entry, restore: receipt })

      return receipt
    }).pipe(Effect.withSpan('scratch restore'))

  const list = (): Effect.Effect<ReadonlyArray<ScratchEntry>> =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(runtime.directory).pipe(Effect.orElseSucceed(() => false)))) return []
      const names = (yield* fs.readDirectory(runtime.directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])))
        .filter(entry => entry.endsWith('.json'))
        .sort()
      const entries = yield* Effect.forEach(names, name => readEntry(name.slice(0, -'.json'.length)), { concurrency: 1 })

      return entries.flatMap(entry => (Option.isSome(entry) ? [entry.value] : []))
    })

  const contributions: ReadonlyArray<Contribution> = [
    contribute(processesScratchDeclare).impl({ name: 'checkpoint', strength: 'default', run: declare }),
    contribute(processesScratchPark).impl({ name: 'checkpoint', strength: 'default', run: park }),
    contribute(processesScratchRestore).impl({ name: 'checkpoint', strength: 'default', run: restore }),
    contribute(processesScratchList).impl({ name: 'checkpoint', strength: 'default', run: list }),
  ]
  return contributions
})
