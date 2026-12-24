import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { inlineError, srOnly } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Option, Schema } from 'effect'
import { artifactsDeliver, DeliveredFile } from '../contracts.ts'
import { FileFacts, saveFile } from './file-preview-content.ts'

/**
 * The files an agent handed over, under its `artifacts.deliver` call (`timeline.card:artifacts.deliver`): one row a
 * file. Pressing the row opens the File preview panel beside the thread; Download, a button of its own next to it, saves
 * the file. After Claude's file card (name, kind and Download; the preview opens at the side) and Slack's file message
 * (several files in one message, the rest behind one line).
 *
 * The card draws from the call's result the slot hands it, so a thread full of cards reads nothing until a press.
 */

/** How many files the card shows before "Show N more". One file more is drawn: its row takes the place of the line that would hide it. */
const shownFiles = 4

const decodeDelivered = Schema.decodeUnknownOption(Schema.fromJsonString(artifactsDeliver.output))

export const FileCardMessage = UiSchema.TaggedEnum({
  /** What the slot handed the card: the call's thread and the files it stored, none while it runs or when it failed. */
  Loaded: { threadId: Schema.String, files: Schema.Array(DeliveredFile) },
  PressedFile: { id: Schema.String, name: Schema.String },
  PressedDownload: { id: Schema.String, name: Schema.String },
  Saved: { name: Schema.String },
  SaveFailed: { name: Schema.String, message: Schema.String },
  PressedMore: {},
})

/** The delivered files, from the call's result the slot hands the card (`IslandParams`): no request. */
export class LoadFiles extends Command.Service<LoadFiles>()('file-card/Load', { args: {}, success: FileCardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      const output = params['isError'] === 'true' ? '' : (params['output'] ?? '')
      const files = Option.match(decodeDelivered(output), { onNone: () => [], onSome: delivered => delivered.files })
      return () => Effect.succeed(FileCardMessage.Loaded({ threadId: params['threadId'] ?? '', files }))
    }),
  )
}

