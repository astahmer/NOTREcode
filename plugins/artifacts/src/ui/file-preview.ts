import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { CodeView, defaultHighlightMax } from '@notrecode/web-plugin/code-view'
import { inlineError, srOnly } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { Effect, Schema } from 'effect'
import { filePreviewParams } from '../ui-metadata.ts'
import { ArtifactPreview, FileFacts, previewContent, previewLimit, readPreview, saveFile } from './file-preview-content.ts'

/**
 * The File preview panel: one delivered file beside its thread. After Claude's artifact pane (the file at the side, a
 * rendered and a source view, Copy and Download at the top) and GitHub's file page (Preview · Code). Markdown is
 * rendered, a page runs in the sandboxed frame, a CSV or TSV file is a table, a PDF opens in the browser's own viewer, text and code draw in the shared
 * code view; anything else says what it is and offers its download.
 */

const FileView = Schema.Literals(['rendered', 'source'])

export const FilePreviewMessage = UiSchema.TaggedEnum({
  Loaded: { preview: ArtifactPreview },
  Failed: { name: Schema.String, message: Schema.String },
  PressedRetry: {},
  PickedView: { view: FileView },
  PressedCopy: {},
  Copied: { done: Schema.Boolean },
  PressedDownload: {},
  Saved: {},
  SaveFailed: { message: Schema.String },
  /** The code view tells its places and its width; nothing here follows them. */
  CodeMoved: {},
})

/** Reads the file the panel's params name. */
export class LoadFile extends Command.Service<LoadFile>()('file-preview/Load', { args: {}, success: FilePreviewMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      const id = params[filePreviewParams.id] ?? ''
      const given = params[filePreviewParams.name] ?? ''
      const name = given === '' ? undefined : given
      return () =>
        id === ''
          ? Effect.succeed(FilePreviewMessage.Failed({ name: '', message: 'This panel names no file. Press a delivered file in a thread to open it here.' }))
          : readPreview({ id, name }).pipe(
              Effect.provideService(KernelClient, client),
              Effect.match({
                onSuccess: preview => FilePreviewMessage.Loaded({ preview }),
                onFailure: error => FilePreviewMessage.Failed({ name: given, message: describeError(error) }),
              }),
            )
    }),
  )
}

export class CopySource extends Command.Service<CopySource>()('file-preview/Copy', { args: { text: Schema.String }, success: FilePreviewMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }) => copyText(text).pipe(Effect.map(done => FilePreviewMessage.Copied({ done })))),
  )
}

