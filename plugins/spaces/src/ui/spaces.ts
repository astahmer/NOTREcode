import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlFiles } from '@effect/ui/html'
import * as Markdown from '@effect/ui/html/Markdown'
import * as MarkdownParser from '@effect/ui/html/MarkdownParser'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { KernelClient } from '@notrecode/web-plugin/client'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Layer, Schema } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import {
  PageRevision,
  PageSummary,
  SpaceSummary,
  spacesGet,
  spacesList,
  spacesMediaPut,
  spacesPageHistory,
  spacesPageRead,
  spacesPageRestore,
  spacesPageWrite,
} from '../contracts.ts'

/**
 * The Spaces panel (`plans/work/plugin-ui.md`, chunk L10): the spaces of this installation, one space's page tree, the
 * text of one page, an edit box that saves it, the history sheet that rewinds it, the media the page holds, and a
 * rendered preview of the draft beside the editor.
 *
 * An Effect UI island (`effect-ui/island.ts`), contributed by the plugin's own `ui-metadata.ts`: a space is a tree of
 * Markdown pages that people and agents edit, so every read and write here is one of the plugin's operations and nothing
 * in `apps/web` learns what a page is.
 *
 * Five rules this view keeps, because they are what a page is:
 *
 * 1. **A body is text, never HTML.** The read draws as one `<pre>` (escaped by the HTML builder) and the edit box is a
 *    `textarea`, so Markdown — and any HTML a page holds — stays characters, not markup. The preview is opt-in and parses
 *    the draft with `MarkdownParser`, whose vocabulary excludes raw HTML: a page never becomes markup by being drawn.
 * 2. **A save carries the version its read returned.** `spaces.page.write` takes `baseVersion`: when the page moved since
 *    (another editor, an agent's append), the write is refused and the panel says the page changed, instead of quietly
 *    overwriting whoever wrote. A refusal changes nothing, so the reader re-reads and saves on top.
 * 3. **A rewind asks first.** `spaces.page.restore` applies an old revision as a new edit, so the sheet names the
 *    revision and waits for a second press; nothing rewinds on one click.
 * 4. **The panel never deletes bytes.** Media is a page's own Markdown (`![alt](artifact:sha256:…)`): Attach stores an
 *    artifact held by the page through `spaces.media.put`, Remove edits the line out of the body, and the artifact is
 *    released server-side when the page (or the space) goes. Nothing here calls a delete operation. Media never costs the
 *    author a sentence either: an Attach adds the one line it appended under the draft nobody saved, and a Remove takes
 *    its line out of that same draft.
 * 5. **Bytes are drawn through the read handle.** `artifacts.get` gives a short-lived `/artifacts/<id>?token=…` path, and
 *    that is the one URL a thumbnail, a `<video>` (seeking over the HTTP Range route the plugin already serves) and the
 *    preview use, on the server's own origin: no bytes travel in the Model or in a message.
 *
 * Live co-editing through drafts is still out of this chunk.
 */

const decodeTagged = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))

/** The tag of an operation error, without decoding the whole union: a conflict is the one failure the panel names. */
const tagOf = (error: unknown): string => {
  const decoded = decodeTagged(error)
  return decoded._tag === 'Some' ? decoded.value._tag : ''
}

/** What a refused save says: the page moved, so the panel asks for a read instead of overwriting. */
export const conflictNote = 'The page changed since you opened it: read it again, then save your text on top of the newer one.'

/** A browser `File` in a Message: never encoded, only checked, so the Message union keeps decoding without services. */
export const PickedMediaFile = Schema.declare(
  (value: unknown): value is globalThis.File => typeof globalThis.File !== 'undefined' && value instanceof globalThis.File,
)

/**
 * The artifact store's default limit for one file (20 MiB). The panel reads the installation's own at load
 * (`artifacts.maxBytes`) and falls back to this when that read fails.
 */
export const maxMediaBytes = 20 * 1024 * 1024

/** The config key the artifact store's limit for one file lives at, as `config.get` and `notre config set` name it. */
const mediaLimitKey = 'artifacts.maxBytes'

/** One media a page holds: the Markdown line's URI, the facts `artifacts.get` returns, and the route that serves it. */
export const PageMedia = Schema.Struct({
  /** `artifact:sha256:…`, exactly as the page body names it. */
  uri: Schema.String,
  name: Schema.String,
  mediaType: Schema.String,
  size: Schema.Int,
  /**
   * The read handle as a URL for an `<img>` or a `<video>`: the artifacts route on the server that serves these bytes, and
   * the one that answers a video's `Range` with a 206 slice. `''` when it cannot be drawn.
   */
  src: Schema.String,
  /** The artifact is gone, or the artifacts plugin is not loaded: the body names bytes nothing serves. */
  missing: Schema.Boolean,
})
export type PageMedia = typeof PageMedia.Type

/** One media line of a page body, before any read: what the Markdown names and the alt text it gives it. */
export const MediaRef = Schema.Struct({ uri: Schema.String, alt: Schema.String })
export type MediaRef = typeof MediaRef.Type

