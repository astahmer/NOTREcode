import { contribute, CurrentInvocation, invoke, type InvokeError, type Kernel } from '@maocode/kernel'
import { type MessagePart, messagesSend } from '@maocode/threads/contracts'
import { workspaceRoot } from '@maocode/tools-core/contracts'
import { makeResolver } from '@maocode/tools-core/workspace'
import { InlineRefs } from '@maocode/web-plugin/inline-refs'
import { Effect, FileSystem, Option, Path, Result, Schema, Stream, Struct } from 'effect'
import { Base64 } from 'effect/encoding'
import type { Artifact, ArtifactRejected, ArtifactStorageFailure } from './contracts.ts'
import { imageSizeOf } from './image-size.ts'
import { sniffMediaType } from './sniff.ts'

/**
 * The pictures and videos an agent's message names, copied into the store as the message is posted (`messages.send`
 * `prepare`): `![](/tmp/shot.png)`, `[demo](clip.mp4)`, `file:///tmp/a.png`, a path in a code span. Each copy becomes an
 * `AttachmentRef` part whose `named` is the path as written, so the page draws the copy where the text names the path,
 * over the artifacts HTTP route, for a browser on any machine and after `/tmp` is cleaned. A path that cannot be copied
 * stays a path, and the reason is recorded beside it (`unshownKind`) so the page says why and what to do.
 *
 * Only an agent's message is read: the agent named the file and its file tools could already read it, so the folders
 * are the ones those tools reach (the thread's workspace and `tools.readRoots`, home by default) plus the temp folders
 * (`extraRoots`), and a hidden folder at the top of one and any `.env` file stay closed. A person's message keeps the
 * paths it names: the page reads those through `fs.readImage`, under the same rules as a tool.
 */

/** The `Extension` part kind that lists the named paths left uncopied, each with why and the next step. */
export const unshownKind = 'artifacts.unshown-media'

export interface Unshown {
  readonly path: string
  readonly reason: string
}

type Store = (input: {
  readonly bytes: Uint8Array
  readonly name: string
  readonly mediaType: string
  readonly thread: string
}) => Effect.Effect<Artifact, ArtifactRejected | ArtifactStorageFailure | InvokeError, Kernel>

const MiB = 1024 * 1024
const megabytes = (bytes: number) => `${Math.ceil((bytes / MiB) * 10) / 10} MB`

/** A path under an extra root that stays closed: a hidden folder or file at its top, or a `.env` file anywhere. */
const closed = (relative: string, basename: string) => relative.startsWith('.') || /^\.env(?:\..*)?$/u.test(basename)

/**
 * An image block a tool answered with, as bytes: Claude Code's (Anthropic's) `{ type: 'image', source: { type: 'base64',
 * media_type, data } }` and MCP's `{ type: 'image', data, mimeType }`.
 */
const InlineImage = Schema.Union([
  Schema.Struct({ type: Schema.Literal('image'), source: Schema.Struct({ type: Schema.Literal('base64'), media_type: Schema.String, data: Schema.String }) }),
  Schema.Struct({ type: Schema.Literal('image'), data: Schema.String, mimeType: Schema.String }),
])
const decodeInlineImage = (value: Schema.Json) =>
  Option.map(Schema.decodeUnknownOption(InlineImage)(value), block =>
    'source' in block ? { data: block.source.data, mediaType: block.source.media_type } : { data: block.data, mediaType: block.mimeType },
  )

const isRecord = (value: Schema.Json): value is { readonly [key: string]: Schema.Json } => typeof value === 'object' && value !== null && !Array.isArray(value)

const isShown = (mediaType: string) => (mediaType.startsWith('image/') && mediaType !== 'image/svg+xml') || mediaType.startsWith('video/')

