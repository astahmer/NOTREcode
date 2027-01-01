import { HtmlFiles } from '@effect/ui/html'
import type { MessagePart } from '@notrecode/threads/contracts'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Clock, Effect, Option, Predicate, Schema, Stream } from 'effect'
import { Intent, type KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { attachmentReads } from '@notrecode/web-plugin/attachment-reads'
import { attachmentLimit } from './attachment-limit.ts'
import { earlyDrops, type Pending } from './attachments.ts'
import { confirmed, EarlyUploads, partChars, sendParts, whileMoving, wire, wireBytes } from './early-uploads.ts'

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
 * bytes of each file start for the server at once (`EarlyUploads`) unless the composer defers upload until send.
 */
export const readFiles = Effect.fn('files read')(function* (
  client: KernelClient['Service'],
  files: ReadonlyArray<globalThis.File>,
  options?: { readonly deferUpload: boolean },
) {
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
    item =>
      Effect.map(options?.deferUpload ? Effect.succeed(undefined) : EarlyUploads.start(client, item), upload =>
        upload === undefined ? item : { ...item, upload },
      ),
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
        message: `${path}: this server does not read files for this page`,
        hint: 'start the server in the thread’s project folder, or ask the agent to show the picture',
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

/**
 * An `artifact:` link names a stored file that is not a picture (an HTML page, a PDF, a text): the page opens it as a file
 * instead of drawing it, so it never reads as a picture the server did not send.
 */
export class NotAPicture extends Schema.TaggedError<NotAPicture>()('NotAPicture', {
  id: Schema.String,
  mediaType: Schema.String,
  name: Schema.String,
  hint: Schema.String,
}) {}

/** What a stored file is drawn as: only a picture is a picture. */
const isPicture = (mediaType: string) => mediaType.startsWith('image/')

export const loadImage = Effect.fn('image load')(function* (
  client: KernelClient['Service'],
  input: {
    readonly uri: string
    readonly threadId: string
    readonly size: 'thumbnail' | 'full'
    readonly seq?: number
    /** The address read before no longer answers: read another. */
    readonly fresh?: boolean
    /**
     * The bytes themselves, for a save: a browser saves a link of the page's own origin and follows any other address
     * instead, so a picture of another origin's server is read here rather than pointed at.
     */
    readonly as?: 'bytes'
  },
): Effect.fn.Return<string, unknown> {
  if (input.uri.startsWith('artifact:')) {
    const id = input.uri.slice('artifact:'.length)
    const base = viewer.artifactBase
    if (base !== null && input.as !== 'bytes') {
      const key = `${base}|${id}`
      const known = input.fresh === true ? undefined : addresses.get(key)
      if (known === undefined) {
        const found = yield* attachmentReads.of().get(client, { id })
        if (!isPicture(found.artifact.mediaType)) return yield* notAPicture(id, found.artifact)
        addresses.set(key, `${base}${found.handle.path}`)
      }
      const address = addresses.get(key) ?? ''
      return input.size === 'thumbnail' ? `${address}&size=preview` : address
    }
    const found = yield* attachmentReads.of().get(client, { id, include: input.size === 'thumbnail' ? 'thumbnail' : 'base64' })
    if (!isPicture(found.artifact.mediaType)) return yield* notAPicture(id, found.artifact)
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
        .pipe(
          Effect.flatMap(stored =>
            loadImage(client, {
              uri: stored.uri,
              threadId: input.threadId,
              size: input.size,
              ...(input.as === undefined ? {} : { as: input.as }),
            }),
          ),
        ),
    ),
  )
})

const notAPicture = (id: string, artifact: { readonly mediaType: string; readonly name: string | null }) =>
  Effect.fail(
    new NotAPicture({ id, mediaType: artifact.mediaType, name: artifact.name ?? id.slice(0, 12), hint: 'Open it in File preview.' }),
  )

class ImageNotSent extends Schema.TaggedError<ImageNotSent>()('ImageNotSent', { message: Schema.String, hint: Schema.String }) {}

/** A drawn picture whose address failed, read again for a fresh one; an address still valid that fails is refused, never read in a loop. */
export const refreshImage = Effect.fn('image refresh')(function* (
  client: KernelClient['Service'],
  input: { readonly uri: string; readonly src: string; readonly threadId: string },
) {
  if (!ImageHandles.expired({ src: input.src, now: yield* Clock.currentTimeMillis }))
    return yield* Effect.fail(new ImageNotSent({ message: 'The server did not send this picture.', hint: 'reload the page' }))

  return yield* loadImage(client, { uri: input.uri, threadId: input.threadId, size: 'thumbnail', fresh: true })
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

/** A file whose answer went with the connection is sent again once that is back: the same bytes are stored once. */
const acrossDrops =
  (client: KernelClient['Service']) =>
  <A, R>(store: Effect.Effect<A, unknown, R>): Effect.Effect<A, unknown, R> =>
    store.pipe(
      Effect.catchIf(Predicate.isTagged('Disconnected'), error =>
        client.status.pipe(
          Stream.filter(status => status !== 'reconnecting'),
          Stream.runHead,
          Effect.flatMap(status => (Option.getOrUndefined(status) === 'connected' ? acrossDrops(client)(store) : Effect.fail(error))),
        ),
      ),
    )

/**
 * Stores each pending file, pinned to the thread like `messages.send` attachments, and returns the parts that reference
 * them. A file whose bytes went ahead while the message was written (`EarlyUploads`) takes one small request; any other
 * goes now, in its own request or in parts when it is large, so no frame grows with the files, whatever their size. Files
 * go side by side, so nine pictures take about as long as the slowest and not the sum, while the bytes on the wire at once
 * stay within one part's (`partBytes`). The files the server already holds are stored first: that frees the room a large
 * one needs. `onStored` hears how many files the server has, each counted once. A lost connection only pauses it; once the
 * files stop moving on a live one it fails with `UploadStalled`, and what is left of it ends.
 */
export const uploadAttachments = Effect.fn('attachments upload')(function* (
  client: KernelClient['Service'],
  input: {
    readonly threadId: string
    readonly files: ReadonlyArray<Pending>
    readonly correlationId: string
    readonly onStored?: (stored: number) => Effect.Effect<unknown>
  },
) {
  let stored = 0
  const count = Effect.andThen(
    confirmed,
    Effect.suspend(() => input.onStored?.(++stored) ?? Effect.void),
  )
  const options = input.correlationId === '' ? undefined : { correlationId: input.correlationId }
  const kept = { ...(input.threadId === '' ? {} : { thread: input.threadId }), pinned: true }
  const storeUpload = (file: Pending, upload: string) => {
    const mediaType = file.mediaType.split(';')[0] ?? ''
    const named = { ...kept, name: file.name, ...(plainMediaType.test(mediaType) ? { mediaType } : {}) }
    return attachmentReads
      .of()
      .put(client, { ...named, upload }, options)
      .pipe(acrossDrops(client))
  }
  const storeHeld = Effect.fnUntraced(function* (file: Pending) {
    if (file.upload === undefined || !(yield* EarlyUploads.take(file.upload))) return undefined
    return yield* storeUpload(file, file.upload).pipe(
      Effect.tap(count),
      Effect.catchIf(isForgotten, () => Effect.succeed(undefined)),
    )
  })
  const storeWhole = Effect.fnUntraced(function* (file: Pending) {
    const base64 = file.dataUrl.slice(file.dataUrl.indexOf(',') + 1)
    if (base64.length <= partChars)
      return yield* wire.withPermits(wireBytes(base64.length))(
        attachmentReads
          .of()
          .put(client, { ...kept, name: file.name, base64: file.dataUrl }, options)
          .pipe(acrossDrops(client)),
      )
    const upload = Intent.fresh()
    yield* sendParts(client, { upload, base64, options })
    return yield* storeUpload(file, upload)
  })
  // A server that restarted, or let go of the parts while the page was offline, gets the file again from its first byte.
  const storeAll = (file: Pending) => storeWhole(file).pipe(Effect.retry({ while: isForgotten, times: 2 }), Effect.tap(count))
  const store = Effect.gen(function* () {
    const early = yield* Effect.forEach(input.files, storeHeld, { concurrency: 'unbounded' })
    return yield* Effect.forEach(
      input.files,
      (file, index) => {
        const held = early[index]
        return (held === undefined ? storeAll(file) : Effect.succeed(held)).pipe(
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
  return yield* store.pipe(
    whileMoving(client),
    // Send again brings these files itself instead of waiting for bytes that went nowhere.
    Effect.tapError(error =>
      Effect.sync(() => {
        if (Predicate.isTagged(error, 'UploadStalled')) for (const { upload } of input.files) if (upload !== undefined) earlyDrops.get(upload)?.()
      }),
    ),
  )
})