export const SpacesMessage = UiSchema.TaggedEnum({
  /** `mediaMaxBytes` is `artifacts.maxBytes` as that load read it; left out when the read could not. */
  LoadedSpaces: { spaces: Schema.Array(SpaceSummary), mediaMaxBytes: Schema.optionalKey(Schema.Int) },
  LoadedTree: { space: SpaceSummary, pages: Schema.Array(PageSummary) },
  OpenedPage: { page: PageSummary, text: Schema.String, version: Schema.Int, rev: Schema.Int, media: Schema.optionalKey(Schema.Array(PageMedia)) },
  TypedDraft: { value: Schema.String },
  ClickedSave: {},
  Saved: { text: Schema.String, version: Schema.Int, rev: Schema.Int },
  /** `PageChangedSinceRead`: another edit landed after the read whose version this save carried. */
  Conflict: { message: Schema.String },
  ClickedHistory: {},
  LoadedHistory: { revisions: Schema.Array(PageRevision) },
  ClosedHistory: {},
  ClickedRestore: { rev: Schema.Int },
  CancelledRestore: {},
  ClickedRestoreConfirmed: {},
  Restored: { text: Schema.String, rev: Schema.Int },
  /** Attach: the picker was pressed, the files it returned, and the media that landed in the body. */
  ClickedAttach: {},
  AttachedFiles: { files: Schema.Array(PickedMediaFile) },
  /** `artifacts.maxBytes` read again for a file over the loaded limit: a refusal's own button may have raised it. */
  ReadMediaLimit: { file: PickedMediaFile, limit: Schema.Int },
  AttachedMedia: { name: Schema.String, text: Schema.String, version: Schema.Int, rev: Schema.Int, media: Schema.Array(PageMedia) },
  ClickedRemoveMedia: { uri: Schema.String },
  CancelledRemoveMedia: {},
  ClickedRemoveMediaConfirmed: {},
  RemovedMedia: { text: Schema.String, version: Schema.Int, rev: Schema.Int, media: Schema.Array(PageMedia) },
  /** The rendered preview of the draft, beside the editor. */
  ToggledPreview: { on: Schema.Boolean },
  Failed: { message: Schema.String },
  ClickedSpace: { space: Schema.String },
  ClickedOpen: { page: Schema.String },
})

/**
 * What a refused write becomes: `PageChangedSinceRead` is the conflict the panel names (the text is unchanged and the
 * reader re-reads), and every other failure is its own line.
 */
export const saveOutcome = (error: unknown): typeof SpacesMessage.Type =>
  tagOf(error) === 'PageChangedSinceRead' ? SpacesMessage.Conflict({ message: conflictNote }) : SpacesMessage.Failed({ message: describeError(error) })

/** `![alt](artifact:…)`: the one line `spaces.media.put` appends, and the one this panel reads back. */
const mediaRefPattern = /!\[([^\]]*)\]\((artifact:[^)\s]+)\)/gu

/** A URL a Markdown parser and a browser both accept: relative, no `)`, nothing when the bytes cannot be drawn. */
const drawableUrl = (item: PageMedia | undefined): string => (item === undefined || item.missing || item.src === '' || /[\s)]/u.test(item.src) ? '' : item.src)

const escapePattern = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/**
 * What a page's Markdown says about its media, as one seam: which media a body names, the body a Remove writes, the rows a
 * save or a rewind keeps, the source the preview parses, and the words an Attach refuses with. The panel, its commands and
 * the tests read them from here.
 */
export class PageMediaText {
  /** The media a body names, in body order, once per URI: the alt it carries is the name the list shows. */
  static refs(text: string): ReadonlyArray<MediaRef> {
    const seen = new Set<string>()
    const refs: Array<MediaRef> = []
    for (const match of text.matchAll(mediaRefPattern)) {
      const [, alt = '', uri = ''] = match
      if (uri === '' || seen.has(uri)) continue
      seen.add(uri)
      refs.push({ uri, alt })
    }
    return refs
  }

  /**
   * The body without the line that points at `uri`. A Remove is a page edit — the artifact stays held by the page, and the
   * page releases it server-side when it goes — so this is the text `spaces.page.write` receives.
   */
  static without(text: string, uri: string): string {
    const stripped = text.replace(new RegExp(`!\\[[^\\]]*\\]\\(${escapePattern(uri)}\\)[ \\t]*\\n?`, 'gu'), '')
    return stripped === text ? text : stripped.replace(/\n+$/u, '\n')
  }

  /** The rows a new body still names, in body order: a save or a rewind drops the media it no longer points at. */
  static kept(text: string, media: ReadonlyArray<PageMedia>): ReadonlyArray<PageMedia> {
    return PageMediaText.refs(text).flatMap(ref => media.find(item => item.uri === ref.uri) ?? [])
  }

  /**
   * The draft with each page media's URI replaced by the read handle that serves it: `artifact:` is not a URL
   * `MarkdownParser` accepts, and a media that cannot be drawn yet becomes `![]()`, which the preview draws as its alt.
   */
  static previewSource(text: string, media: ReadonlyArray<PageMedia>): string {
    return PageMediaText.refs(text).reduce((source, ref) => source.replaceAll(ref.uri, drawableUrl(media.find(item => item.uri === ref.uri))), text)
  }

  /** The draft as a block tree, or `undefined` when it is not Markdown this preview draws: a preview never breaks the panel. */
  static previewDocument(source: string): Markdown.Document | undefined {
    try {
      return MarkdownParser.parseMarkdown(source)
    } catch {
      return undefined
    }
  }

  /** A byte count as a person reads it: `320 B`, `12 KB`, `2.4 MB`. */
  static sizeLabel(size: number): string {
    return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`
  }

  /** What an Attach refuses, naming the limit and the command that raises it: never a dead end. */
  static tooLarge(name: string, size: number, limit: number): string {
    return `${name} is ${PageMediaText.sizeLabel(size)}, over the ${PageMediaText.sizeLabel(limit)} one media may hold. Attach a smaller file, or raise it with \`notre config set artifacts.maxBytes ${size}\`.`
  }
}

/**
 * The draft after an Attach: the server's whole new text when the box held what the last read returned, and otherwise the
 * typing nobody saved with the one line the attach appended under it. A media landing on a page never costs its author a
 * sentence (`draft === text ? next : draft`, plus that line).
 */
