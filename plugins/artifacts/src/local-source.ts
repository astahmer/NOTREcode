import { CurrentInvocation, localParticipant, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { FsFailure, orNoFolder } from '@notrecode/tools-core/contracts'
import { makeResolver } from '@notrecode/tools-core/workspace'
import { Context, Effect, FileSystem, Path, type PlatformError, Stream } from 'effect'
import { type Artifact, ArtifactRejected } from './contracts.ts'

/** A file read from this machine. */
export interface LocalFile {
  readonly bytes: Uint8Array
  readonly name: string
  /** Where the bytes really are once links are followed: what a check on the path reads, never what a caller is shown. */
  readonly real: string
}

export class ArtifactLocalSource extends Context.Service<
  ArtifactLocalSource,
  {
    readonly read: (input: { readonly path: string; readonly maxBytes: number }) => Effect.Effect<LocalFile, ArtifactRejected, Kernel>
  }
>()('notrecode/artifacts/ArtifactLocalSource') {}

export const makeLocalSource = Effect.fn('local source make')(function* (options: {
  readonly baseDir: string | undefined
  readonly localParticipant: Participant | undefined
  readonly allowRemotePaths: boolean
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolveInWorkspace = yield* makeResolver

  const local = options.localParticipant ?? localParticipant
  const read = Effect.fn('artifacts read local source')(function* (input: { readonly path: string; readonly maxBytes: number }) {
    const caller = (yield* CurrentInvocation).participant
    const isLocal = caller.id === local.id && caller.kind === local.kind
    let file: string
    if (isLocal) file = options.baseDir === undefined ? path.resolve(input.path) : path.resolve(options.baseDir, input.path)
    else if (caller.kind === 'agent' || options.allowRemotePaths)
      file = yield* resolveInWorkspace(input.path, 'read').pipe(
        Effect.map(resolved => resolved.absolute),
        Effect.mapError(error =>
          error._tag === 'PathOutsideWorkspace'
            ? new ArtifactRejected({
                reason: 'blocked-path',
                message: `${input.path} is outside the workspace ${error.root} and its read roots`,
                hint: error.hint,
              })
            : new ArtifactRejected({
                reason: 'blocked-path',
                message: `the workspace of this agent could not be resolved (${error._tag})`,
                hint: 'Enable the tools-core plugin (it serves workspace.root), or send the file as base64 or text.',
              }),
        ),
        orNoFolder(() =>
          Effect.fail(
            new ArtifactRejected({
              reason: 'blocked-path',
              message: 'This thread has no folder to read the file from.',
              hint: 'Choose a folder for this thread, or send the file as text with a name.',
            }),
          ),
        ),
      )
    else
      return yield* new ArtifactRejected({
        reason: 'blocked-path',
        message: `${caller.kind} caller ${caller.id} may not read files on this machine by path`,
        hint: 'Send the file as base64 or text instead, or set plugins.builtin.artifacts.config.allowRemotePaths to true to let remote callers attach local files.',
      })
    const unreadable = (detail: string) =>
      new ArtifactRejected({ reason: 'unreadable', message: `${file} could not be read: ${detail}`, hint: 'Check the path exists and is a readable file.' })
    const info = yield* fs.stat(file).pipe(Effect.mapError(error => unreadable(error.message)))
    if (info.type !== 'File') return yield* unreadable(`it is a ${info.type.toLowerCase()}, not a file`)
    if (Number(info.size) > input.maxBytes)
      return yield* new ArtifactRejected({
        reason: 'too-large',
        message: `the file is ${info.size} bytes, over the ${input.maxBytes}-byte limit`,
        hint: 'Attach a smaller file, or raise plugins.builtin.artifacts.config.maxBytes.',
      })
    const chunks = yield* fs.stream(file, { bytesToRead: input.maxBytes + 1 }).pipe(
      Stream.runCollect,
      Effect.mapError(error => unreadable(error.message)),
    )
    const size = chunks.reduce((total, chunk) => total + chunk.length, 0)
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    if (bytes.length > input.maxBytes)
      return yield* new ArtifactRejected({
        reason: 'too-large',
        message: `the file is ${bytes.length} bytes, over the ${input.maxBytes}-byte limit`,
        hint: 'Attach a smaller file, or raise plugins.builtin.artifacts.config.maxBytes.',
      })

    const real = yield* fs.realPath(file).pipe(Effect.mapError(error => unreadable(error.message)))

    return { bytes, name: path.basename(file), real }
  })
  return ArtifactLocalSource.of({ read })
})

/** The workspace-relative file an uploaded attachment takes: `<hash prefix>-<safe name>`, under the uploads folder. */
const uploadRelativePath = (artifactId: string, name: string | null): string => {
  const digest = artifactId.startsWith('sha256:') ? artifactId.slice('sha256:'.length) : artifactId
  const base = (name ?? '').split(/[\\/]/u).at(-1) ?? ''
  const cleaned = base
    .replace(/^\.+/u, '')
    .replace(/[^A-Za-z0-9._-]/gu, '_')
    .slice(0, 120)
  return `.notrecode/uploads/${digest.slice(0, 16)}-${cleaned === '' ? 'upload' : cleaned}`
}

const failure =
  (target: string) =>
  (error: PlatformError.PlatformError): FsFailure =>
    new FsFailure({
      path: target,
      message: error.message,
      hint: 'Check that the thread workspace is writable, then attach or open the file again.',
    })

/**
 * Writes a stored attachment into the calling thread's workspace so shell and file tools reach the same bytes the model
 * was given. Paths go through tools-core's resolver, so the file lands under the thread's workspace root (never the
 * server's cwd) and its folder carries its own `.gitignore`.
 */
export const makeUploads = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolve = yield* makeResolver

  const materialize = Effect.fn('upload materialize')(function* (input: {
    readonly artifact: Artifact
    readonly name: string | null
    readonly bytes: Uint8Array
  }) {
    const relative = uploadRelativePath(input.artifact.id, input.name)
    const target = yield* resolve(relative, 'write')
    const directory = path.dirname(target.absolute)
    yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(failure(target.relative)))
    const ignore = path.join(directory, '.gitignore')
    const hasIgnore = yield* fs.exists(ignore).pipe(Effect.mapError(failure(target.relative)))
    if (!hasIgnore) yield* fs.writeFileString(ignore, '*\n').pipe(Effect.mapError(failure(target.relative)))
    yield* fs.writeFile(target.absolute, input.bytes).pipe(Effect.mapError(failure(target.relative)))

    return { path: target.relative, bytes: input.bytes.length }
  })

  return { materialize }
})
