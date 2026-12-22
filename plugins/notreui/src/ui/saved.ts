import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { KernelClient } from '@notrecode/web-plugin/client'
import { srOnly } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Layer, Schema, Stream } from 'effect'
import { notreuiSavedList, notreuiSavedRemove, notreuiSavedSave, SavedCard } from '../contracts.ts'
import { evaluateProgram } from '../lang/evaluate.ts'
import { CardChrome, CardState } from './card-chrome.ts'
import { renderValue } from './render.ts'

const { classes: chromeClasses, expandDialog } = CardChrome

/**
 * The Saved cards panel: the cards a person pinned or imported, across threads (`notreui.saved.*`), newest first.
 * Search runs on the server (title and program, case-insensitive), so the rows are the ones `notre notreui saved list
 * --search` prints. A row opens read-only in a dialog (the card drawn locked, with the variables it was pinned with),
 * copies its program as a `<!--notreui … -->` comment, or is deleted after the page asks. Import takes a pasted program
 * (bare, in its comment, or in a ```` ```notreui ```` / ```` ```ui ```` fence), refuses one that draws nothing, and saves it.
 */

/** This panel's shareable state: its search (`p.notreui.<panel>.q`). */
export const savedUrl = PanelUrl.make({ plugin: 'notreui', fields: { q: Schema.String }, defaults: { q: '' } })

export const SavedMessage = UiSchema.TaggedEnum({
  Loaded: { cards: Schema.Array(SavedCard) },
  Failed: { message: Schema.String },
  /** The search the address bar carries: as the panel opens, and on Back or Forward. */
  ReadUrl: { q: Schema.String },
  TypedQuery: { value: Schema.String },
  Retry: {},
  Opened: { id: Schema.String },
  Closed: {},
  SetUi: { key: Schema.String, value: Schema.Json },
  Ignored: {},
  CopyAsked: { id: Schema.String },
  CopyText: { text: Schema.String },
  Copied: { ok: Schema.Boolean, what: Schema.String },
  RemoveAsked: { id: Schema.String },
  RemoveCancelled: {},
  RemoveConfirmed: { id: Schema.String },
  Removed: { id: Schema.String },
  ImportToggled: {},
  TypedImport: { value: Schema.String },
  ImportAsked: {},
  Imported: { card: SavedCard },
})
export type SavedMessage = typeof SavedMessage.Type

const SavedModel = Schema.Struct({
  cards: Schema.Array(SavedCard),
  /** No list has answered yet: the panel says so rather than claiming there are none. */
  loading: Schema.Boolean,
  query: Schema.String,
  openId: Schema.String,
  ui: Schema.Record(Schema.String, Schema.Json),
  busy: Schema.Boolean,
  importing: Schema.Boolean,
  importText: Schema.String,
  importError: Schema.String,
  notice: Schema.String,
  error: Schema.String,
})
type SavedModel = typeof SavedModel.Type