const draftAfterAttach = (draft: string, text: string, next: string): string => {
  if (draft === text) return next
  const before = PageMediaText.refs(text)
  const added = PageMediaText.refs(next).find(ref => before.every(held => held.uri !== ref.uri))
  if (added === undefined) return draft
  const line = `![${added.alt}](${added.uri})\n`
  return draft === '' ? line : `${draft.replace(/\n+$/u, '')}\n\n${line}`
}

/** The base64 body of a `data:` URL, as `spaces.media.put` takes it. */
const base64Of = (dataUrl: string): string => {
  const comma = dataUrl.indexOf(',')
  return comma === -1 ? '' : dataUrl.slice(comma + 1)
}

/**
 * `artifacts.get`'s answer, as the panel needs it: the facts a row shows and the handle that serves the bytes. Called by
 * id through the page's connection, so this module never imports the artifacts plugin's contracts into the browser.
 */
const MediaFacts = Schema.Struct({
  artifact: Schema.Struct({ mediaType: Schema.String, size: Schema.Int, name: Schema.NullOr(Schema.String) }),
  handle: Schema.Struct({ path: Schema.String }),
})

/** `config.get`'s answer, as the panel needs it: the value one key resolves to in this installation. Read by id. */
const ConfiguredValue = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) })

/**
 * The largest file this installation's artifact store accepts (`artifacts.maxBytes`), read through the page's connection
 * like `artifacts.get` is. The store's own default when the read fails — an installation without the artifacts plugin, or
 * a runtime that refuses it — so the panel never invents a limit the server does not enforce.
 */
const mediaLimitOf = (client: KernelClient['Service']): Effect.Effect<number> =>
  client.invokeById('config.get', { key: mediaLimitKey }, { readOnly: true }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ConfiguredValue)),
    Effect.map(({ settings }) => {
      const value = settings[0]?.value
      return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : maxMediaBytes
    }),
    Effect.catch(() => Effect.succeed(maxMediaBytes)),
  )

