import { contribute } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, type Kernel } from '@notrecode/kernel/kernel-service'
import { type MessagePart, messagesList, messagesSend } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { makeResolver } from '@notrecode/tools-core/workspace'
import { InlineRefs } from '@notrecode/web-plugin/inline-refs'
import { Config, Effect, FileSystem, Option, Path, Result, Schema, Stream, Struct } from 'effect'
import { Base64 } from 'effect/encoding'
import { type Artifact, ArtifactNamedUnread, type ArtifactRejected, type ArtifactStorageFailure } from './contracts.ts'
import { imageSizeOf } from './image-size.ts'
import { sniffMediaType } from './sniff.ts'

/**
 * The pictures and videos an agent's message names, copied into the store as the message is posted (`messages.send`
 * `prepare`): `![](/tmp/shot.png)`, `[demo](clip.mp4)`, `file:///tmp/a.png`, a path in a code span. Each copy becomes an
 * `AttachmentRef` part whose `named` is the path as written, so the page draws the copy where the text names the path,
 * over the artifacts HTTP route, for a browser on any machine and after `/tmp` is cleaned. A path that cannot be copied
 * stays a path, and the reason is recorded beside it (`unshownKind`) so the page says why and what to do.
 *
 * Only a message an agent, an automation or a service posts is read (`copies`), from the thread's workspace, explicitly
 * configured `tools.readRoots`, the temp folders (`extraRoots`) and, with `anyFolder`, any folder the server's user reads;
 * a bare name sits under the folder the message names before it (`InlineRefs.placedMediaOf`), and `~/` is the home
 * folder. A hidden folder or file and any `.env` file stay closed. A person's message keeps the paths it names: the page
 * reads those through `fs.readImage`, under the same rules as a tool.
 */

/** Who may have the paths their message names copied: what runs on this server for someone, never a person or a peer. */
const copies = (kind: string) => kind === 'agent' || kind === 'automation' || kind === 'service'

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

/** A path outside every root that stays closed: a hidden folder or file anywhere along it, or a `.env` file. */
const hidden = (absolute: string) => absolute.split('/').some(segment => segment.startsWith('.'))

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

/** What a part says that may name a file: a text, a tool call's input, a tool's output. */
const searchedText = (part: MessagePart) => {
  if (part._tag === 'Text') return part.text
  if (part._tag === 'ToolCall') return JSON.stringify(part.input)
  if (part._tag === 'ToolResult') return JSON.stringify(part.output)
  return ''
}

const isShown = (mediaType: string) => (mediaType.startsWith('image/') && mediaType !== 'image/svg+xml') || mediaType.startsWith('video/')

