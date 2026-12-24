import type { TransportClient } from '@notrecode/transport/client'
import { Effect, Schema } from 'effect'

/**
 * What the thread panel reads of the artifacts and file tools, as the page provides it
 * (`apps/web/src/web/shell/attachment-reads.ts`): reading, storing and revealing an attachment, and the image a message
 * names by path. Both plugins depend on the threads plugin (`artifacts → threads`, and `tools-core` through `inbox`), so a
 * panel inside `plugins/threads` cannot import their contracts without a workspace cycle; the page can, and hands these
 * views down, the `page-registry` shape.
 *
 * `get` and `readImage` also decode nothing the panel did not ask for: the bytes a draw needs, and the metadata beside them.
 */

/** One artifact with the bytes a draw asked for: its metadata, the read handle, and `base64` when `include` sent bytes. */
interface ArtifactRead {
  readonly artifact: { readonly size: number; readonly mediaType: string; readonly name: string | null }
  readonly handle: { readonly path: string }
  readonly base64: string | null
  /** With `include: 'thumbnail'`: what the base64 bytes are. */
  readonly thumbnail: { readonly mediaType: string } | null
}

/** A stored file, as the message part that references it (`artifacts.put`). */
interface StoredArtifact {
  readonly uri: string
  readonly mediaType: string
  readonly size: number
  readonly name: string | null
}

/** One image file of the thread's workspace, as the page draws it (`fs.readImage`). */
interface ReadImage {
  readonly mediaType: string
  readonly base64: string
}

/** One image path's check (`fs.checkImages`): the refusal a read of it would give, or null when it would draw. */
interface CheckedImage {
  readonly path: string
  readonly problem: { readonly _tag: string; readonly hint: string } | null
}

/** The artifacts and file reads the attachment cluster makes. */
export interface AttachmentReads {
  /** One artifact's metadata and handle, plus the bytes `include` names (`artifacts.get`). */
  get(
    client: TransportClient,
    input: { readonly id: string; readonly include?: 'none' | 'text' | 'base64' | 'thumbnail' },
  ): Effect.Effect<ArtifactRead, unknown>
  /** Stores a picked file as an artifact pinned to its thread (`artifacts.put`), so its part survives the message. */
  put(
    client: TransportClient,
    input: { readonly name: string; readonly thread: string; readonly pinned: boolean; readonly mediaType?: string } & (
      | { readonly base64: string }
      | { readonly upload: string }
    ),
    options?: { readonly correlationId?: string },
  ): Effect.Effect<StoredArtifact, unknown>
  /** Sends one part of a file too large for one request (`artifacts.putPart`); `put { upload }` then stores the whole. */
  putPart(
    client: TransportClient,
    input: { readonly upload: string; readonly offset: number; readonly base64: string },
    options?: { readonly correlationId?: string },
  ): Effect.Effect<{ readonly received: number }, unknown>
  /** Shows a stored artifact's file in the server's file manager (`artifacts.reveal`). */
  reveal(client: TransportClient, id: string): Effect.Effect<void, unknown>
  /** Reads one image file of the thread's workspace as base64, whole or as a small preview (`fs.readImage`); refuses a path outside it. */
  readImage(client: TransportClient, input: { readonly path: string; readonly thread?: string; readonly size?: 'preview' }): Effect.Effect<ReadImage, unknown>
  /** Checks many image files of the thread's workspace in one call, reading none of them (`fs.checkImages`). */
  checkImages(
    client: TransportClient,
    input: { readonly paths: ReadonlyArray<string>; readonly thread?: string },
  ): Effect.Effect<{ readonly images: ReadonlyArray<CheckedImage> }, unknown>
  /** Stores the picture an agent's posted message names by path, under the folder it names (`artifacts.copyNamed`). */
  copyNamed(client: TransportClient, input: { readonly thread: string; readonly seq: number; readonly named: string }): Effect.Effect<StoredArtifact, unknown>
}

/** No page named the artifacts store's views (a view drawn outside a page): the call says so instead of hanging. */
class AttachmentReadsUnavailable extends Schema.TaggedError<AttachmentReadsUnavailable>()('AttachmentReadsUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const notConnected = () =>
  Effect.fail(
    new AttachmentReadsUnavailable({
      message: 'the artifacts store is not connected',
      hint: 'open the thread from the page: its shell names the artifacts store at boot',
    }),
  )

const empty: AttachmentReads = {
  get: notConnected,
  put: notConnected,
  putPart: notConnected,
  reveal: notConnected,
  readImage: notConnected,
  checkImages: notConnected,
  copyNamed: notConnected,
}

let view: AttachmentReads = empty

/** The artifacts store and file reads as a panel reads them, named by the shell at boot (`apps/web/src/web/shell/attachment-reads.ts`). */
export const attachmentReads = {
  of: (): AttachmentReads => view,
  provide: (next: AttachmentReads): void => {
    view = next
  },
}