const styles = {
  rowTitle: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg', overflowWrap: 'anywhere' }),
  rowMeta: css.class({ margin: 0, fontSize: 'xs', color: 'fg-muted' }),
  textarea: css.class({
    minHeight: '140px',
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
}

/**
 * The program inside a pasted `<!--notreui … -->` comment (what Copy program writes) or upstream rune-betterui's
 * `<!--betterui … -->`, or inside a fence (```` ```notreui ````, ```` ```betterui ```` or ```` ```ui ````, as older copies
 * and upstream's Rune UI wrote it), or the paste itself.
 */
const unwrap = (paste: string): string => {
  const commented = /^\s*<!--\s*(?:notreui|betterui)\b([\s\S]*?)-->\s*$/iu.exec(paste)
  if (commented !== null) return (commented[1] ?? '').trim()
  const fenced = /^\s*(`{3,})[ \t]*(?:notreui|betterui|ui)?[ \t]*\n([\s\S]*?)\n\1\s*$/u.exec(paste)
  return (fenced?.[2] ?? paste).trim()
}

const when = (createdAt: number): string => new Date(createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

// ---------------------------------------------------------------- commands

export class LoadSaved extends Command.Service<LoadSaved>()('notreui/SavedLoad', { args: { search: Schema.String }, success: SavedMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ search }: { readonly search: string }) =>
        client.invoke(notreuiSavedList, search.trim() === '' ? {} : { search: search.trim() }).pipe(
          Effect.match({
            onSuccess: list => SavedMessage.Loaded({ cards: list.cards }),
            onFailure: error => SavedMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class AskRemove extends Command.Service<AskRemove>()('notreui/SavedAskRemove', {
  args: { id: Schema.String, title: Schema.String },
  success: SavedMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, title }: { readonly id: string; readonly title: string }) =>
        askPerson<SavedMessage>(dialogs, {
          plugin: 'notreui',
          title: `Delete “${title}”?`,
          body: 'The saved card is gone for good. The card in its thread stays as it is.',
          confirmLabel: 'Delete it',
          tone: 'danger',
          yes: SavedMessage.RemoveConfirmed({ id }),
          no: SavedMessage.RemoveCancelled(),
          busy: message => SavedMessage.Failed({ message }),
        })
    }),
  )
}

export class RemoveSaved extends Command.Service<RemoveSaved>()('notreui/SavedRemove', { args: { id: Schema.String }, success: SavedMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(notreuiSavedRemove, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => SavedMessage.Removed({ id }),
            onFailure: error => (error._tag === 'NotreUiNotFound' ? SavedMessage.Removed({ id }) : SavedMessage.Failed({ message: describeError(error) })),
          }),
        )
    }),
  )
}

export class ImportCard extends Command.Service<ImportCard>()('notreui/SavedImport', { args: { source: Schema.String }, success: SavedMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source }: { readonly source: string }) =>
        client.invoke(notreuiSavedSave, { source }).pipe(
          Effect.match({
            onSuccess: card => SavedMessage.Imported({ card }),
            onFailure: error => SavedMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class CopyProgram extends Command.Service<CopyProgram>()('notreui/SavedCopy', {
  args: { text: Schema.String, what: Schema.String },
  success: SavedMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text, what }: { readonly text: string; readonly what: string }) => Effect.map(copyText(text), ok => SavedMessage.Copied({ ok, what }))),
  )
}

// ---------------------------------------------------------------- view

const SavedDef = Html.component({ name: 'NotreUiSaved', model: SavedModel, message: SavedMessage, events: IslandEvents })

const cardOf = (model: SavedModel, id: string): SavedCard | undefined => model.cards.find(card => card.id === id)

/** A saved card drawn read-only: locked, with the variables it was pinned with; tabs and pages still turn. */
const readOnly = SavedDef.fragment((h, model: SavedModel, card: SavedCard) => {
  const evaluation = evaluateProgram(CardState.program(card.source), { card: { vars: card.vars, initials: {} }, shared: { vars: {}, initials: {} } })
  const drawn = renderValue<SavedMessage>(
    {
      h,
      locked: true,
      answered: [],
      ui: key => model.ui[key],
      setUi: (key, value) => SavedMessage.SetUi({ key, value }),
      act: () => SavedMessage.Ignored(),
      bind: () => SavedMessage.Ignored(),
      copy: text => SavedMessage.CopyText({ text }),
    },
    evaluation.root,
    `saved/${card.id}`,
  )
  return drawn.length === 0 ? [h.pre.class(chromeClasses.code).children(card.source)] : drawn
})

const row = SavedDef.fragment((h, model: SavedModel, card: SavedCard) =>
  h.li
    .attr('data-notreui-saved', card.id)
    .class(panelClasses.row)
    .children(
      h.div
        .class(panelClasses.rowMain)
        .children(
          h.p.class(styles.rowTitle).children(card.title),
          h.p.class(styles.rowMeta).children(`Saved ${when(card.createdAt)}${card.threadId === null ? ' · imported' : ''}`),
        ),
      h.div.class(panelClasses.rowActions).children(
        Button(h, { props: { type: 'button' }, onPress: SavedMessage.Opened({ id: card.id }) })
          .attr('data-notreui-saved-action', 'open')
          .class(buttonClasses.secondarySm)
          .children('Open'),
        Button(h, { props: { type: 'button' }, onPress: SavedMessage.CopyAsked({ id: card.id }) })
          .attr('data-notreui-saved-action', 'copy')
          .class(buttonClasses.secondarySm)
          .children('Copy program'),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SavedMessage.RemoveAsked({ id: card.id }) })
          .attr('data-notreui-saved-action', 'delete')
          .class(buttonClasses.danger)
          .children('Delete'),
      ),
    ),
)

const importForm = SavedDef.fragment((h, model: SavedModel) => {
  const source = unwrap(model.importText)
  const evaluation = source === '' ? null : evaluateProgram(CardState.program(source), { card: { vars: {}, initials: {} }, shared: { vars: {}, initials: {} } })
  const draws = evaluation !== null && CardState.draws(evaluation.root)
  return h.div
    .attr('data-notreui-import', '')
    .class(panelClasses.card)
    .children(
      h.h2.class(panelClasses.sectionTitle).children('Import a card'),
      h.label.class(panelClasses.field).children(
        'Program',
        h.textarea
          .attr('data-notreui-import-text', '')
          .attr('aria-label', 'NOTREui program to import')
          .attr('rows', '8')
          .attr('placeholder', '<!--notreui\nroot = Card("Title", [Text("…")])\n-->')
          .class(styles.textarea)
          .value(model.importText)
          .on('input', ({ value }) => SavedMessage.TypedImport({ value })),
      ),
      // The preview: what Save keeps, drawn locked.
      draws &&
        evaluation !== null &&
        h.div
          .attr('data-notreui-import-preview', '')
          .children(...readOnly(h, model, { id: 'import', title: '', source, vars: {}, threadId: null, createdAt: 0 })),
      model.importError !== '' && h.p.class(panelClasses.error).attr('role', 'alert').children(model.importError),
      h.div.class(panelClasses.rowActions).children(
        Button(h, { props: { type: 'button', disabled: model.busy || source === '' }, onPress: SavedMessage.ImportAsked() })
          .attr('data-notreui-saved-action', 'import-save')
          .class(buttonClasses.primarySm)
          .children('Save card'),
        Button(h, { props: { type: 'button' }, onPress: SavedMessage.ImportToggled() })
          .class(buttonClasses.secondarySm)
          .children('Cancel'),
      ),
    )
})

export const SavedNoDeps = SavedDef.make({
  init: $ =>
    $.set({
      cards: [],
      loading: true,
      query: '',
      openId: '',
      ui: {},
      busy: false,
      importing: false,
      importText: '',
      importError: '',
      notice: '',
      error: '',
    }).run(savedUrl.load(values => SavedMessage.ReadUrl(values))),
  update: {
    Loaded: ($, { cards }) => $.set({ ...$.model, cards: [...cards], loading: false, busy: false, error: '' }),
    Failed: ($, { message }) => $.set({ ...$.model, loading: false, busy: false, error: message, notice: '' }),
    ReadUrl: ($, { q }) => $.set({ ...$.model, query: q, error: '' }).run(LoadSaved.make({ search: q })),
    TypedQuery: ($, { value }) => $.set({ ...$.model, query: value, error: '' }).run(savedUrl.save({ q: value }), LoadSaved.make({ search: value })),
    Retry: $ => $.set({ ...$.model, loading: true, error: '' }).run(LoadSaved.make({ search: $.model.query })),
    Opened: ($, { id }) => $.set({ ...$.model, openId: id }),
    Closed: $ => $.set({ ...$.model, openId: '' }),
    SetUi: ($, { key, value }) => $.set({ ...$.model, ui: { ...$.model.ui, [key]: value } }),
    Ignored: $ => $.set($.model),
    CopyAsked: ($, { id }) => {
      const card = cardOf($.model, id)
      return card === undefined
        ? $.set($.model)
        : $.set($.model).run(CopyProgram.make({ text: CardState.comment(card.source), what: `Copied “${card.title}” as a program` }))
    },
    CopyText: ($, { text }) => $.set($.model).run(CopyProgram.make({ text, what: 'Copied' })),
    Copied: ($, { ok, what }) => $.set({ ...$.model, notice: ok ? what : '', error: ok ? '' : 'The clipboard is not available on this page.' }),
    RemoveAsked: ($, { id }) => {
      const card = cardOf($.model, id)
      return card === undefined ? $.set($.model) : $.set({ ...$.model, notice: '', error: '' }).run(AskRemove.make({ id, title: card.title }))
    },
    RemoveCancelled: $ => $.set($.model),
    RemoveConfirmed: ($, { id }) => $.set({ ...$.model, busy: true }).run(RemoveSaved.make({ id })),
    Removed: ($, { id }) =>
      $.set({
        ...$.model,
        busy: false,
        cards: $.model.cards.filter(card => card.id !== id),
        openId: $.model.openId === id ? '' : $.model.openId,
        notice: 'Deleted.',
      }),
    ImportToggled: $ => $.set({ ...$.model, importing: !$.model.importing, importText: '', importError: '' }),
    TypedImport: ($, { value }) => $.set({ ...$.model, importText: value, importError: '' }),
    ImportAsked: $ => {
      const source = unwrap($.model.importText)
      const root = evaluateProgram(CardState.program(source), { card: { vars: {}, initials: {} }, shared: { vars: {}, initials: {} } }).root
      if (source === '' || !CardState.draws(root)) return $.set({ ...$.model, importError: "That program doesn't look valid." })
      return $.set({ ...$.model, busy: true, importError: '' }).run(ImportCard.make({ source }))
    },
    Imported: ($, { card }) =>
      $.set({
        ...$.model,
        busy: false,
        importing: false,
        importText: '',
        cards: [card, ...$.model.cards.filter(other => other.id !== card.id)],
        notice: `Saved “${card.title}”.`,
      }),
  },
  subscriptions: () => [Subscription.make('savedUrl', savedUrl.changes.pipe(Stream.map(values => SavedMessage.ReadUrl(values))))],
  view: (h, model) => {
    const open = cardOf(model, model.openId)
    const filtered = model.query.trim() !== ''
    return h.section
      .attr('data-panel-page', '')
      .attr('data-notreui-saved-panel', '')
      .attr('aria-busy', String(model.loading || model.busy))
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Saved cards',
          count: model.loading || model.error !== '' || filtered ? undefined : model.cards.length,
          subtitle: 'NOTREui cards you pinned or imported, from any thread.',
          actions: [
            Button(h, { props: { type: 'button' }, onPress: SavedMessage.ImportToggled() })
              .attr('data-notreui-saved-action', 'import')
              .attr('aria-expanded', String(model.importing))
              .class(buttonClasses.secondarySm)
              .children('Import'),
          ],
        }),
        model.error !== '' &&
          PanelParts.error(h, { message: model.error, id: 'notreui-saved-error', action: { label: 'Retry', onPress: SavedMessage.Retry() } }),
        model.notice !== '' && h.p.attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.importing && importForm(h, model),
        h.label.class(panelClasses.toolbar).children(
          h.span.class(srOnly).children('Search saved cards'),
          h.input
            .attr('type', 'search')
            .attr('data-notreui-saved-search', '')
            .attr('aria-label', 'Search saved cards')
            .attr('placeholder', 'Search a title or the program')
            .class(panelClasses.search)
            .value(model.query)
            .on('input', ({ value }) => SavedMessage.TypedQuery({ value })),
        ),
        model.loading
          ? PanelParts.unknown(h, { retry: SavedMessage.Retry(), label: 'Reading saved cards…' })
          : model.cards.length === 0
            ? model.error === ''
              ? filtered
                ? PanelParts.empty(h, {
                    icon: panelIcons.search,
                    title: `No saved card matches “${model.query.trim()}”`,
                    text: 'Clear the search to see every saved card.',
                  })
                : PanelParts.empty(h, { icon: panelIcons.list, title: 'No saved cards yet', text: 'Pin one from its card, or import a program.' })
              : null
            : h.ul
                .class(panelClasses.list)
                .attr('data-notreui-saved-list', '')
                .children(...model.cards.map(card => row(h, model, card))),
        expandDialog(h, {
          key: 'notreui-saved-open',
          open: open !== undefined,
          title: open?.title ?? 'Saved card',
          close: SavedMessage.Closed(),
          body: () =>
            open === undefined
              ? []
              : [
                  h.div.attr('data-notreui-saved-open', open.id).children(...readOnly(h, model, open)),
                  h.div.class(chromeClasses.row).children(
                    Button(h, { props: { type: 'button' }, onPress: SavedMessage.CopyAsked({ id: open.id }) })
                      .class(buttonClasses.ghostSm)
                      .children('Copy program'),
                  ),
                ],
        }),
      )
  },
})

export default {
  component: SavedNoDeps.pipe(
    Component.provide([LoadSaved.layer, RemoveSaved.layer, ImportCard.layer, CopyProgram.layer, AskRemove.layer.pipe(Layer.provide(PageDialog.layer))], {
      local: true,
    }),
  ),
  events: IslandEvents,
} satisfies IslandModule
