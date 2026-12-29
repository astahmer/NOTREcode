import type { Html } from '@effect/ui/html'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { saveData, startDownload } from '@notrecode/web-plugin/download'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose as markdownProse } from '@notrecode/web-plugin/markdown-blocks'
import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Schema } from 'effect'
import { type Artifact, Artifact as ArtifactSchema, ArtifactRejected, artifactsGet } from '../contracts.ts'
import { isTextual } from '../sniff.ts'
import { DelimitedTable } from './delimited-table.ts'

/**
 * How a stored file reads and draws, wherever it is previewed: the Deliverables lightbox, the File preview panel and the
 * delivered-file card take its kind, its bytes, its words and its download from here, so a file looks the same in each.
 */

export const PreviewKind = Schema.Literals(['image', 'markdown', 'html', 'table', 'pdf', 'text', 'file'])
export type PreviewKind = typeof PreviewKind.Type

/** What a preview draws: an image, rendered Markdown, a sandboxed page, a CSV file's table, a PDF, text, or no preview. */
export const ArtifactPreview = Schema.Struct({
  id: Schema.String,
  kind: PreviewKind,
  name: Schema.String,
  /** The artifact itself: a deep link can open it before its page of `artifacts.list` is loaded. */
  artifact: ArtifactSchema,
  /** The read handle's path: `artifacts.open` redeems it on the server, so no byte reaches the page unauthorized. */
  href: Schema.String,
  /**
   * An image's bytes as a `data:` URL, read through `artifacts.get`: authorized, and no route the page must reach. A
   * PDF's read handle where this browser shows one inside a page (its page list closed: the pane is narrow), else null.
   */
  src: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
})
export type ArtifactPreview = typeof ArtifactPreview.Type

/** How much text a preview reads: a page or a long note, not a download through the connection. */
const previewChars = 200_000

/** A table holds far more text than a person reads: 20,000 rows are 1 to 2 MB, and only a page of them is drawn. */
const tableChars = 2_000_000

/** How many characters a preview of `kind` reads; a longer file is cut there, and its surface says so. */
export const previewLimit = (kind: PreviewKind): number => (kind === 'table' ? tableChars : previewChars)

/** The image types the artifacts route serves inline (`../http-mount.ts`): no other one is an image. */
const imageTypes: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const baseType = (mediaType: string): string => (mediaType.split(';')[0] ?? '').trim().toLowerCase()

const kindWords = {
  image: 'Image',
  markdown: 'Document',
  html: 'Page',
  table: 'Table',
  pdf: 'Document',
  text: 'Text',
  file: 'File',
} satisfies Record<PreviewKind, string>

const kindIcons = {
  image: iconMasks.image,
  markdown: iconMasks.file,
  html: iconMasks.globe,
  table: iconMasks.columns,
  pdf: iconMasks.file,
  text: iconMasks.terminal,
  file: iconMasks.package,
} satisfies Record<PreviewKind, string>

const tabType = 'text/tab-separated-values'
const tableTypes: ReadonlySet<string> = new Set(['text/csv', tabType])

/** What a person reads about a stored file before opening it: its kind, its size, its glyph. */
export class FileFacts {
  static kindOf(file: Pick<Artifact, 'mediaType' | 'name'>): PreviewKind {
    const type = baseType(file.mediaType)
    const name = (file.name ?? '').toLowerCase()
    if (imageTypes.has(type)) return 'image'
    if (type === 'application/pdf') return 'pdf'
    if (type === 'text/markdown' || type === 'text/x-markdown' || name.endsWith('.md') || name.endsWith('.markdown')) return 'markdown'
    if (type === 'text/html' || name.endsWith('.html') || name.endsWith('.htm')) return 'html'
    if (tableTypes.has(type) || (isTextual(file.mediaType) && (name.endsWith('.csv') || name.endsWith('.tsv')))) return 'table'
    return isTextual(file.mediaType) ? 'text' : 'file'
  }

