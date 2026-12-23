import { HtmlFiles } from '@effect/ui/html'
import type { CopiedFile } from '@notrecode/web-plugin/clipboard'
import { Effect, Schema } from 'effect'
import { attachmentReads } from '@notrecode/web-plugin/attachment-reads'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { viewer } from '@notrecode/web-plugin/viewer'
import { attachmentLimit } from './attachment-limit.ts'
import type { Pending } from './attachments.ts'

/**
 * Putting back the files a message carried (owner 2026-12-12: Copy carries a message's attachments and annotations, and
 * pasting it into the composer gives them back; a queued message taken back to edit gives them back the same way). Their
 * Markdown references are readable but useless to the next message, so the composer takes the bytes instead: each file's
 * stored artifact is read back as the data URL a picked file becomes, and a file the store no longer holds is named
 * instead of silently dropped.
 *
 * Its own chunk, fetched with the first paste of a copied message (`thread-view-part.ts`), so the composer's chunk carries
 * neither this read nor the artifacts' contract.
 */

/** What reading a copied message's files came to: the attachments the composer takes, and the files it could not read. */
interface RestoredFiles {
  readonly items: ReadonlyArray<Pending>
  /** The files the store no longer holds (pruned, or from another installation), named for the notice. */
  readonly unreadable: ReadonlyArray<string>
}

/** The data URL a `Pending` attachment holds: exactly the shape a picked file reads as (`HtmlFiles.readAsDataUrl`). */
const dataUrlOf = (input: { readonly mediaType: string; readonly base64: string }): string => `data:${input.mediaType};base64,${input.base64}`

/** Past this many bytes a file is downloaded over HTTP: as one answer on the page's connection it holds everything else back. */
const downloadBytes = 8 * 1024 * 1024

class DownloadRefused extends Schema.TaggedError<DownloadRefused>()('DownloadRefused', { message: Schema.String, hint: Schema.String }) {}

/** A stored file's bytes from its read handle's address, as the data URL a picked file reads as. */
const downloaded = Effect.fn('attachment download')(function* (input: { readonly address: string; readonly mediaType: string }) {
  const response = yield* Effect.tryPromise(signal => fetch(input.address, { signal }))
  if (!response.ok) {
    return yield* new DownloadRefused({ message: `The server answered ${response.status} for this file.`, hint: 'Attach the file again from disk.' })
  }
  const blob = yield* Effect.tryPromise(() => response.blob())

  return yield* HtmlFiles.readAsDataUrl(new File([blob], 'attachment', { type: input.mediaType }))
})

/**
 * One file as a pending attachment: its artifact read back whole (a picture, a note, a PDF), or `undefined` when the store
 * has no bytes for it. A file that is not an `artifact:` uri is left to its Markdown reference in the draft. A picture the
 * original message named by `@ImageN` keeps that name, so its words still point at it.
 */
const restoredFile = (
  client: KernelClient['Service'],
  file: CopiedFile & { readonly imageRef?: string },
  limit: number,
): Effect.Effect<Pending | undefined> => {
  if (!file.uri.startsWith('artifact:')) return Effect.succeed(undefined)
  const id = file.uri.slice('artifact:'.length)
  const base = viewer.artifactBase
  const read = Effect.gen(function* () {
    if (base === null || file.size <= downloadBytes) {
      const { artifact, base64 } = yield* attachmentReads.of().get(client, { id, include: 'base64' })
      return { artifact, dataUrl: base64 === null ? undefined : dataUrlOf({ mediaType: artifact.mediaType, base64 }) }
    }
    const { artifact, handle } = yield* attachmentReads.of().get(client, { id })
    if (artifact.size > limit) return { artifact, dataUrl: undefined }
    const dataUrl = yield* downloaded({ address: `${base}${handle.path}`, mediaType: artifact.mediaType })

    return { artifact, dataUrl }
  })
  return read.pipe(
    Effect.map(found => {
      if (found.dataUrl === undefined || found.artifact.size > limit) return undefined
      const pending = {
        name: file.name === '' ? (found.artifact.name ?? 'pasted') : file.name,
        mediaType: found.artifact.mediaType,
        size: found.artifact.size,
        dataUrl: found.dataUrl,
      }
      return file.imageRef === undefined ? pending : { ...pending, imageRef: file.imageRef }
    }),
    Effect.catch(() => Effect.succeed(undefined)),
  )
}

/** Every file a message carried, read back in the order the message held them. */
export const restoredFiles = Effect.fn('paste restore')(function* (
  client: KernelClient['Service'],
  input: { readonly files: ReadonlyArray<CopiedFile & { readonly imageRef?: string }> },
) {
  const limit = yield* attachmentLimit(client)
  const read = yield* Effect.forEach(input.files, file => Effect.map(restoredFile(client, file, limit), pending => ({ file, pending })), { concurrency: 4 })

  return {
    items: read.flatMap(entry => (entry.pending === undefined ? [] : [entry.pending])),
    unreadable: read.flatMap(entry => (entry.pending === undefined ? [entry.file.name === '' ? entry.file.uri : entry.file.name] : [])),
  } satisfies RestoredFiles
})
