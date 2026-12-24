import { maxAttachmentsPerMessage } from '@notrecode/threads/contracts'
import { type CopiedMessage, CopiedMessages } from '@notrecode/web-plugin/clipboard'
import { Effect, Queue, Schema, Stream } from 'effect'

/** A file picked, dropped or pasted into the composer, read as a data URL until the message is sent. */
export const Pending = Schema.Struct({
  name: Schema.String,
  mediaType: Schema.String,
  size: Schema.Number,
  dataUrl: Schema.String,
  imageRef: Schema.optionalKey(Schema.String),
  /** The upload its bytes went ahead under while the message was written (`EarlyUploads`), when they did. */
  upload: Schema.optionalKey(Schema.String),
})
export type Pending = typeof Pending.Type

/** Ends a file's early upload, by its `upload`: here, not in `early-uploads.ts`, which loads with the first file read. */
export const earlyDrops = new Map<string, () => void>()

/** A browser `File` in a Message: never encoded, only checked, so the Message union keeps decoding without services. */
export const PickedFile = Schema.declare(
  (value: unknown): value is globalThis.File => typeof globalThis.File !== 'undefined' && value instanceof globalThis.File,
)

/** A file whose bytes the composer still reads, and the read that brings it: the tray draws it before it is `Pending`. */
export const Arriving = Schema.Struct({ read: Schema.Number, file: PickedFile })
export type Arriving = typeof Arriving.Type

/** The artifact store's default limit; the composer reads the configured one (`attachment-limit.ts`) and the server enforces it. */
export const maxBytes = 200 * 1024 * 1024
export const maxPending = maxAttachmentsPerMessage

/**
 * A paste this large goes in as a text file the model reads whole, instead of flooding the draft (ported from
 * dshfiles' rich composer, `large-paste.ts`); so does one of this many lines, as Claude.ai and ChatGPT attach a long
 * paste of short lines (a log) that no byte count catches.
 */
const largePasteBytes = 32 * 1024
const largePasteLines = 100

const lineCount = (text: string): number => text.replace(/\n$/u, '').split('\n').length

const isLargePaste = (text: string): boolean =>
  lineCount(text) >= largePasteLines || (text.length * 3 >= largePasteBytes && new TextEncoder().encode(text).byteLength >= largePasteBytes)

const twoDigits = (value: number): string => String(value).padStart(2, '0')

/** `pasted-20261205-000705.txt`, in local time so it matches the clock the person sees. */
const pastedFile = (input: { readonly text: string; readonly at: Date }): globalThis.File => {
  const at = input.at
  const name = `pasted-${at.getFullYear()}${twoDigits(at.getMonth() + 1)}${twoDigits(at.getDate())}-${twoDigits(at.getHours())}${twoDigits(at.getMinutes())}${twoDigits(at.getSeconds())}.txt`
  return new File([input.text], name, { type: 'text/plain', lastModified: at.getTime() })
}

const imageTypes: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const isImage = (mediaType: string) => imageTypes.has(mediaType)

/**
 * What a paste into a composer brought: its files (a screenshot, a drop from a file manager), or a message copied from this
 * app (`CopiedMessage`), which puts its attachments back instead of inserting their Markdown.
 */
type PastedContent = { readonly _tag: 'Files'; readonly files: ReadonlyArray<globalThis.File> } | { readonly _tag: 'Copied'; readonly message: CopiedMessage }

/** A paste the listener caught: what it brought, and the composer panel it happened in when it happened in one. */
interface Pasted {
  readonly content: PastedContent
  /** The thread panel of the composer under the event, absent when the event landed outside every composer. */
  readonly panel: string | undefined
}

/** The composer holding the focus, when it belongs to `threadId`: a paste goes to that panel, not to every open tab. */
const holderOf = (threadId: string) => {
  const composer = document.activeElement?.closest('[data-part="composer"]')
  return composer !== null && composer !== undefined && composer.closest('[data-thread-panel]')?.getAttribute('data-thread-panel') === threadId
}

/**
 * Images pasted while this thread's composer has focus, and a text paste into it of 32 KiB or 100 lines or more as a text
 * file (shorter text goes to the textarea as usual): every thread tab
 * listens, so the paste goes to the panel whose composer holds the focus.
 *
 * The files are read inside the listener, not later in the stream: a real paste's `clipboardData` is emptied when the
 * event's dispatch ends, so a screenshot read one task later is an empty list and the paste is lost. The panel is the
 * event's own composer, since that is the one a person pasted into; an event dispatched on the document, which has no
 * composer above it, falls back to the composer holding the focus.
 */
const pastedFiles = (threadId: string): Stream.Stream<PastedContent> =>
  typeof document === 'undefined'
    ? Stream.empty
    : Stream.callback<Pasted>(queue =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listener = (event: ClipboardEvent) => {
              const composer = event.target instanceof Element ? event.target.closest('[data-part="composer"]') : null
              const pasted = [...(event.clipboardData?.files ?? [])]
              const panel = (): string | undefined => composer?.closest('[data-thread-panel]')?.getAttribute('data-thread-panel') ?? undefined
              // A message copied from this app: its files come back as attachments, its words and quotes on their own.
              const copied = pasted.length === 0 && composer !== null ? CopiedMessages.of(event.clipboardData) : null
              if (copied !== null) {
                Queue.offerUnsafe(queue, { content: { _tag: 'Copied', message: copied }, panel: panel() })
                return
              }
              const text = pasted.length === 0 && composer !== null ? (event.clipboardData?.getData('text/plain') ?? '') : ''
              const files = isLargePaste(text) ? [pastedFile({ text, at: new Date() })] : pasted
              if (files.length === 0) return
              if (files !== pasted) event.preventDefault()
              Queue.offerUnsafe(queue, { content: { _tag: 'Files', files }, panel: panel() })
            }
            document.addEventListener('paste', listener)
            return listener
          }),
          listener => Effect.sync(() => document.removeEventListener('paste', listener)),
        ),
      ).pipe(
        Stream.filter(pasted => (pasted.panel === undefined ? holderOf(threadId) : pasted.panel === threadId)),
        Stream.map(pasted => pasted.content),
      )

const sizeLabel = (size: number) => (size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`)

/**
 * The name a picture shows, `''` when it carries the one a browser or this composer gives every pasted image (Chrome's
 * `image.png`, Safari's `Pasted Graphic 2.png`, `pasted`): the `Image N` it already reads as says more (owner 2026-12-17).
 */
const pastedName = /^(?:image|pasted|pasted graphic(?: \d+)?|screenshot)(?:\.(?:png|jpe?g|gif|webp|heic|tiff?))?$/iu
const shownName = (name: string) => (pastedName.test(name.trim()) ? '' : name)

/** A long paste kept as a file reads as what it is: its made-up name was cut before it said so, and stays in the tooltip. */
const pastedTextName = /^pasted-\d{8}-\d{6}\.txt$/u
const fileLabel = (name: string) => (pastedTextName.test(name) ? 'Pasted text' : name)
/** Under the name: the size, with the type where the shown name does not end in it. */
const fileMeta = (name: string, size: string) => (pastedTextName.test(name) ? `Text · ${size}` : size)

/** What decides an image and a paste, and a file's size as the composer's tray and the timeline write it. */
export class Attachments {
  static readonly shownName = shownName
  static readonly fileLabel = fileLabel
  static readonly fileMeta = fileMeta
  static readonly isImage = isImage
  static readonly isLargePaste = isLargePaste
  static readonly pastedFile = pastedFile
  static readonly pasted = pastedFiles
  static readonly sizeLabel = sizeLabel
}