  /** Bytes as a person reads them: `9.4 kB`, the way a file manager shows a file's size. */
  static size(bytes: number): string {
    if (bytes < 1_000) return `${bytes} B`
    if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} kB`
    return `${(bytes / 1_000_000).toFixed(1)} MB`
  }

  /** One line on what a file is: `Document · MD · 4.1 kB`. */
  static line(file: { readonly name: string; readonly mediaType: string; readonly size: number }): string {
    const extension = /\.([a-z0-9]{1,8})$/iu.exec(file.name)?.[1]?.toUpperCase()
    return [kindWords[FileFacts.kindOf(file)], extension, FileFacts.size(file.size)].filter(part => part !== undefined).join(' · ')
  }

  /** The glyph of a file's kind. */
  static icon(kind: PreviewKind): string {
    return kindIcons[kind]
  }
}

/** Whether this page can show a PDF in a frame: served by the server itself, on a browser with a viewer (Android has none). */
const showsPdf = (): boolean => viewer.artifactBase === '' && globalThis.navigator?.pdfViewerEnabled === true

/**
 * `artifacts.get`: one stored file as a preview. A page or a note is read as text, an image as base64, and a file without
 * a preview as its bare metadata and handle. `name` is the one a delivery gave: the store keeps the first name its bytes
 * came with, and a file's name decides how it draws.
 */
export const readPreview = Effect.fn('artifact preview read')(function* (input: { readonly id: string; readonly name?: string | undefined }) {
  const client = yield* KernelClient
  const { artifact, handle } = yield* client.invoke(artifactsGet, { id: input.id, include: 'none' })
  const name = input.name ?? artifact.name ?? artifact.id
  const kind = FileFacts.kindOf({ mediaType: artifact.mediaType, name })
  const bare: ArtifactPreview = { id: artifact.id, kind, name, artifact, href: handle.path, src: null, text: null, truncated: false }
  switch (kind) {
    case 'image': {
      const image = yield* client.invoke(artifactsGet, { id: input.id, include: 'base64' })
      return { ...bare, src: image.base64 === null ? null : `data:${artifact.mediaType};base64,${image.base64}` }
    }
    case 'pdf':
      return { ...bare, src: showsPdf() ? `${handle.path}#navpanes=0` : null }
    case 'file':
      return bare
    case 'markdown':
    case 'html':
    case 'table':
    case 'text': {
      const read = yield* client.invoke(artifactsGet, { id: input.id, include: 'text', maxChars: previewLimit(kind) })
      return { ...bare, text: read.text ?? '', truncated: read.truncated }
    }
  }
})

/**
 * Saves a stored file under `name` through the browser's own download. The link is signed on the press, so a card as old
 * as its thread still saves; through the relay, which carries no HTTP, the bytes come over the connection instead.
 */
export const saveFile = Effect.fn('artifact save')(function* (file: { readonly id: string; readonly name: string }) {
  const client = yield* KernelClient
  if (viewer.artifactBase === null) {
    const { base64 } = yield* client.invoke(artifactsGet, { id: file.id, include: 'base64' })
    return yield* saveData({ src: `data:application/octet-stream;base64,${base64 ?? ''}`, name: file.name })
  }
  const { handle } = yield* client.invoke(artifactsGet, { id: file.id, include: 'none' })
  const started = yield* startDownload(`${handle.path}&download=1&name=${encodeURIComponent(file.name)}`)
  if (!started)
    return yield* new ArtifactRejected({ reason: 'unreadable', message: 'the server gave no link to this file', hint: 'Reload the page and try again.' })
})

/** The classes each surface draws a preview with: a lightbox and a side panel size it differently. */
interface PreviewClasses {
  readonly image: string
  readonly markdown: string
  readonly frame: string
}

/**
 * An image, a rendered note, a sandboxed page, a table or a PDF. `undefined` for what a surface draws itself: text, and a file
 * nothing previews. Each element is marked `<marker>-image`, `-markdown`, `-frame`, `-table` or `-pdf`. Markdown gets no image
 * reader, so a file that came from anywhere makes the page fetch nothing.
 */
export const previewContent = <M>(h: Html.H<M>, preview: ArtifactPreview, options: { readonly marker: string; readonly classes: PreviewClasses }) => {
  const { marker, classes: look } = options
  if (preview.kind === 'image')
    return h.img
      .attr(`${marker}-image`, '')
      .attr('src', preview.src ?? '')
      .attr('alt', preview.name)
      .class(look.image)
  if (preview.kind === 'markdown')
    return h.div
      .attr(`${marker}-markdown`, '')
      .class(classes(markdownProse, look.markdown))
      .children(...markdownNodes(h, preview.text ?? ''))
  if (preview.kind === 'html')
    return SandboxedPage.frame(h, { label: `${preview.name}, a stored page`, html: preview.text ?? '' })
      .attr(`${marker}-frame`, '')
      .class(look.frame)
  if (preview.kind === 'table')
    return DelimitedTable(h, {
      key: `table:${preview.id}`,
      props: {
        name: preview.name,
        text: preview.text ?? '',
        tabs: baseType(preview.artifact.mediaType) === tabType || preview.name.toLowerCase().endsWith('.tsv'),
        truncated: preview.truncated,
        marker: `${marker}-table`,
      },
    })
  if (preview.kind === 'pdf' && preview.src !== null)
    return h.iframe.attr(`${marker}-pdf`, '').attr('aria-label', preview.name).attr('src', preview.src).class(look.frame)
  return undefined
}