/** Every space this installation holds, newest first (`spaces.list`), with the limit its artifacts are held to. */
export class LoadSpaces extends Command.Service<LoadSpaces>()('spaces-island/LoadSpaces', {
  args: {},
  success: SpacesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all({ spaces: client.invoke(spacesList, {}), mediaMaxBytes: mediaLimitOf(client) }, { concurrency: 'unbounded' }).pipe(
          Effect.match({
            onSuccess: result => SpacesMessage.LoadedSpaces({ spaces: result.spaces.spaces, mediaMaxBytes: result.mediaMaxBytes }),
            onFailure: error => SpacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One space and its whole tree (`spaces.get`): every path the tree draws, without any body. */
export class LoadTree extends Command.Service<LoadTree>()('spaces-island/LoadTree', {
  args: { space: Schema.String },
  success: SpacesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ space }: { readonly space: string }) =>
        client.invoke(spacesGet, { space }).pipe(
          Effect.match({
            onSuccess: result => SpacesMessage.LoadedTree({ space: result.space, pages: result.pages }),
            onFailure: error => SpacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * The read handle's path as a URL this page can fetch: the artifacts route is served by the runtime, which the page names
 * in its own meta tag, and a plugin's bytes are never on the page's origin (a dev page is served by Vite).
 */
const servedUrl = (path: string): string => {
  const origin = typeof document === 'undefined' ? '' : (document.querySelector('meta[name="notrecode-server"]')?.getAttribute('content') ?? '')
  if (origin === '') return path
  try {
    return new URL(path, origin).href
  } catch {
    return path
  }
}

/**
 * The media a body names, with the facts a row shows and the read handle that serves the bytes: `artifacts.get` once per
 * line, through the page's connection (this module never imports the artifacts plugin's contracts). A line whose bytes
 * are gone, or an installation without artifacts, keeps its row and says so.
 */
const mediaRows = (client: KernelClient['Service'], text: string): Effect.Effect<ReadonlyArray<PageMedia>> =>
  Effect.forEach(
    PageMediaText.refs(text),
    ref =>
      client.invokeById('artifacts.get', { id: ref.uri.slice('artifact:'.length) }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(MediaFacts)),
        Effect.map((found): PageMedia => ({
          uri: ref.uri,
          name: ref.alt === '' ? (found.artifact.name ?? ref.uri) : ref.alt,
          mediaType: found.artifact.mediaType,
          size: found.artifact.size,
          src: servedUrl(found.handle.path),
          missing: false,
        })),
        Effect.catch(() =>
          Effect.succeed({ uri: ref.uri, name: ref.alt === '' ? ref.uri : ref.alt, mediaType: '', size: 0, src: '', missing: true } satisfies PageMedia),
        ),
      ),
    { concurrency: 'unbounded' },
  )

/** One page's body (`spaces.page.read`), with the `version` the save below must pass back and the media it names. */
export class OpenPage extends Command.Service<OpenPage>()('spaces-island/OpenPage', {
  args: { page: Schema.String },
  success: SpacesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ page }: { readonly page: string }) =>
        client.invoke(spacesPageRead, { page }).pipe(
          Effect.flatMap(read =>
            mediaRows(client, read.text).pipe(
              Effect.map(media => SpacesMessage.OpenedPage({ page: read.page, text: read.text, version: read.version, rev: read.rev, media: [...media] })),
            ),
          ),
          Effect.match({
            onSuccess: message => message,
            onFailure: error => SpacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The whole body of a page, written against the version its read returned (`spaces.page.write`). */
export class SavePage extends Command.Service<SavePage>()('spaces-island/SavePage', {
  args: { page: Schema.String, text: Schema.String, baseVersion: Schema.Int },
  success: SpacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ page, text, baseVersion }: { readonly page: string; readonly text: string; readonly baseVersion: number }) =>
        client.invoke(spacesPageWrite, { page, text, baseVersion }).pipe(
          Effect.match({
            onSuccess: written => SpacesMessage.Saved({ text: written.text, version: written.version, rev: written.rev }),
            onFailure: saveOutcome,
          }),
        )
    }),
  )
}

/** A page's revisions, newest first (`spaces.page.history`): what the sheet below rewinds. */
export class LoadHistory extends Command.Service<LoadHistory>()('spaces-island/LoadHistory', {
  args: { page: Schema.String },
  success: SpacesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ page }: { readonly page: string }) =>
        client.invoke(spacesPageHistory, { page }).pipe(
          Effect.match({
            onSuccess: history => SpacesMessage.LoadedHistory({ revisions: history.revisions }),
            onFailure: error => SpacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One revision applied again as a new edit (`spaces.page.restore`): only after the sheet's second press. */
/**
 * Restoring a revision and removing a page's media ask a person first, in the page dialog (a plain one: both are a new
 * edit the history keeps): a yes is the confirmed message of the question asked, a no its cancel.
 */
export class AskSpaces extends Command.Service<AskSpaces>()('spaces-island/AskSpaces', {
  args: { kind: Schema.Literals(['restore', 'media']), title: Schema.String, body: Schema.String, confirmLabel: Schema.String },
  success: SpacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({
        kind,
        title,
        body,
        confirmLabel,
      }: {
        readonly kind: 'restore' | 'media'
        readonly title: string
        readonly body: string
        readonly confirmLabel: string
      }) =>
        askPerson<typeof SpacesMessage.Type>(dialogs, {
          plugin: 'spaces',
          title,
          body,
          confirmLabel,
          tone: 'primary',
          yes: kind === 'restore' ? SpacesMessage.ClickedRestoreConfirmed() : SpacesMessage.ClickedRemoveMediaConfirmed(),
          no: kind === 'restore' ? SpacesMessage.CancelledRestore() : SpacesMessage.CancelledRemoveMedia(),
          busy: message => SpacesMessage.Failed({ message }),
        })
    }),
  )
}

export class RestorePage extends Command.Service<RestorePage>()('spaces-island/RestorePage', {
  args: { page: Schema.String, rev: Schema.Int },
  success: SpacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ page, rev }: { readonly page: string; readonly rev: number }) =>
        client.invoke(spacesPageRestore, { page, rev }).pipe(
          Effect.match({
            onSuccess: view => SpacesMessage.Restored({ text: view.text, rev: view.rev }),
            onFailure: error => SpacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The limit as the store holds it now, for a file the loaded one refuses. */
export class ReadMediaLimit extends Command.Service<ReadMediaLimit>()('spaces-island/ReadMediaLimit', {
  args: { file: PickedMediaFile },
  success: SpacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ file }: { readonly file: File }) => Effect.map(mediaLimitOf(client), limit => SpacesMessage.ReadMediaLimit({ file, limit }))
    }),
  )
}

/**
 * A picked or dropped file, stored as an artifact the page holds (`spaces.media.put`): the plugin appends the Markdown
 * that shows it and the panel redraws the body it returns.
 */
export class PutMedia extends Command.Service<PutMedia>()('spaces-island/PutMedia', {
  args: { page: Schema.String, file: PickedMediaFile },
  success: SpacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ page, file }: { readonly page: string; readonly file: File }) =>
        HtmlFiles.readAsDataUrl(file).pipe(
          Effect.flatMap(dataUrl =>
            client.invoke(spacesMediaPut, { page, base64: base64Of(dataUrl), name: file.name === '' ? 'media' : file.name, insert: 'append' }),
          ),
          Effect.flatMap(result =>
            mediaRows(client, result.page.text).pipe(
              Effect.map(media =>
                SpacesMessage.AttachedMedia({
                  name: result.media.name ?? result.media.uri,
                  text: result.page.text,
                  version: result.page.version,
                  rev: result.page.rev,
                  media: [...media],
                }),
              ),
            ),
          ),
          Effect.match({
            onSuccess: message => message,
            onFailure: error => SpacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * The page without the Markdown line that points at one media (`spaces.page.write`). It deletes no bytes: the artifact is
 * released when the page goes, which is the plugin's own rule, not the panel's.
 */
export class RemoveMedia extends Command.Service<RemoveMedia>()('spaces-island/RemoveMedia', {
  args: { page: Schema.String, text: Schema.String, baseVersion: Schema.Int },
  success: SpacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ page, text, baseVersion }: { readonly page: string; readonly text: string; readonly baseVersion: number }) =>
        client.invoke(spacesPageWrite, { page, text, baseVersion }).pipe(
          Effect.flatMap(written =>
            mediaRows(client, written.text).pipe(
              Effect.map(media => SpacesMessage.RemovedMedia({ text: written.text, version: written.version, rev: written.rev, media: [...media] })),
            ),
          ),
          Effect.match({
            onSuccess: message => message,
            onFailure: saveOutcome,
          }),
        )
    }),
  )
}

const styles = {
  spaces: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  tree: css.class({ margin: 0, padding: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', listStyle: 'none' }),
  /** A tree row is the whole pressable line; its own `padding-inline-start` carries the depth. */
  row: css.class({
    display: 'block',
    width: '100%',
    paddingBlock: 1,
    paddingInlineEnd: '1.75rem',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    overflowWrap: 'anywhere',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-open="true"]': { backgroundColor: 'bg-hover' },
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  page: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  title: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'xs', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  /** The body as characters: monospace, wrapped, never interpreted. */
  body: css.class({
    margin: 0,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    fontFamily: 'mono',
    fontSize: 'sm',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  editor: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm', color: 'fg-muted' }),
  textarea: css.class({
    minHeight: '160px',
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'sm',
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  sheet: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
  }),
  revisions: css.class({ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 0.5, listStyle: 'none' }),
  revision: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }),
  /** The media sheet: one row per line a page's body names, each with the picture its handle serves. */
  mediaSheet: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
  }),
  media: css.class({ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 1, listStyle: 'none' }),
  mediaRow: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, alignItems: 'flex-start' }),
  /** A thumbnail and a video both stop at the panel's width, so a wide picture never pans the page sideways. */
  thumb: css.class({ maxWidth: '100%', maxHeight: '12rem', borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'md' }),
  video: css.class({ maxWidth: '100%', borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'md' }),
  /** The rendered preview: prose only, and its own pictures stop at the panel's width like the thumbnails do. */
  preview: css.class({ display: 'flex', flexDirection: 'column', gap: 1, fontSize: 'sm', overflowWrap: 'anywhere', '& img': { maxWidth: '100%' } }),
}

const SpacesModel = Schema.Struct({
  spaces: Schema.Array(SpaceSummary),
  /** The space the tree belongs to; `''` until one is picked. */
  spaceId: Schema.String,
  pages: Schema.Array(PageSummary),
  /** The page whose body is open; `''` until one is opened. */
  pageId: Schema.String,
  /** The body as the last read or write returned it: what the edit box started from. */
  text: Schema.String,
  /** What the edit box holds, kept in this instance alone. */
  draft: Schema.String,
  /** The log position the read returned: `spaces.page.write`'s `baseVersion`. */
  version: Schema.Int,
  rev: Schema.Int,
  history: Schema.Array(PageRevision),
  historyOpen: Schema.Boolean,
  /** The revision whose restore waits for a second press, or null while none does. */
  confirmRev: Schema.NullOr(Schema.Int),
  /** The media the open page's body names, as the last `LoadMedia` resolved them. */
  media: Schema.Array(PageMedia),
  /** The media whose Remove waits for a second press, or `''` while none does. */
  confirmMedia: Schema.String,
  /** The largest file the artifact store takes (`artifacts.maxBytes`), as the last load read it. */
  mediaMaxBytes: Schema.Int,
  /** Whether the rendered preview of the draft is drawn beside the editor. */
  preview: Schema.Boolean,
  conflict: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  received: Schema.Boolean,
  busy: Schema.Boolean,
})

type SpacesModel = typeof SpacesModel.Type

const SpacesDef = Html.component({ name: 'Spaces', model: SpacesModel, message: SpacesMessage, events: IslandEvents })

/** `2026-11-29 14:02` in UTC: the same instant in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** One tree line: the page and how deep it sits, so a child's line is indented under its parent's. */
interface TreeRow {
  readonly page: PageSummary
  readonly depth: number
}

/**
 * The pages in tree order: each root first, its children under it, each level deeper. A page whose parent is missing
 * (removed elsewhere since the read) still draws, at the root of its own line, so no page disappears from the tree.
 */
const treeRows = (pages: ReadonlyArray<PageSummary>): ReadonlyArray<TreeRow> => {
  const byParent = new Map<string | null, Array<PageSummary>>()
  for (const page of pages) {
    const siblings = byParent.get(page.parentId) ?? []
    siblings.push(page)
    byParent.set(page.parentId, siblings)
  }
  for (const siblings of byParent.values()) siblings.sort((left, right) => left.position - right.position)
  const rows: Array<TreeRow> = []
  const walk = (parentId: string | null, depth: number): void => {
    for (const page of byParent.get(parentId) ?? []) {
      rows.push({ page, depth })
      walk(page.id, depth + 1)
    }
  }
  walk(null, 0)
  const drawn = new Set(rows.map(row => row.page.id))
  for (const page of pages) if (!drawn.has(page.id)) rows.push({ page, depth: 0 })
  return rows
}

/** The space a title names, for the tree's one heading. */
const spaceOf = (model: SpacesModel): SpaceSummary | undefined => model.spaces.find(space => space.id === model.spaceId)

/** The page whose body is open, or undefined when none is. */
const openPage = (model: SpacesModel): PageSummary | undefined => model.pages.find(page => page.id === model.pageId)

/** Where a line's text starts: one step per level, so a child reads under its parent. */
const indent = (depth: number): string => `padding-inline-start: ${1.75 + depth * 1.5}rem`

/** One tree line: the page's title, indented by its depth, pressed to read its body. */
const pageRow = SpacesDef.fragment((h, model: SpacesModel, row: TreeRow) =>
  h.li
    .key(row.page.id)
    .attr('data-page', row.page.path)
    .attr('data-page-depth', String(row.depth))
    .children(
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SpacesMessage.ClickedOpen({ page: row.page.path }) })
        .attr('data-page-open', row.page.path)
        .attr('data-open', String(row.page.id === model.pageId))
        .attr('style', indent(row.depth))
        .class(styles.row)
        .children(row.page.title),
    ),
)

/** One revision of the sheet: when, who, which kind, and the press that starts its rewind. */
const revisionRow = SpacesDef.fragment((h, model: SpacesModel, revision: PageRevision) =>
  h.li
    .key(String(revision.rev))
    .attr('data-revision', String(revision.rev))
    .class(styles.revision)
    .children(
      h.span.class(styles.facts).children(`rev ${revision.rev} · ${revision.kind} · ${revision.author} · ${moment(revision.at)}`),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SpacesMessage.ClickedRestore({ rev: revision.rev }) })
        .attr('data-revision-restore', String(revision.rev))
        .attr('aria-label', `Restore revision ${revision.rev}`)
        .class(buttonClasses.secondarySm)
        .children('Restore'),
    ),
)