export const namedMedia = Effect.fn('artifacts named media setup')(function* (options: {
  readonly maxBytes: number
  readonly maxPerMessage: number
  readonly extraRoots: ReadonlyArray<string>
  readonly store: Store
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolve = yield* makeResolver

  const inside = (root: string, file: string) => {
    const relative = path.relative(root, file)
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : undefined
  }

  /** The file a named path really is, when the agent may have it copied; otherwise why not, in the reader's words. */
  const locate = (named: string): Effect.Effect<{ readonly file: string } | { readonly refused: string }, never, Kernel> =>
    Effect.gen(function* () {
      const resolved = yield* resolve(named, 'read').pipe(Effect.option)
      if (Option.isSome(resolved)) return { file: resolved.value.absolute }
      const root = yield* invoke(workspaceRoot, {}).pipe(
        Effect.map(answer => answer.root),
        Effect.orElseSucceed(() => undefined),
      )
      const absolute = path.isAbsolute(named) ? path.normalize(named) : root === undefined ? undefined : path.resolve(root, named)
      if (absolute === undefined) return { refused: `${named} is relative and this thread has no workspace to read it in: name it by its absolute path.` }
      const real = yield* fs.realPath(absolute).pipe(Effect.option)
      if (Option.isNone(real)) return { refused: `${named} does not exist on the server: the agent named a file it did not write, or it was deleted since.` }
      for (const extra of options.extraRoots) {
        const realRoot = yield* fs.realPath(extra).pipe(Effect.option)
        if (Option.isNone(realRoot)) continue
        const relative = inside(realRoot.value, real.value)
        if (relative !== undefined && !closed(relative, path.basename(real.value))) return { file: real.value }
      }
      return {
        refused: `${named} is outside this thread's workspace and the folders pictures are copied from. Ask the agent to save it under the workspace or /tmp, or add its folder with \`mao config set artifacts.namedMedia.extraRoots\`.`,
      }
    })

  /** The bytes of one located file, bounded by the copy limit before anything is read. */
  const read = (named: string, file: string) =>
    Effect.gen(function* () {
      const where = file === named ? named : `${named} (${file})`
      const info = yield* fs.stat(file).pipe(Effect.option)
      if (Option.isNone(info)) return { refused: `${where} does not exist on the server: the agent named a file it did not write, or it was deleted since.` }
      if (info.value.type !== 'File') return { refused: `${named} is a ${info.value.type.toLowerCase()}, not a file.` }
      if (Number(info.value.size) > options.maxBytes)
        return {
          refused: `${named} is ${megabytes(Number(info.value.size))}, over the ${megabytes(options.maxBytes)} a message's pictures may copy: raise it with \`mao config set artifacts.namedMedia.maxBytes\`, or attach a smaller file.`,
        }
      const chunks = yield* fs.stream(file, { bytesToRead: options.maxBytes + 1 }).pipe(Stream.runCollect, Effect.option)
      if (Option.isNone(chunks)) return { refused: `${where} could not be read on the server: check it is readable by the user maocode runs as.` }
      const bytes = new Uint8Array(chunks.value.reduce((total, chunk) => total + chunk.length, 0))
      let offset = 0
      for (const chunk of chunks.value) {
        bytes.set(chunk, offset)
        offset += chunk.length
      }
      if (bytes.length > options.maxBytes)
        return { refused: `${named} grew past ${megabytes(options.maxBytes)} while it was read: attach it again once written.` }
      return { bytes }
    })

  /** One named path: its copy as a part, or why it stays a path. */
  const copy = (named: string, thread: string): Effect.Effect<MessagePart | Unshown, never, Kernel> =>
    Effect.gen(function* () {
      const located = yield* locate(named)
      if ('refused' in located) return { path: named, reason: located.refused }
      const loaded = yield* read(named, located.file)
      if ('refused' in loaded) return { path: named, reason: loaded.refused }
      const name = path.basename(located.file)
      const mediaType = sniffMediaType({ bytes: loaded.bytes, name })
      if (!isShown(mediaType)) return { path: named, reason: `${named} is not a picture or a video the page can show (it reads as ${mediaType}).` }
      return yield* options.store({ bytes: loaded.bytes, name, mediaType, thread }).pipe(
        Effect.map((artifact): MessagePart => {
          // A picture's pixel size rides with it, so a page reserves its box before the bytes arrive.
          const pixels = imageSizeOf(loaded.bytes)
          return pixels === undefined
            ? { _tag: 'AttachmentRef', uri: artifact.uri, mediaType: artifact.mediaType, name, size: artifact.size, named }
            : {
                _tag: 'AttachmentRef',
                uri: artifact.uri,
                mediaType: artifact.mediaType,
                name,
                size: artifact.size,
                named,
                width: pixels.width,
                height: pixels.height,
              }
        }),
        Effect.catch(error =>
          Effect.succeed({
            path: named,
            reason: `${named} could not be stored: ${error.message}. ${'hint' in error ? error.hint : 'Retry, or check the server log.'}`,
          }),
        ),
      )
    })

  /**
   * A tool result with each inline image stored and replaced by `{ type: 'image', uri, mediaType, size }`: the page
   * draws it over HTTP when the row opens, and the thread keeps a reference instead of megabytes of base64. An image
   * that cannot be stored stays as it came.
   */
  const storeToolImages = (output: Schema.Json, thread: string, depth = 0): Effect.Effect<Schema.Json, never, Kernel> =>
    Effect.gen(function* () {
      if (depth > 6 || typeof output !== 'object' || output === null) return output
      if (!isRecord(output)) return yield* Effect.forEach(output, item => storeToolImages(item, thread, depth + 1))
      const decoded = decodeInlineImage(output)
      if (Option.isNone(decoded)) {
        const entries = yield* Effect.forEach(Object.entries(output), ([key, value]) =>
          Effect.map(storeToolImages(value, thread, depth + 1), (next): readonly [string, Schema.Json] => [key, next]),
        )
        return Object.fromEntries(entries)
      }
      const image = decoded.value
      if (Math.floor((image.data.length * 3) / 4) > options.maxBytes) return output
      const bytes = Base64.decode(image.data.replace(/\s+/gu, ''))
      if (Result.isFailure(bytes)) return output
      const mediaType = sniffMediaType({ bytes: bytes.success, declared: image.mediaType })
      if (!isShown(mediaType)) return output
      return yield* options.store({ bytes: bytes.success, name: `image.${mediaType.split('/')[1] ?? 'bin'}`, mediaType, thread }).pipe(
        Effect.map((artifact): Schema.Json => {
          const pixels = imageSizeOf(bytes.success)
          return pixels === undefined
            ? { type: 'image', uri: artifact.uri, mediaType: artifact.mediaType, size: artifact.size }
            : { type: 'image', uri: artifact.uri, mediaType: artifact.mediaType, size: artifact.size, width: pixels.width, height: pixels.height }
        }),
        Effect.orElseSucceed(() => output),
      )
    })

  /** Only a result that holds an image block is walked: the common one costs a substring test. */
  const withToolImages = (parts: ReadonlyArray<MessagePart>, thread: string) =>
    parts.some(part => part._tag === 'ToolResult' && JSON.stringify(part.output).includes('"type":"image"'))
      ? Effect.forEach(parts, part =>
          part._tag === 'ToolResult'
            ? Effect.map(storeToolImages(part.output, thread), (output): MessagePart => ({
                _tag: 'ToolResult',
                callId: part.callId,
                output,
                isError: part.isError,
              }))
            : Effect.succeed(part),
        ).pipe(Effect.withSpan('artifacts store tool images'))
      : Effect.succeed(parts)

  return contribute(messagesSend).prepare({
    name: 'copy-named-media',
    map: original =>
      Effect.gen(function* () {
        if ((yield* CurrentInvocation).participant.kind !== 'agent') return original
        const toolParts = yield* withToolImages(original.parts, original.thread)
        const input = Struct.evolve(original, { parts: () => toolParts })
        const already = new Set(input.parts.flatMap(part => (part._tag === 'AttachmentRef' && part.named !== undefined ? [part.named] : [])))
        const named = [
          ...new Set(input.parts.flatMap(part => (part._tag === 'Text' ? InlineRefs.localMediaOf(part.text) : [])).filter(each => !already.has(each))),
        ]
        if (named.length === 0) return input
        // Four at a time (two names for the same bytes are one artifact, its row inserted once). The span only where there is
        // work: a message that names no file pays for one regex pass and nothing else.
        const results = yield* Effect.forEach(named.slice(0, options.maxPerMessage), each => copy(each, input.thread), { concurrency: 4 }).pipe(
          Effect.tap(done => Effect.annotateCurrentSpan({ 'media.named': named.length, 'media.copied': done.filter(result => '_tag' in result).length })),
          Effect.withSpan('artifacts copy named media'),
        )
        const parts = results.flatMap(result => ('_tag' in result ? [result] : []))
        const unshown: ReadonlyArray<Unshown> = [
          ...results.flatMap(result => ('_tag' in result ? [] : [result])),
          ...named.slice(options.maxPerMessage).map(each => ({
            path: each,
            reason: `${each} was not copied: one message copies ${options.maxPerMessage} pictures at most. Raise it with \`mao config set artifacts.namedMedia.maxPerMessage\`.`,
          })),
        ]
        const unshownPart: ReadonlyArray<MessagePart> =
          unshown.length === 0
            ? []
            : [{ _tag: 'Extension', kind: unshownKind, data: { items: unshown.map(item => ({ path: item.path, reason: item.reason })) } }]
        return Struct.evolve(input, { parts: before => [...before, ...parts, ...unshownPart] })
      }),
  })
})
