import { Effect, Schema } from 'effect'
import { attachmentReads } from '@notrecode/web-plugin/attachment-reads'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { saveData } from '@notrecode/web-plugin/download'

/**
 * What an image's right-click menu runs (DSH's Copy image / Download / Show in Finder, owner round 12): loaded with the
 * first pick, so the page's entry carries neither the canvas conversion nor the reveal operation's schema.
 */

class ImageActionFailed extends Schema.TaggedError<ImageActionFailed>()('ImageActionFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const attempt = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: cause =>
      new ImageActionFailed({
        message: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
        hint: 'download the image instead, or copy it from a page on a secure origin',
      }),
  })

/** The clipboard takes PNG only (Chrome, Safari): any other image is drawn once onto a canvas and encoded as PNG. */
const pngOf = async (blob: Blob): Promise<Blob> => {
  if (blob.type === 'image/png') return blob
  const bitmap = await createImageBitmap(blob)
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
  bitmap.close()
  return canvas.convertToBlob({ type: 'image/png' })
}

export class ImageActions {
  /** Writes the image itself onto the clipboard, so a paste into a chat or an editor gets the picture, not its address. */
  static readonly copy = Effect.fn('image copy')(function* (src: string) {
    // SAFETY: `navigator.clipboard` is missing outside a secure context, which the `undefined` branch below refuses.
    // oxlint-disable-next-line notrecode/no-secure-context-api -- guarded: a page over plain HTTP gets the refusal with its recovery
    const clipboard = navigator.clipboard as Clipboard | undefined
    if (clipboard === undefined)
      return yield* new ImageActionFailed({
        message: 'Copy image needs this page over https or on localhost',
        hint: 'download the image instead, or open the page from the machine NOTREcode runs on',
      })
    // The item takes the pending PNG at once: Safari keeps the click's permission only for a write started inside it.
    const png = fetch(src)
      .then(response => response.blob())
      .then(pngOf)
    yield* attempt('the image could not be copied', () => clipboard.write([new ClipboardItem({ 'image/png': png })]))
  })

  /** Saves the image under its own name, through the browser's download (a data URL or a same-origin address). */
  static readonly download = saveData

  /** Shows a stored image in the file manager of the machine notrecode runs on (`artifacts.reveal`). */
  static readonly reveal = Effect.fn('image reveal')(function* (client: KernelClient['Service'], uri: string) {
    yield* attachmentReads.of().reveal(client, uri.slice('artifact:'.length))
  })
}