/** The history sheet: the revisions of the open page, and the confirm a rewind waits for. */
const historySheet = SpacesDef.fragment((h, model: SpacesModel) =>
  h.div
    .attr('data-page-history', '')
    .class(styles.sheet)
    .children(
      h.p.class(panelClasses.note).children('Revisions of this page, newest first. A restore applies that text as a new revision; nothing is erased.'),
      model.history.length === 0
        ? h.p.attr('data-history-empty', '').class(panelClasses.note).children('This page has no revision yet.')
        : h.ul
            .attr('data-history-list', '')
            .class(styles.revisions)
            .children(...model.history.map(revision => revisionRow(h, model, revision))),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: SpacesMessage.ClosedHistory() })
          .attr('data-history-close', '')
          .class(buttonClasses.secondarySm)
          .children('Close history'),
      ),
    ),
)

/** The open page: its text as one escaped block, the edit box, and the two actions that change it. */
/** One media the page holds: its thumbnail (or player), its facts, and the Remove that waits for a second press. */
const mediaRowView = SpacesDef.fragment((h, model: SpacesModel, item: PageMedia) =>
  h.li
    .key(item.uri)
    .attr('data-media', item.uri)
    .class(styles.mediaRow)
    .children(
      item.src === ''
        ? h.span
            .attr('data-media-missing', '')
            .class(styles.facts)
            .children('The bytes this line names are gone, or the artifacts plugin is off: nothing to draw.')
        : item.mediaType.startsWith('video/')
          ? // A video is drawn through the read handle, which answers `Range`: the browser seeks without the whole file.
            h.video.attr('data-media-video', '').attr('src', item.src).attr('controls', '').attr('preload', 'metadata').class(styles.video)
          : h.img.attr('data-media-thumb', '').attr('src', item.src).attr('alt', item.name).class(styles.thumb),
      h.span
        .attr('data-media-facts', '')
        .class(styles.facts)
        .children(`${item.name} · ${item.mediaType === '' ? 'unknown type' : item.mediaType} · ${PageMediaText.sizeLabel(item.size)}`),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SpacesMessage.ClickedRemoveMedia({ uri: item.uri }) })
        .attr('data-media-remove', item.uri)
        .attr('aria-label', `Remove ${item.name} from the page`)
        .class(buttonClasses.secondarySm)
        .children('Remove'),
    ),
)

