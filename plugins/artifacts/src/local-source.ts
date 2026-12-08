import { CurrentInvocation, Kernel, localParticipant, type Participant } from '@maocode/kernel'
import { makeResolver } from '@maocode/tools-core/workspace'
import { Context, Effect, FileSystem, Path, Stream } from 'effect'
import { ArtifactRejected } from './contracts.ts'

export class ArtifactLocalSource extends Context.Service<
  ArtifactLocalSource,
  {
    readonly read: (input: {
      readonly path: string
      readonly maxBytes: number
    }) => Effect.Effect<{ readonly bytes: Uint8Array; readonly name: string }, ArtifactRejected, Kernel>
  }
>()('maocode/artifacts/ArtifactLocalSource') {}

export const makeLocalSource = (options: {
  readonly baseDir: string | undefined
  readonly localParticipant: Participant | undefined
  readonly allowRemotePaths: boolean
}) =>
  Effect.gen(function* () {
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
      return { bytes, name: path.basename(file) }
    })
    return ArtifactLocalSource.of({ read })
  })