/** Signs a link for one file and starts the browser's download. */
export class SaveDelivered extends Command.Service<SaveDelivered>()('file-card/Save', {
  args: { id: Schema.String, name: Schema.String },
  success: FileCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (file: { readonly id: string; readonly name: string }) =>
        saveFile(file).pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: () => FileCardMessage.Saved({ name: file.name }),
            onFailure: error => FileCardMessage.SaveFailed({ name: file.name, message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  card: css.class({
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '560px',
    marginBlock: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    overflow: 'hidden',
  }),
  list: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    paddingInlineEnd: '8px',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  open: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    flex: '1 1 auto',
    minWidth: 0,
    minHeight: '56px',
    paddingBlock: 1,
    paddingInlineStart: '10px',
    paddingInlineEnd: '4px',
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  icon: css.class({ display: 'inline-flex', flex: 'none', color: 'fg-muted' }),
  words: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 auto', minWidth: 0 }),
  name: css.class({ fontSize: 'md', fontWeight: 'medium', lineHeight: 'tight', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', lineHeight: 'tight', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  note: css.class({ color: 'fg-muted', fontSize: 'sm', lineHeight: 'tight', overflowWrap: 'anywhere' }),
  preview: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, flex: 'none', color: 'fg-muted', fontSize: 'sm' }),
  wideWord: css.class({ phone: { display: 'none' }, paneNarrow: { display: 'none' } }),
  more: css.class({
    display: 'block',
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '36px',
    paddingInline: 1.25,
    border: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
}

const FileCardModel = Schema.Struct({
  threadId: Schema.String,
  files: Schema.Array(DeliveredFile),
  all: Schema.Boolean,
  /** The names whose link is being signed: their button waits. */
  saving: Schema.Array(Schema.String),
  /** What the last press said to a screen reader. */
  said: Schema.String,
  error: Schema.String,
})
type FileCardModel = typeof FileCardModel.Type

const FileCardDef = Html.component({ name: 'FileCard', model: FileCardModel, message: FileCardMessage, events: IslandEvents })

/** Where a file came from, said only when its name does not already: a renamed copy, or a file from deep in a folder. */
const factsOf = (file: DeliveredFile): string => {
  const from = file.source === null || (file.source.split(/[\\/]/u).at(-1) ?? '') === file.name ? '' : ` · from ${file.source}`
  return `${FileFacts.line(file)}${from}`
}

/** Says the row opens a preview; a file nothing previews opens its details and promises none. */
const previewCue = FileCardDef.fragment(h =>
  h.span
    .attr('data-file-cue', '')
    .attr('aria-hidden', 'true')
    .class(styles.preview)
    .children(h.span.class(styles.wideWord).children('Preview'), h.span.class(iconMasks.chevron)),
)

const fileRow = FileCardDef.fragment((h, model: FileCardModel, file: DeliveredFile) =>
  h.li
    .key(`${file.id}:${file.name}`)
    .attr('data-file-row', file.name)
    .class(styles.row)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-file-open', file.id)
        .attr('data-tip', file.source ?? file.name)
        .class(styles.open)
        .on('click', FileCardMessage.PressedFile({ id: file.id, name: file.name }))
        .children(
          h.span
            .class(styles.icon)
            .attr('aria-hidden', 'true')
            .children(h.span.class(FileFacts.icon(FileFacts.kindOf(file)))),
          h.span
            .class(styles.words)
            .children(
              h.span.class(styles.name).children(file.name),
              file.note !== null && h.span.attr('data-file-note', '').class(styles.note).children(file.note),
              h.span.attr('data-file-facts', '').class(styles.facts).children(factsOf(file)),
            ),
          FileFacts.kindOf(file) !== 'file' && previewCue(h),
        ),
      Button(h, {
        props: { type: 'button', disabled: model.saving.includes(file.name) },
        onPress: FileCardMessage.PressedDownload({ id: file.id, name: file.name }),
      })
        .attr('data-file-download', file.id)
        .attr('aria-label', `Download ${file.name}`)
        .class(buttonClasses.secondarySm)
        .children(h.span.class(iconMasks.download).attr('aria-hidden', 'true'), h.span.class(styles.wideWord).children('Download')),
    ),
)

export const FileCardNoDeps = FileCardDef.make({
  init: $ => $.set({ threadId: '', files: [], all: false, saving: [], said: '', error: '' }).run(LoadFiles.make()),
  update: {
    Loaded: ($, { threadId, files }) => $.evolve({ threadId, files }),
    PressedFile: ($, { id, name }) => $.emit(IslandEvents.RunCommand({ command: 'artifacts.preview', input: { threadId: $.model.threadId, id, name } })),
    PressedDownload: ($, { id, name }) => $.evolve({ saving: [...$.model.saving, name], error: '', said: '' }).run(SaveDelivered.make({ id, name })),
    Saved: ($, { name }) => $.evolve({ saving: $.model.saving.filter(each => each !== name), said: `Downloading ${name}` }),
    SaveFailed: ($, { name, message }) =>
      $.evolve({ saving: $.model.saving.filter(each => each !== name), error: `${name} could not be downloaded: ${message}` }),
    PressedMore: $ => $.evolve({ all: true }),
  },
  view: (h, model: FileCardModel) => {
    if (model.files.length === 0) return h.span.attr('data-file-card', 'none')
    const shown = model.all || model.files.length === shownFiles + 1 ? model.files : model.files.slice(0, shownFiles)
    const hidden = model.files.length - shown.length
    return h.div
      .attr('data-file-card', String(model.files.length))
      .attr('role', 'group')
      .attr('aria-label', model.files.length === 1 ? 'Delivered file' : `${model.files.length} delivered files`)
      .class(styles.card)
      .children(
        h.ul.class(styles.list).children(...shown.map(file => fileRow(h, model, file))),
        hidden > 0 &&
          h.button
            .attr('type', 'button')
            .attr('data-file-more', '')
            .class(styles.more)
            .on('click', FileCardMessage.PressedMore())
            .children(`Show ${hidden} more`),
        h.span.attr('role', 'status').class(srOnly).children(model.said),
        model.error !== '' && h.p.attr('role', 'alert').class(inlineError).children(model.error),
      )
  },
})

export const FileCard = FileCardNoDeps.pipe(Component.provide([LoadFiles.layer, SaveDelivered.layer], { local: true }))

export default { component: FileCard, events: IslandEvents } satisfies IslandModule
