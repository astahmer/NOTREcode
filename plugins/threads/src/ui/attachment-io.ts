import { HtmlFiles } from '@effect/ui/html'
import type { MessagePart } from '@notrecode/threads/contracts'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Schema } from 'effect'
import { Intent, type KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { attachmentReads } from '@notrecode/web-plugin/attachment-reads'
import { attachmentLimit } from './attachment-limit.ts'
import type { Pending } from './attachments.ts'
import { EarlyUploads, partChars, sendParts, wire, wireBytes } from './early-uploads.ts'

/**
 * Loaded on first use (reading a picked, dropped or pasted file, or a thumbnail to draw), so the shell's chunk carries
 * neither the file reader nor this operation's schema. Picking itself is `HtmlFiles.pick`, a Command of the thread view.
 */

const nameOf = (file: globalThis.File) => (file.name === '' ? 'pasted' : file.name)

/** A stored attachment's part: the only part `uploadAttachments` answers (`messages.send`, `agent.queue.add`). */
type AttachmentRefPart = Extract<MessagePart, { readonly _tag: 'AttachmentRef' }>

/**
 * Reads files into pending attachments; files over the limit are reported by name instead, and so is each one whose read
 * fails: a dropped folder arrives as a `File` with no bytes behind it, and the files dropped with it still attach. The
 * bytes of each file start for the server at once (`EarlyUploads`).
 */
export const readFiles = Effect.fn('files read')(function* (client: KernelClient['Service'], files: ReadonlyArray<globalThis.File>) {
  const limit = yield* attachmentLimit(
    client,
    files.map(file => file.size),
  )
  const fitting = files.filter(file => file.size <= limit)
  const tooLarge = files.filter(file => file.size > limit).map(file => file.name)
  const read = yield* Effect.forEach(fitting, file =>
    HtmlFiles.readAsDataUrl(file).pipe(
      Effect.match({
        onFailure: () => ({ _tag: 'Unreadable' as const, name: nameOf(file) }),
        onSuccess: dataUrl => ({
          _tag: 'Read' as const,
          source: file,
          item: { name: nameOf(file), mediaType: file.type === '' ? 'application/octet-stream' : file.type, size: file.size, dataUrl },
        }),
      }),
    ),
  )

  const items = yield* Effect.forEach(
    read.flatMap(entry => (entry._tag === 'Read' ? [entry.item] : [])),
    item => Effect.map(EarlyUploads.start(client, item), upload => (upload === undefined ? item : { ...item, upload })),
  )

  return {
    items,
    sources: read.flatMap(entry => (entry._tag === 'Read' ? [entry.source] : [])),
    tooLarge,
    limit,
    unreadable: read.flatMap(entry => (entry._tag === 'Unreadable' ? [entry.name] : [])),
  }
})

/**
 * Where the page draws one picture or video from, through the same operations agents and the CLI use: an `artifact:` uri
 * (a sent attachment, a copy of a file an agent's message names) is its read handle's HTTP address on the server that
 * stores it (`viewer.artifactBase`), so the browser fetches and caches the bytes like any image, from any machine; only a
 * page with no HTTP route to the server (the relay) gets the bytes as data, as the server's small thumbnail or whole. A
 * path a message names is read through `fs.readImage` in the thread's workspace, which refuses one outside it. Either way
 * `thumbnail` is the server's smaller copy of a large picture and `full` the file itself.
 */
/** A picture a message names by path that this page may not have read for it: why, and what to do instead. */
class PathImageUnread extends Schema.TaggedError<PathImageUnread>()('PathImageUnread', { message: Schema.String, hint: Schema.String }) {}

/**
 * The page reads a named path through `fs.readImage`, which a server without its file tools (one started with no project
 * folder) does not serve; the transport refuses an operation it lacks in the same words as one it does not expose, so
 * the generic "ask the owner to expose it" sent people after the wrong fix. A refusal by the transport becomes the cause
 * and the two ways out; any other failure (outside the read roots, missing) keeps its own words.
 */
export const pathReadFailure = <E>(error: E, path: string): E | PathImageUnread =>
  typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'OperationDenied' && 'by' in error && error.by === 'transport'
    ? new PathImageUnread({
        message: `${path}: this server does not read files for this page (its file tools are off, or not open to this page)`,
        hint: 'start the server in the thread’s project folder so its file tools load, or ask the agent to show the picture (an agent’s pictures are copied for every page)',
      })
    : error

/** The expiry a read handle's address carries: `?token=<expiresAt>.<signature>` (`artifacts` handles); null for any other. */
const handleExpiry = (src: string): number | null => {
  const token = /[?&]token=([^&#]+)/u.exec(src)?.[1]
  const at = token === undefined ? Number.NaN : Number(decodeURIComponent(token).split('.')[0])
  return Number.isFinite(at) ? at : null
}

/** Whether a drawn picture's address is a read handle past its expiry, which a fresh `artifacts.get` replaces. */
export class ImageHandles {
  static readonly expired = (input: { readonly src: string; readonly now: number }) => {
    const at = handleExpiry(input.src)
    return at !== null && at <= input.now
  }
}

/**
 * Each stored picture's address as this page first read it. An artifact id is the digest of its bytes, so the address
 * the browser has already fetched stays the right one after its handle expires: a thread opened again, or the whole
 * picture after its preview, asks the server for nothing it has answered. `fresh` replaces one the browser had dropped.
 */
const addresses = new Map<string, string>()

/**
 * The browser fetches a picture the reader is likely to look at next; ends once it has. `low` goes behind everything the
 * page draws now, `high` (the ones beside the open picture) before the previews of the gallery's strip.
 */
export const fetchAhead = (src: string, priority: 'high' | 'low') =>
  Effect.callback<void>(resume => {
    const image = new Image()
    const settled = () => resume(Effect.void)
    image.addEventListener('load', settled, { once: true })
    image.addEventListener('error', settled, { once: true })
    image.fetchPriority = priority
    image.src = src
  })

export const loadImage = Effect.fn('image load')(function* (
  client: KernelClient['Service'],
  input: {
    readonly uri: string
    readonly threadId: string
    readonly size: 'thumbnail' | 'full'
    readonly seq?: number
    /** The address read before no longer answers: read another. */
    readonly fresh?: boolean
  },
): Effect.fn.Return<string, unknown> {
  if (input.uri.startsWith('artifact:')) {
    const id = input.uri.slice('artifact:'.length)
    const base = viewer.artifactBase
    if (base !== null) {
      const key = `${base}|${id}`
      const known = input.fresh === true ? undefined : addresses.get(key)
      const address = known ?? `${base}${(yield* attachmentReads.of().get(client, { id })).handle.path}`
      addresses.set(key, address)
      return input.size === 'thumbnail' ? `${address}&size=preview` : address
    }
    const found = yield* attachmentReads.of().get(client, { id, include: input.size === 'thumbnail' ? 'thumbnail' : 'base64' })
    return found.base64 === null ? '' : `data:${found.thumbnail?.mediaType ?? found.artifact.mediaType};base64,${found.base64}`
  }
  const read = attachmentReads
    .of()
    .readImage(client, {
      path: input.uri,
      ...(input.threadId === '' ? {} : { thread: input.threadId }),
      ...(input.size === 'thumbnail' ? { size: 'preview' as const } : {}),
    })
    .pipe(
      Effect.map(image => `data:${image.mediaType};base64,${image.base64}`),
      Effect.mapError(error => pathReadFailure(error, input.uri)),
    )
  // A path an agent's message names outside this workspace (a bare name under the folder it named, `~/shots/a.png`), in a
  // message posted before its pictures were copied: the server copies it now, and the page draws the copy.
  const seq = input.seq
  if (seq === undefined || input.threadId === '') return yield* read
  return yield* read.pipe(
    Effect.catch(() =>
      attachmentReads
        .of()
        .copyNamed(client, { thread: input.threadId, seq, named: input.uri })
        .pipe(Effect.flatMap(stored => loadImage(client, { uri: stored.uri, threadId: input.threadId, size: input.size }))),
    ),
  )
})

/** The paths of `paths` a read would refuse, each with the refusal said as the hover card says it, in one call. */
export const checkImages = Effect.fn('images check')(function* (
  client: KernelClient['Service'],
  input: { readonly paths: ReadonlyArray<string>; readonly threadId: string },
) {
  const checked = yield* attachmentReads
    .of()
    .checkImages(client, input.threadId === '' ? { paths: input.paths } : { paths: input.paths, thread: input.threadId })

  return checked.images.flatMap(image => (image.problem === null ? [] : [{ uri: image.path, reason: explainError(image.problem).said }]))
})

/** What `artifacts.put` accepts as a media type; a browser may name a type with parameters, or none. */
const plainMediaType = /^[\w.+-]+\/[\w.+-]+$/u

/** The server let go of an upload it held: it restarted, or the page slept past the two minutes an upload waits. */
const isForgotten = (error: unknown) =>
  typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'ArtifactRejected' && 'reason' in error && error.reason === 'invalid-source'

/**
 * Stores each pending file, pinned to the thread like `messages.send` attachments, and returns the parts that reference
 * them. A file whose bytes went ahead while the message was written (`EarlyUploads`) takes one small request; any other
 * goes now, in its own request or in parts when it is large, so no frame grows with the files, whatever their size. Files
 * go side by side, so nine pictures take about as long as the slowest and not the sum, while the bytes on the wire at once
 * stay within one part's (`partBytes`). The files the server already holds are stored first: that frees the room a large
 * one needs.
 */
export const uploadAttachments = Effect.fn('attachments upload')(function* (
  client: KernelClient['Service'],
  input: { readonly threadId: string; readonly files: ReadonlyArray<Pending>; readonly correlationId: string },
) {
  const options = input.correlationId === '' ? undefined : { correlationId: input.correlationId }
  const kept = { thread: input.threadId, pinned: true }
  const storeUpload = (file: Pending, upload: string) => {
    const mediaType = file.mediaType.split(';')[0] ?? ''
    const named = { ...kept, name: file.name, ...(plainMediaType.test(mediaType) ? { mediaType } : {}) }
    return attachmentReads.of().put(client, { ...named, upload }, options)
  }
  const storeHeld = Effect.fnUntraced(function* (file: Pending) {
    if (file.upload === undefined || !(yield* EarlyUploads.take(file.upload))) return undefined
    return yield* storeUpload(file, file.upload).pipe(Effect.catchIf(isForgotten, () => Effect.succeed(undefined)))
  })
  const storeWhole = Effect.fnUntraced(function* (file: Pending) {
    const base64 = file.dataUrl.slice(file.dataUrl.indexOf(',') + 1)
    if (base64.length <= partChars)
      return yield* wire.withPermits(wireBytes(base64.length))(attachmentReads.of().put(client, { ...kept, name: file.name, base64: file.dataUrl }, options))
    const upload = Intent.fresh()
    yield* sendParts(client, { upload, base64, options })
    return yield* storeUpload(file, upload)
  })
  const early = yield* Effect.forEach(input.files, storeHeld, { concurrency: 'unbounded' })
  return yield* Effect.forEach(
    input.files,
    (file, index) => {
      const stored = early[index]
      return (stored === undefined ? storeWhole(file) : Effect.succeed(stored)).pipe(
        Effect.map((artifact): AttachmentRefPart => {
          const ref = { _tag: 'AttachmentRef' as const, uri: artifact.uri, mediaType: artifact.mediaType, size: artifact.size }
          const named = artifact.name === null ? ref : { ...ref, name: artifact.name }
          return file.imageRef === undefined ? named : { ...named, imageRef: file.imageRef }
        }),
      )
    },
    { concurrency: 'unbounded' },
  )
})