/** The media sheet: what this page holds, the Attach that adds one, and the empty state that names the button. */
const mediaSheet = SpacesDef.fragment((h, model: SpacesModel) =>
  h.div
    .attr('data-page-media-sheet', '')
    .class(styles.mediaSheet)
    .children(
      h.div.class(styles.head).children(
        h.h3.class(styles.title).children('Media'),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SpacesMessage.ClickedAttach() })
          .attr('data-page-attach', '')
          .class(buttonClasses.secondarySm)
          .children('Attach'),
      ),
      model.media.length === 0
        ? h.p
            .attr('data-media-empty', '')
            .class(panelClasses.note)
            .children('No media yet: Attach, or drop a file on this page, stores it as an artifact the page holds and appends the line that shows it.')
        : h.ul
            .attr('data-media-list', '')
            .class(styles.media)
            .children(...model.media.map(item => mediaRowView(h, model, item))),
    ),
)

/**
 * The rendered preview of the draft: `MarkdownParser`'s vocabulary has no raw HTML, so a body stays characters even here,
 * and each media line draws the bytes its read handle serves.
 */
const previewView = SpacesDef.fragment((h, model: SpacesModel) => {
  const document = PageMediaText.previewDocument(PageMediaText.previewSource(model.draft, model.media))
  return h.div
    .attr('data-page-preview', '')
    .class(styles.preview)
    .children(
      document === undefined
        ? h.p
            .attr('data-preview-refused', '')
            .class(panelClasses.note)
            .children('This text is outside what the preview draws (raw HTML, reference links, task lists): the editor keeps every character.')
        : Markdown.view(h, document, {
            views: {
              Image: (elements, image) => {
                const shown = model.media.find(entry => entry.src !== '' && entry.src === image.url)
                const label = image.alt === '' ? 'media' : image.alt
                if (shown === undefined) return elements.span.attr('data-preview-missing', '').class(styles.facts).children(`${label} (not stored yet)`)
                return shown.mediaType.startsWith('video/')
                  ? elements.video.attr('data-preview-video', '').attr('src', shown.src).attr('controls', '').attr('preload', 'metadata').class(styles.video)
                  : elements.img.attr('data-preview-image', '').attr('src', shown.src).attr('alt', label).class(styles.thumb)
              },
            },
          }),
    )
})

/** The open page: its text as one escaped block, the media it holds, the edit box and the actions that change it. */
const pageView = SpacesDef.fragment((h, model: SpacesModel, page: PageSummary) =>
  h.div
    .attr('data-spaces-page', page.path)
    .class(styles.page)
    // A file dropped anywhere on the page attaches, as the Attach button does: one path, whichever way the file arrives.
    .dropTarget({ accepts: ['Files'], dropEffect: 'copy' })
    .on('drop', ({ files }) => SpacesMessage.AttachedFiles({ files }))
    .children(
      h.div.class(styles.head).children(h.h2.class(styles.title).children(page.title), h.span.class(styles.facts).children(page.path)),
      h.pre.attr('data-page-text', '').class(styles.body).children(model.text),
      mediaSheet(h, model),
      h.label.class(styles.editor).children(
        'Page text',
        h.textarea
          .attr('data-page-draft', '')
          .attr('aria-label', `The text of ${page.title}`)
          .attr('rows', '12')
          .class(styles.textarea)
          .value(model.draft)
          .on('input', ({ value }) => SpacesMessage.TypedDraft({ value })),
      ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SpacesMessage.ClickedSave() })
          .attr('data-page-save', '')
          .class(buttonClasses.primarySm)
          .children('Save'),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SpacesMessage.ClickedHistory() })
          .attr('data-page-history-open', '')
          .class(buttonClasses.secondarySm)
          .children('History'),
        Button(h, { props: { type: 'button' }, onPress: SpacesMessage.ToggledPreview({ on: !model.preview }) })
          .attr('data-page-preview-toggle', '')
          .attr('aria-pressed', String(model.preview))
          .class(model.preview ? buttonClasses.primarySm : buttonClasses.secondarySm)
          .children('Preview'),
      ),
      model.preview ? previewView(h, model) : [],
      model.conflict === '' ? [] : h.p.attr('data-page-conflict', '').attr('role', 'alert').class(panelClasses.error).children(model.conflict),
      model.historyOpen ? historySheet(h, model) : [],
    ),
)