export class SavePreviewed extends Command.Service<SavePreviewed>()('file-preview/Save', {
  args: { id: Schema.String, name: Schema.String },
  success: FilePreviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (file: { readonly id: string; readonly name: string }) =>
        saveFile(file).pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: () => FilePreviewMessage.Saved(),
            onFailure: error => FilePreviewMessage.SaveFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  root: css.class({ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, color: 'fg' }),
  top: css.class({
    flex: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 3,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    paneNarrow: { paddingInline: 1.5 },
    phone: { paddingInline: 1.5 },
  }),
  bar: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  barActions: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  body: css.class({ flex: '1 1 auto', minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column' }),
  padded: css.class({ padding: 3, paneNarrow: { padding: 1.5 }, phone: { padding: 1.5 } }),
  markdown: css.class({
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '760px',
    marginInline: 'auto',
    padding: 3,
    paneNarrow: { padding: 1.5 },
    phone: { padding: 1.5 },
  }),
  image: css.class({ display: 'block', maxWidth: '100%', margin: 'auto', objectFit: 'contain' }),
  frame: css.class({ display: 'block', flex: '1 1 auto', width: '100%', minHeight: 0, borderWidth: 0, backgroundColor: 'bg' }),
  code: css.class({ position: 'relative', flex: '1 1 auto', minHeight: 0, overflow: 'auto', fontFamily: 'mono', fontSize: 'xs', backgroundColor: 'bg-code' }),
  bare: css.class({ margin: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5, padding: 3, textAlign: 'center' }),
  bareIcon: css.class({ display: 'inline-flex', color: 'fg-muted', transform: 'scale(1.75)', marginBlockEnd: '8px' }),
}

const FilePreviewModel = Schema.Struct({
  /** The file as read; `null` until the read answers. */
  preview: Schema.NullOr(ArtifactPreview),
  /** The name to show when the read failed. */
  name: Schema.String,
  error: Schema.String,
  view: FileView,
  copied: Schema.Boolean,
  saving: Schema.Boolean,
  /** Why the last Copy or Download did not work. */
  actionError: Schema.String,
  said: Schema.String,
})
type FilePreviewModel = typeof FilePreviewModel.Type

const FilePreviewDef = Html.component({ name: 'FilePreview', model: FilePreviewModel, message: FilePreviewMessage, events: IslandEvents })

/** A file nothing here draws: its body is a large Download, so the header repeats none. */
const isBare = (preview: ArtifactPreview): boolean => preview.kind === 'file' || (preview.kind === 'pdf' && preview.src === null)

/** A file with two faces: the rendered one and the text it is written in. */
const hasSource = (preview: ArtifactPreview): boolean => preview.kind === 'markdown' || preview.kind === 'html' || preview.kind === 'table'

const downloadButton = FilePreviewDef.fragment((h, model: FilePreviewModel) =>
  Button(h, { props: { type: 'button', disabled: model.saving }, onPress: FilePreviewMessage.PressedDownload() })
    .attr('data-file-preview-download', '')
    .class(buttonClasses.primarySm)
    .children(h.span.class(iconMasks.download).attr('aria-hidden', 'true'), 'Download'),
)

const actions = FilePreviewDef.fragment((h, model: FilePreviewModel, preview: ArtifactPreview) => [
  // A shortened read is not the file: only its download gives the whole of it.
  preview.text !== null &&
    !preview.truncated &&
    Button(h, { props: { type: 'button' }, onPress: FilePreviewMessage.PressedCopy() })
      .attr('data-file-preview-copy', '')
      .class(buttonClasses.secondarySm)
      .children(h.span.class(model.copied ? iconMasks.check : iconMasks.copy).attr('aria-hidden', 'true'), model.copied ? 'Copied' : 'Copy'),
  !isBare(preview) && downloadButton(h, model),
])

const sourceView = FilePreviewDef.fragment((h, preview: ArtifactPreview) =>
  h.div
    .key(`source:${preview.id}`)
    .attr('data-file-preview-source', '')
    .class(styles.code)
    .onMount(
      CodeView({
        path: preview.name,
        // The same text on both sides: a file as it is, not a diff that adds every line.
        base: preview.text ?? '',
        head: preview.text ?? '',
        layout: 'unified',
        side: 'head',
        line: 0,
        reveal: 0,
        chunk: { count: 0, delta: 0 },
        search: 0,
        collapse: false,
        marks: [],
        highlightMax: defaultHighlightMax,
      }).pipe(Mount.map(() => FilePreviewMessage.CodeMoved())),
    ),
)

/** What a file nothing here can draw shows: what it is, and its download. */
const bare = FilePreviewDef.fragment((h, model: FilePreviewModel, preview: ArtifactPreview) =>
  h.div
    .attr('data-file-preview-none', '')
    .class(styles.bare)
    .children(
      h.span
        .class(styles.bareIcon)
        .attr('aria-hidden', 'true')
        .children(h.span.class(FileFacts.icon(preview.kind))),
      h.p.class(styles.note).children(preview.kind === 'pdf' ? 'This page cannot show the PDF. Download it to read it.' : 'No preview for this kind of file.'),
      Button(h, { props: { type: 'button', disabled: model.saving }, onPress: FilePreviewMessage.PressedDownload() })
        .attr('data-file-preview-download-large', '')
        .class(buttonClasses.primary)
        .children(h.span.class(iconMasks.download).attr('aria-hidden', 'true'), `Download ${preview.name}`),
    ),
)

const body = FilePreviewDef.fragment((h, model: FilePreviewModel, preview: ArtifactPreview) => {
  if (preview.kind === 'text' || (hasSource(preview) && model.view === 'source')) return sourceView(h, preview)
  return (
    previewContent(h, preview, { marker: 'data-file-preview', classes: { image: styles.image, markdown: styles.markdown, frame: styles.frame } }) ??
    bare(h, model, preview)
  )
})

export const FilePreviewNoDeps = FilePreviewDef.make({
  init: $ => $.set({ preview: null, name: '', error: '', view: 'rendered', copied: false, saving: false, actionError: '', said: '' }).run(LoadFile.make()),
  update: {
    Loaded: ($, { preview }) => $.evolve({ preview, name: preview.name, error: '' }).emit(IslandEvents.TitleChanged({ title: preview.name })),
    Failed: ($, { name, message }) => $.evolve({ name, error: message }),
    PressedRetry: $ => $.evolve({ error: '' }).run(LoadFile.make()),
    PickedView: ($, { view }) => $.evolve({ view }),
    PressedCopy: $ => {
      const text = $.model.preview?.text ?? null
      return text === null ? $ : $.evolve({ copied: false, actionError: '', said: '' }).run(CopySource.make({ text }))
    },
    Copied: ($, { done }) =>
      $.evolve(done ? { copied: true, said: 'Copied' } : { actionError: 'The browser refused the copy. Open Source and select the text by hand.' }),
    PressedDownload: $ => {
      const { preview } = $.model
      return preview === null ? $ : $.evolve({ saving: true, actionError: '', said: '' }).run(SavePreviewed.make({ id: preview.id, name: preview.name }))
    },
    Saved: $ => $.evolve({ saving: false, said: 'Downloading' }),
    SaveFailed: ($, { message }) => $.evolve({ saving: false, actionError: `The file could not be downloaded: ${message}` }),
    CodeMoved: $ => $,
  },
  view: (h, model: FilePreviewModel) => {
    const { preview } = model
    // The pane keeps its header while the file is read and when the read failed, so nothing jumps once it is there.
    if (model.error !== '' || preview === null)
      return h.div
        .attr('data-file-preview', model.error === '' ? 'loading' : 'failed')
        .class(styles.root)
        .children(
          h.div.class(styles.top).children(PanelParts.header(h, { title: model.name === '' ? 'File preview' : model.name })),
          h.div.class(styles.padded).children(
            model.error === ''
              ? PanelParts.loading(h, { label: 'Reading the file', rows: 6 })
              : PanelParts.error(h, {
                  message: model.name === '' ? model.error : `${model.name}: ${model.error}`,
                  recovery: 'Retry reads the file again. If it was deleted, ask the agent to hand it over once more.',
                  action: { label: 'Retry', onPress: FilePreviewMessage.PressedRetry() },
                }),
          ),
        )
    return h.div
      .attr('data-file-preview', preview.kind)
      .class(styles.root)
      .children(
        h.div.class(styles.top).children(
          PanelParts.header(h, {
            title: preview.name,
            subtitle: FileFacts.line({ name: preview.name, mediaType: preview.artifact.mediaType, size: preview.artifact.size }),
            // A file with two faces has its own bar below, so its name keeps the whole first row.
            actions: hasSource(preview) ? [] : actions(h, model, preview),
          }),
          hasSource(preview) &&
            h.div.class(styles.bar).children(
              PanelParts.segmented(h, {
                label: 'How the file is shown',
                value: model.view,
                options: [
                  { value: 'rendered', label: preview.kind === 'table' ? 'Table' : 'Rendered' },
                  { value: 'source', label: 'Source' },
                ],
                marker: 'data-file-preview-view',
                onPick: view => FilePreviewMessage.PickedView({ view }),
              }),
              h.div.class(styles.barActions).children(...actions(h, model, preview)),
            ),
          preview.truncated &&
            h.p
              .attr('data-file-preview-truncated', '')
              .class(styles.note)
              .children(`Showing the first ${previewLimit(preview.kind).toLocaleString('en')} characters. Download for the whole file.`),
          model.actionError !== '' && h.p.attr('role', 'alert').class(inlineError).children(model.actionError),
          h.span.attr('role', 'status').class(srOnly).children(model.said),
        ),
        h.div.class(styles.body).children(body(h, model, preview)),
      )
  },
})

/** Per instance: each panel reads its own params. */
export const FilePreview = FilePreviewNoDeps.pipe(Component.provide([LoadFile.layer, CopySource.layer, SavePreviewed.layer], { local: true }))

export default { component: FilePreview, events: IslandEvents } satisfies IslandModule