export const namedMedia = Effect.fn('artifacts named media setup')(function* (options: {
  readonly maxBytes: number
  readonly maxPerMessage: number
  readonly extraRoots: ReadonlyArray<string>
  readonly anyFolder: boolean
  readonly store: Store
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolve = yield* makeResolver
  const home = yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  /** `~/shots/a.png` as the home folder's path; anything else as written. */
  const expand = (named: string) => (named.startsWith('~/') && Option.isSome(home) ? path.join(home.value, named.slice(2)) : named)

  const inside = (root: string, file: string) => {
    const relative = path.relative(root, file)
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : undefined
  }

  const isFile = (file: string) =>
    fs.stat(file).pipe(
      Effect.map(info => info.type === 'File'),
      Effect.orElseSucceed(() => false),
    )

  /**
   * The existing files the thread's tool calls, tool results and texts name by a path ending in `/<relative>`: where a
   * file the run wrote or read under a bare or shorter name really is. Newest 500 messages; each file once.
   */
  const mentionedAs = (relative: string, root: string | undefined, thread: string) =>
    Effect.gen(function* () {
      const page = yield* invoke(messagesList, { thread, order: 'desc', limit: 500 }).pipe(Effect.orElseSucceed(() => ({ messages: [] })))
      const ending = new RegExp(`(?<![\\w./~@+-])((?:~|[\\w./@+-]*)/${relative.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')})(?![\\w.-])`, 'gu')
      const written = new Set(
        page.messages.flatMap(message =>
          message.parts.flatMap(part => {
            return [...searchedText(part).replaceAll('\\n', '\n').matchAll(ending)].map(match => match[1] ?? '')
          }),
        ),
      )
      const files = yield* Effect.forEach([...written], each => {
        const absolute = expand(each)
        const file = path.isAbsolute(absolute) ? path.normalize(absolute) : root === undefined ? undefined : path.resolve(root, absolute)
        if (file === undefined) return Effect.succeed([])
        return Effect.flatMap(isFile(file), exists =>
          exists ? Effect.map(fs.realPath(file).pipe(Effect.orElseSucceed(() => file)), real => [real]) : Effect.succeed([]),
        )
      })

      return [...new Set(files.flat())]
    })

  /**
   * The file a named path really is, when the agent may have it copied; otherwise why not, in the reader's words. Read in
   * the thread's own scope: the poster's call (an MCP agent, a page) may name no thread, and `workspace.root` would then
   * answer the server's checkout.
   */
  const locate = (named: string, thread: string): Effect.Effect<{ readonly file: string } | { readonly refused: string }, never, Kernel> =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const inThread = withInvocation({ ...invocation, scope: { ...invocation.scope, thread } })
      const placed = expand(named)
      const resolved = yield* resolve(placed, 'read').pipe(inThread, Effect.option)
      if (Option.isSome(resolved) && (yield* isFile(resolved.value.absolute))) return { file: resolved.value.absolute }
      const root = yield* invoke(workspaceRoot, {}).pipe(
        Effect.map(answer => answer.root),
        Effect.orElseSucceed(() => undefined),
        inThread,
      )
      if (!path.isAbsolute(placed)) {
        const found = yield* mentionedAs(path.normalize(placed).replace(/^\.\//u, ''), root, thread).pipe(inThread)
        if (found.length > 1)
          return {
            refused: `${named} names ${found.length} files this thread wrote or read: ${found.map(file => (root === undefined ? file : (inside(root, file) ?? file))).join(', ')}. Name the one you mean by its path.`,
          }
        const only = found[0]
        if (only !== undefined) {
          const mentioned = yield* resolve(only, 'read').pipe(inThread, Effect.option)
          if (Option.isSome(mentioned)) return { file: mentioned.value.absolute }
          return yield* locate(only, thread)
        }
      }
      const absolute = path.isAbsolute(placed) ? path.normalize(placed) : root === undefined ? undefined : path.resolve(root, placed)
      if (absolute === undefined) return { refused: `${named} is relative and this thread has no workspace to read it in: name it by its absolute path.` }
      const real = yield* fs.realPath(absolute).pipe(Effect.option)
      if (Option.isNone(real)) return { refused: `${named} does not exist on the server: the agent named a file it did not write, or it was deleted since.` }
      for (const extra of options.extraRoots) {
        const realRoot = yield* fs.realPath(extra).pipe(Effect.option)
        if (Option.isNone(realRoot)) continue
        const relative = inside(realRoot.value, real.value)
        if (relative !== undefined && !closed(relative, path.basename(real.value))) return { file: real.value }
      }
      if (options.anyFolder && !hidden(real.value)) return { file: real.value }

      return {
        refused: `${named} is outside this thread's workspace and the folders pictures are copied from. Ask the agent to save it under the workspace or /tmp, or add its folder with \`notre config set artifacts.namedMedia.extraRoots\`.`,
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
          refused: `${named} is ${megabytes(Number(info.value.size))}, over the ${megabytes(options.maxBytes)} a message's pictures may copy: raise it with \`notre config set artifacts.namedMedia.maxBytes\`, or attach a smaller file.`,
        }
      const chunks = yield* fs.stream(file, { bytesToRead: options.maxBytes + 1 }).pipe(Stream.runCollect, Effect.option)

      if (Option.isNone(chunks)) return { refused: `${where} could not be read on the server: check it is readable by the user notrecode runs as.` }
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
  const copy = (named: string, placed: string, thread: string): Effect.Effect<Extract<MessagePart, { _tag: 'AttachmentRef' }> | Unshown, never, Kernel> =>
    Effect.gen(function* () {
      const located = yield* locate(placed, thread)
      if ('refused' in located) return { path: named, reason: located.refused }
      const loaded = yield* read(named, located.file)
      if ('refused' in loaded) return { path: named, reason: loaded.refused }
      const name = path.basename(located.file)
      const mediaType = sniffMediaType({ bytes: loaded.bytes, name })
      if (!isShown(mediaType)) return { path: named, reason: `${named} is not a picture or a video the page can show (it reads as ${mediaType}).` }
      return yield* options.store({ bytes: loaded.bytes, name, mediaType, thread }).pipe(
        Effect.map((artifact): Extract<MessagePart, { _tag: 'AttachmentRef' }> => {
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

  /**
   * One path a message already posted names, copied now (`artifacts.copyNamed`): a message posted before the copy ran,
   * or by a runtime that skipped it. Only a message whose author `copies`, and only a path it names.
   */
  const copyNamed = (input: { readonly thread: string; readonly seq: number; readonly named: string }) =>
    Effect.gen(function* () {
      const page = yield* invoke(messagesList, { thread: input.thread, cursor: input.seq + 1, order: 'desc', limit: 1 }).pipe(
        Effect.mapError(error =>
          error._tag === 'OperationDenied'
            ? new ArtifactNamedUnread({
                message: `message ${input.seq} could not be read: you are not a reader of thread ${input.thread}`,
                hint: 'Ask a member of the thread’s organization to add you, or to copy the picture.',
              })
            : new ArtifactNamedUnread({ message: `message ${input.seq} could not be read: ${error.message}`, hint: 'Open the thread again.' }),
        ),
      )
      const message = page.messages.find(each => each.seq === input.seq)
      if (message === undefined)
        return yield* new ArtifactNamedUnread({ message: `${input.thread} has no message ${input.seq}`, hint: 'Open the thread again.' })
      if (!copies(message.author.kind))
        return yield* new ArtifactNamedUnread({
          message: `${input.named} is named by a ${message.author.kind}'s message, and only pictures an agent names are copied`,
          hint: 'Attach the picture to a message instead.',
        })
      const placed = message.parts.flatMap(part => (part._tag === 'Text' ? InlineRefs.placedMediaOf(part.text) : [])).find(each => each.named === input.named)
      if (placed === undefined)
        return yield* new ArtifactNamedUnread({
          message: `message ${input.seq} does not name ${input.named}`,
          hint: 'Open the picture from the message that names it.',
        })
      const copied = yield* copy(placed.named, placed.path, input.thread)
      if (!('_tag' in copied))
        return yield* new ArtifactNamedUnread({ message: copied.reason, hint: 'Ask the agent to attach the picture with artifacts.put.' })

      return { uri: copied.uri, mediaType: copied.mediaType, name: copied.name ?? placed.named, size: copied.size ?? 0 }
    }).pipe(Effect.withSpan('artifacts copy named', { attributes: { 'thread.id': input.thread, 'message.seq': input.seq } }))

  const prepare = contribute(messagesSend).prepare({
    name: 'copy-named-media',
    map: original =>
      Effect.gen(function* () {
        if (!copies((yield* CurrentInvocation).participant.kind)) return original
        const toolParts = yield* withToolImages(original.parts, original.thread)
        const input = Struct.evolve(original, { parts: () => toolParts })
        const already = new Set(input.parts.flatMap(part => (part._tag === 'AttachmentRef' && part.named !== undefined ? [part.named] : [])))
        const placed = new Map(
          input.parts.flatMap(part => (part._tag === 'Text' ? InlineRefs.placedMediaOf(part.text) : [])).map(each => [each.named, each.path] as const),
        )
        const named = [...placed.keys()].filter(each => !already.has(each))
        if (named.length === 0) return input
        // Four at a time (two names for the same bytes are one artifact, its row inserted once). The span only where there is
        // work: a message that names no file pays for one regex pass and nothing else.
        const results = yield* Effect.forEach(named.slice(0, options.maxPerMessage), each => copy(each, placed.get(each) ?? each, input.thread), {
          concurrency: 4,
        }).pipe(
          Effect.tap(done => Effect.annotateCurrentSpan({ 'media.named': named.length, 'media.copied': done.filter(result => '_tag' in result).length })),
          Effect.withSpan('artifacts copy named media'),
        )

        const parts = results.flatMap(result => ('_tag' in result ? [result] : []))
        const unshown: ReadonlyArray<Unshown> = [
          ...results.flatMap(result => ('_tag' in result ? [] : [result])),
          ...named.slice(options.maxPerMessage).map(each => ({
            path: each,
            reason: `${each} was not copied: one message copies ${options.maxPerMessage} pictures at most. Raise it with \`notre config set artifacts.namedMedia.maxPerMessage\`.`,
          })),
        ]
        const unshownPart: ReadonlyArray<MessagePart> =
          unshown.length === 0
            ? []
            : [{ _tag: 'Extension', kind: unshownKind, data: { items: unshown.map(item => ({ path: item.path, reason: item.reason })) } }]
        return Struct.evolve(input, { parts: before => [...before, ...parts, ...unshownPart] })
      }),
  })

  return { prepare, copyNamed }
})