export const SpacesNoDeps = SpacesDef.make({
  init: $ =>
    $.set({
      received: false,
      spaces: [],
      spaceId: '',
      pages: [],
      pageId: '',
      text: '',
      draft: '',
      version: 0,
      rev: 0,
      history: [],
      historyOpen: false,
      confirmRev: null,
      media: [],
      confirmMedia: '',
      mediaMaxBytes: maxMediaBytes,
      preview: false,
      conflict: '',
      notice: '',
      error: '',
      busy: false,
    }).run(LoadSpaces.make()),
  update: {
    LoadedSpaces: ($, { spaces, mediaMaxBytes }) => {
      // The newest space opens its tree at once: a panel that asks for a second press to show anything is a dead screen.
      const first = spaces[0]
      const limit = mediaMaxBytes ?? maxMediaBytes
      return first === undefined
        ? $.evolve({ received: true, spaces: [], mediaMaxBytes: limit, busy: false })
        : $.evolve({ received: true, spaces: [...spaces], spaceId: first.id, mediaMaxBytes: limit, busy: true }).run(LoadTree.make({ space: first.id }))
    },
    LoadedTree: ($, { space, pages }) => $.evolve({ spaceId: space.id, pages: [...pages], pageId: '', busy: false, error: '' }),
    OpenedPage: ($, { page, text, version, rev, media }) =>
      $.evolve({
        pageId: page.id,
        text,
        draft: text,
        version,
        rev,
        busy: false,
        historyOpen: false,
        history: [],
        confirmRev: null,
        media: [...(media ?? [])],
        confirmMedia: '',
        preview: false,
        conflict: '',
        notice: '',
        error: '',
      }),
    TypedDraft: ($, { value }) => $.evolve({ draft: value }),
    ClickedSave: $ => {
      const page = openPage($.model)
      return page === undefined
        ? $.evolve({ error: 'Open a page before saving: a save carries the version its read returned.' })
        : $.evolve({ busy: true, error: '', conflict: '' }).run(SavePage.make({ page: page.path, text: $.model.draft, baseVersion: $.model.version }))
    },
    // A save rewrites the text, so the rows it no longer names go with it; the ones they share keep their handle.
    Saved: ($, { text, version, rev }) =>
      $.evolve({
        text,
        draft: text,
        version,
        rev,
        media: PageMediaText.kept(text, $.model.media),
        busy: false,
        conflict: '',
        notice: `Saved: the page is at revision ${rev}.`,
      }),
    Conflict: ($, { message }) => $.evolve({ busy: false, conflict: message }),
    ClickedHistory: $ => {
      const page = openPage($.model)
      return page === undefined
        ? $.evolve({ error: 'Open a page before reading its history.' })
        : $.evolve({ busy: true, historyOpen: true, confirmRev: null, error: '' }).run(LoadHistory.make({ page: page.path }))
    },
    LoadedHistory: ($, { revisions }) => $.evolve({ history: [...revisions], busy: false }),
    ClosedHistory: $ => $.evolve({ historyOpen: false, confirmRev: null }),
    ClickedRestore: ($, { rev }) =>
      $.evolve({ confirmRev: rev }).run(
        AskSpaces.make({
          kind: 'restore',
          title: `Restore revision ${rev}?`,
          body: "The page's text becomes that revision as a new edit, and anyone reading it now sees the rewind.",
          confirmLabel: `Restore revision ${rev}`,
        }),
      ),
    CancelledRestore: $ => $.evolve({ confirmRev: null }),
    ClickedRestoreConfirmed: $ => {
      const page = openPage($.model)
      const rev = $.model.confirmRev
      return page === undefined || rev === null
        ? $.evolve({ confirmRev: null, error: 'Open a page and pick a revision before restoring one.' })
        : $.evolve({ busy: true, error: '' }).run(RestorePage.make({ page: page.path, rev }))
    },
    Restored: ($, { text, rev }) =>
      $.evolve({
        text,
        draft: text,
        rev,
        media: PageMediaText.kept(text, $.model.media),
        busy: false,
        confirmRev: null,
        notice: `Restored: revision ${rev} carries the old text as a new edit.`,
      }),
    ClickedAttach: $ => {
      const page = openPage($.model)
      return page === undefined
        ? $.evolve({ error: 'Open a page before attaching media: the bytes belong to a page.' })
        : $.evolve({ error: '', notice: '' }).run(HtmlFiles.pick(picked => SpacesMessage.AttachedFiles({ files: picked.files }), { multiple: false }))
    },
    AttachedFiles: ($, { files }) => {
      const page = openPage($.model)
      const file = files[0]
      // A dismissed picker sends no file; a file over the artifact store's limit never leaves the browser.
      if (page === undefined || file === undefined) return $.evolve({ error: '' })
      if (file.size > $.model.mediaMaxBytes) return $.run(ReadMediaLimit.make({ file }))
      return $.evolve({ busy: true, error: '', notice: '' }).run(PutMedia.make({ page: page.path, file }))
    },
    ReadMediaLimit: ($, { file, limit }) => {
      const page = openPage($.model)
      if (page === undefined) return $.evolve({ mediaMaxBytes: limit })
      if (file.size > limit)
        return $.evolve({ mediaMaxBytes: limit, error: PageMediaText.tooLarge(file.name === '' ? 'that file' : file.name, file.size, limit) })
      return $.evolve({ mediaMaxBytes: limit, busy: true, error: '', notice: '' }).run(PutMedia.make({ page: page.path, file }))
    },
    AttachedMedia: ($, { name, text, version, rev, media }) =>
      $.evolve({
        text,
        // Unsaved typing stays, with the line this attach appended: the media landing never overwrites the draft.
        draft: draftAfterAttach($.model.draft, $.model.text, text),
        version,
        rev,
        media: [...media],
        busy: false,
        conflict: '',
        notice: `Attached ${name}: the page is at revision ${rev}.`,
      }),
    ClickedRemoveMedia: ($, { uri }) => {
      const name = $.model.media.find(item => item.uri === uri)?.name ?? uri
      return $.evolve({ confirmMedia: uri }).run(
        AskSpaces.make({
          kind: 'media',
          title: `Remove ${name} from the page?`,
          body: 'The line that shows it goes; the bytes stay held by the page until the page itself goes.',
          confirmLabel: `Remove ${name}`,
        }),
      )
    },
    CancelledRemoveMedia: $ => $.evolve({ confirmMedia: '' }),
    ClickedRemoveMediaConfirmed: $ => {
      const page = openPage($.model)
      const uri = $.model.confirmMedia
      return page === undefined || uri === ''
        ? $.evolve({ confirmMedia: '', error: 'Open a page and pick one of its media before removing it.' })
        : $.evolve({ busy: true, error: '' }).run(
            // The draft, not the saved text: a Remove edits what the person is writing, so their sentence is written too.
            RemoveMedia.make({ page: page.path, text: PageMediaText.without($.model.draft, uri), baseVersion: $.model.version }),
          )
    },
    RemovedMedia: ($, { text, version, rev, media }) =>
      $.evolve({
        text,
        draft: text,
        version,
        rev,
        media: [...media],
        busy: false,
        confirmMedia: '',
        conflict: '',
        notice: `Removed: the line is gone and the page is at revision ${rev}. The bytes stay held by the page until the page goes.`,
      }),
    ToggledPreview: ($, { on }) => $.evolve({ preview: on }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    ClickedSpace: ($, { space }) =>
      $.evolve({
        spaceId: space,
        pages: [],
        pageId: '',
        text: '',
        draft: '',
        media: [],
        confirmMedia: '',
        preview: false,
        conflict: '',
        notice: '',
        error: '',
        busy: true,
      }).run(LoadTree.make({ space })),
    ClickedOpen: ($, { page }) => $.evolve({ busy: true, error: '', conflict: '' }).run(OpenPage.make({ page })),
  },
  view: (h, model) => {
    const space = spaceOf(model)
    const page = openPage(model)
    return h.section
      .attr('id', 'spaces-panel')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(panelClasses.page)
      .children(
        PanelParts.header(h, {
          title: 'Spaces',
          count: model.error === '' && model.spaces.length > 0 ? model.spaces.length : undefined,
          subtitle: 'Shared pages a team keeps on the installation, and the pages of each.',
        }),
        model.error === ''
          ? h.p.attr('id', 'spaces-error').attr('data-spaces-error', '')
          : h.p.attr('id', 'spaces-error').attr('data-spaces-error', '').attr('role', 'alert').class(panelClasses.error).children(model.error),
        HintActions.buttons(h, model.error),
        model.notice === ''
          ? []
          : h.p.attr('id', 'spaces-notice').attr('data-spaces-notice', '').attr('role', 'status').class(panelClasses.note).children(model.notice),
        !model.received
          ? model.error === ''
            ? PanelParts.loading(h, { label: 'Reading spaces', marker: 'data-spaces-loading' })
            : []
          : model.spaces.length === 0
            ? model.error !== ''
              ? []
              : h.div.attr('data-spaces-empty', '').children(
                  PanelParts.empty(h, {
                    icon: panelIcons.box,
                    title: 'No space yet',
                    text: 'Make one for a repository from a terminal with notre spaces create, and its pages appear here.',
                  }),
                )
            : h.div
                .attr('data-spaces-list', '')
                .class(styles.spaces)
                .children(
                  ...model.spaces.map(entry =>
                    Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SpacesMessage.ClickedSpace({ space: entry.id }) })
                      .attr('data-space', entry.id)
                      .attr('aria-pressed', String(entry.id === model.spaceId))
                      .class(entry.id === model.spaceId ? buttonClasses.primarySm : buttonClasses.secondarySm)
                      .children(entry.title),
                  ),
                ),
        space === undefined ? [] : h.p.class(panelClasses.note).children(`${space.slug} · ${model.pages.length} page(s) · ${space.scope.kind} scope`),
        model.pages.length === 0
          ? []
          : h.ul
              .attr('data-spaces-tree', '')
              .class(styles.tree)
              .children(...treeRows(model.pages).map(row => pageRow(h, model, row))),
        page === undefined ? [] : pageView(h, model, page),
      )
  },
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const SpacesEvents = IslandEvents

/** Spaces on Effect UI: its reads and writes all run through the page's connection. */
export const Spaces = SpacesNoDeps.pipe(
  Component.provide([
    LoadSpaces.layer,
    LoadTree.layer,
    OpenPage.layer,
    SavePage.layer,
    LoadHistory.layer,
    RestorePage.layer,
    ReadMediaLimit.layer,
    PutMedia.layer,
    RemoveMedia.layer,
    AskSpaces.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: Spaces, events: SpacesEvents } satisfies IslandModule
