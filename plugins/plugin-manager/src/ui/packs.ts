import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { toasts } from '@notrecode/web-plugin/toast'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Layer, Schema } from 'effect'
import { PackPlan, packsExport, packsInstall, packsList, packsPreview, packsRemove, packsUpdate, PackSummary } from '../contracts.ts'

/**
 * The Packs panel (`VISION.md` line 380, `COMPARISON.md` "Shareable packs"): every pack this installation knows
 * (`packs.list`), what installing one would change, item by item (`packs.preview`), the install a person confirms
 * (`packs.install`), and the current setup as a document to share or save (`packs.export`).
 *
 * Install is a person's action and stays one: the row's Install draws the confirmation step, and only its Install now
 * dispatches `packs.install` — the panel offers no route around it, and the plan it showed rides along as `expect`, so a
 * state that moved since the preview is refused instead of written. The operations are the same ones `notre packs` and
 * agents call; this is their view, not a second implementation.
 */

/** One pack as the export form names it before anybody types: a name `PackName` accepts. */
const exportName = 'my-setup'

export const PacksMessage = UiSchema.TaggedEnum({
  Loaded: { packs: Schema.Array(PackSummary) },
  ClickedPreview: { name: Schema.String },
  Previewed: { plan: PackPlan },
  ClickedInstall: { name: Schema.String },
  /** An installed pack: preview what its new version changes, then confirm the update. */
  ClickedUpdate: { name: Schema.String },
  Cancelled: {},
  Confirmed: { name: Schema.String },
  Installed: { pack: Schema.String, summary: Schema.String },
  /** A pack folder, Claude Code plugin or git URL typed into the source field. */
  TypedSource: { value: Schema.String },
  ClickedPreviewSource: {},
  ClickedRemove: { name: Schema.String },
  /** A person said yes to removing the pack in the page dialog. */
  RemoveConfirmed: { name: Schema.String },
  /** A person said no: nothing runs. */
  Declined: {},
  Removed: { pack: Schema.String, items: Schema.Number },
  TypedExportName: { value: Schema.String },
  ClickedExport: {},
  Exported: { document: Schema.String },
  ClickedCopy: {},
  Copied: {},
  Failed: { message: Schema.String },
})

/** `packs.list`: the built-in packs, those saved under `<home>/packs` and those installed from elsewhere. */
export class LoadPacks extends Command.Service<LoadPacks>()('packs-island/LoadPacks', {
  args: {},
  success: PacksMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(packsList, {}).pipe(
          Effect.match({
            onSuccess: packs => PacksMessage.Loaded({ packs }),
            onFailure: error => PacksMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `packs.preview`: the item-by-item diff, and the fingerprint an install carries as `expect`. Changes nothing. */
export class Preview extends Command.Service<Preview>()('packs-island/Preview', {
  args: { name: Schema.String, source: Schema.optionalKey(Schema.String) },
  success: PacksMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, source }: { readonly name: string; readonly source?: string }) =>
        client.invoke(packsPreview, source === undefined ? { name } : { source }).pipe(
          Effect.match({
            onSuccess: plan => PacksMessage.Previewed({ plan }),
            onFailure: error => PacksMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `packs.install`: dispatched by the confirmation step alone, with the fingerprint that preview returned. A typed source
 * (a pack folder, a Claude Code plugin, a git URL) wins over the name.
 */
export class Install extends Command.Service<Install>()('packs-island/Install', {
  args: { name: Schema.String, expect: Schema.optionalKey(Schema.String), source: Schema.optionalKey(Schema.String) },
  success: PacksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (args: { readonly name: string; readonly expect?: string; readonly source?: string }) => {
        const selector = args.source === undefined ? { name: args.name } : { source: args.source }
        return client
          .invoke(packsInstall, args.expect === undefined ? { ...selector, confirm: true } : { ...selector, expect: args.expect, confirm: true })
          .pipe(
            Effect.match({
              onSuccess: result =>
                PacksMessage.Installed({
                  pack: result.pack,
                  summary: `${result.installed.length} added, ${result.enabled.length} enabled, ${result.configured.length} configured`,
                }),
              onFailure: error => PacksMessage.Failed({ message: describeError(error) }),
            }),
          )
      }
    }),
  )
}

/** `packs.update`: an installed pack brought to the version its source holds now, dispatched by the confirmation step. */
export class Update extends Command.Service<Update>()('packs-island/Update', {
  args: { name: Schema.String },
  success: PacksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(packsUpdate, { name, confirm: true }).pipe(
          Effect.match({
            onSuccess: result =>
              PacksMessage.Installed({
                pack: result.pack,
                summary: `${result.items.filter(item => item.action !== 'unchanged' && item.action !== 'skip').length} items updated`,
              }),
            onFailure: error => PacksMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The page-dialog question a person answers before a pack is removed: its yes is the only path to `packs.remove`. */
export class AskRemove extends Command.Service<AskRemove>()('packs-island/AskRemove', {
  args: { name: Schema.String },
  success: PacksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ name }: { readonly name: string }) =>
        askPerson<typeof PacksMessage.Type>(dialogs, {
          plugin: 'plugin-manager',
          title: 'Remove this plugin pack?',
          body: `${name}: removing a pack takes out what it added and reverts what it changed.`,
          confirmLabel: 'Remove',
          tone: 'danger',
          yes: PacksMessage.RemoveConfirmed({ name }),
          no: PacksMessage.Declined(),
          busy: message => PacksMessage.Failed({ message }),
        })
    }),
  )
}

/** `packs.remove`: undoes an installed pack, dispatched only by the dialog's yes. */
export class Remove extends Command.Service<Remove>()('packs-island/Remove', {
  args: { name: Schema.String },
  success: PacksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(packsRemove, { name, confirm: true }).pipe(
          Effect.match({
            onSuccess: result => PacksMessage.Removed({ pack: result.pack, items: result.items.length }),
            onFailure: error => PacksMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `packs.export`: the current setup as a pack document, the string a person saves or sends. */
export class Export extends Command.Service<Export>()('packs-island/Export', {
  args: { name: Schema.String },
  success: PacksMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(packsExport, { name }).pipe(
          Effect.match({
            onSuccess: document => PacksMessage.Exported({ document: JSON.stringify(document, null, 2) }),
            onFailure: error => PacksMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The document onto the clipboard, when the browser allows it; the notice says which happened either way. */
export class CopyDocument extends Command.Service<CopyDocument>()('packs-island/CopyDocument', {
  args: { document: Schema.String },
  success: PacksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ document }: { readonly document: string }) => {
      // oxlint-disable-next-line notrecode/no-secure-context-api -- guarded: a page without a secure context gets the copy-by-hand notice
      const clipboard = globalThis.navigator?.clipboard
      return clipboard === undefined
        ? Effect.succeed(PacksMessage.Failed({ message: 'Copying needs the clipboard here: select the document and copy it, or save it as a pack file.' }))
        : // A refused clipboard write is an answer, not a crash: the notice names the way to copy it by hand.
          Effect.promise(() =>
            clipboard.writeText(document).then(
              () => true,
              () => false,
            ),
          ).pipe(
            Effect.map(copied =>
              copied
                ? PacksMessage.Copied()
                : PacksMessage.Failed({ message: 'Copying needs the clipboard here: select the document and copy it, or save it as a pack file.' }),
            ),
          )
    }),
  )
}

const styles = {
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  body: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  block: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
  }),
  heading: css.class({ margin: 0, fontWeight: 'medium', fontSize: 'md' }),
  items: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.5 }),
  item: css.class({ fontSize: 'sm', overflowWrap: 'anywhere' }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm', color: 'fg-muted' }),
  document: css.class({
    margin: 0,
    padding: 1.5,
    backgroundColor: 'bg-code',
    borderRadius: 'md',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    maxHeight: '320px',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    width: '100%',
    resize: 'vertical',
  }),
}

const PacksModel = Schema.Struct({
  packs: Schema.Array(PackSummary),
  /** What the pack is, in one line under its name: where it comes from and whether it is applied here. */
  selected: Schema.String,
  /** The plan `packs.preview` returned for `selected`; `null` until one is asked for. */
  plan: Schema.NullOr(PackPlan),
  /** The pack a person is being asked to install; `''` when nothing is awaiting confirmation. */
  confirm: Schema.String,
  /** The document `packs.export` returned, as the textarea shows it; `''` before the first export. */
  document: Schema.String,
  /** The name the export form holds until it is submitted. */
  exportName: Schema.String,
  /** The pack source typed into the source field: a pack folder, a Claude Code plugin or marketplace, a git URL. */
  source: Schema.String,
  /** The source the shown plan was read from; `''` when it names a listed pack. */
  planSource: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  received: Schema.Boolean,
  busy: Schema.Boolean,
})

type PacksModel = typeof PacksModel.Type
type PackRow = typeof PackSummary.Type
type PlanItem = PackPlan['items'][number]

const PacksDef = Html.component({ name: 'Packs', model: PacksModel, message: PacksMessage, events: IslandEvents })

/** What a row says under its name: the origin, the version, and whether this installation has it. */
const facts = (row: PackRow): string => {
  const parts: Array<string> = [row.origin, row.version === null ? 'no version' : `v${row.version}`]
  parts.push(row.applied ? 'applied' : 'not applied')
  if (row.installed !== null) parts.push(`installed from ${row.installed.source ?? 'a document'}, ${String(row.installed.items)} item(s)`)
  const counts = Object.entries(row.contents)
    .filter(([, ids]) => ids.length > 0)
    .map(([kind, ids]) => `${String(ids.length)} ${kind}`)
  return counts.length === 0 ? parts.join(' · ') : `${parts.join(' · ')} · ${counts.join(', ')}`
}

/** One item of the diff: what installing would do to it, and the operation that would do it. */
const itemView = PacksDef.fragment((h, _model: PacksModel, item: PlanItem) =>
  h.li
    .class(styles.item)
    .attr('data-plan-item', `${item.kind} ${item.id}`)
    .attr('data-plan-action', item.action)
    .children(`${item.action} ${item.kind} ${item.id} — ${item.detail}`, item.reason === null ? [] : ` (${item.reason})`),
)

/** The diff `packs.preview` answered: nothing here writes, and the note says what Install would do. */
const planView = PacksDef.fragment((h, model: PacksModel) =>
  model.plan === null
    ? []
    : h.div
        .attr('data-plan', model.plan.pack)
        .class(styles.block)
        .children(
          h.h3.class(styles.heading).children(`What installing ${model.plan.pack} would change`),
          h.p
            .class(settingsNote)
            .children(
              model.plan.installed
                ? 'This diffs against the installation recorded here; nothing was written to draw it.'
                : 'Nothing was written to draw this; Install asks once more before it writes.',
            ),
          model.plan.items.length === 0
            ? h.p.attr('data-plan-empty', '').class(settingsNote).children('Every part of it is already here, unchanged.')
            : h.ul
                .attr('data-plan-items', '')
                .class(styles.items)
                .children(...model.plan.items.map(item => itemView(h, model, item))),
          ...(model.plan.unmapped.length === 0
            ? []
            : [
                h.p
                  .attr('data-plan-unmapped', '')
                  .class(settingsNote)
                  .children(
                    `${String(model.plan.unmapped.length)} part(s) of this pack have no notrecode equivalent: ${model.plan.unmapped.map(part => part.part).join(', ')}.`,
                  ),
              ]),
        ),
)

/** Whether the pack the person confirms is already installed here: its confirmation updates it instead of installing it. */
const isInstalled = (model: PacksModel, name: string) => model.packs.some(row => row.name === name && row.installed !== null)

/** The confirmation step: the person's press, and the only way `packs.install` or `packs.update` runs from here. */
const confirmView = PacksDef.fragment((h, model: PacksModel) =>
  model.confirm === ''
    ? []
    : h.div
        .attr('data-confirm', model.confirm)
        .class(styles.block)
        .children(
          h.p
            .class(settingsNote)
            .children(
              `${isInstalled(model, model.confirm) ? 'Update' : 'Install'} ${model.confirm} here? It writes the items its preview listed and reloads what changed.`,
            ),
          h.div.class(styles.actions).children(
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PacksMessage.Confirmed({ name: model.confirm }) })
              .attr('data-action', 'confirm')
              .class(buttonClasses.primarySm)
              .children(isInstalled(model, model.confirm) ? 'Update now' : 'Install now'),
            Button(h, { props: { type: 'button' }, onPress: PacksMessage.Cancelled() })
              .attr('data-action', 'cancel')
              .class(buttonClasses.secondarySm)
              .children('Cancel'),
          ),
        ),
)

/** The export form and the document it returned: save it under `<home>/packs`, or send the string. */
const exportView = PacksDef.fragment((h, model: PacksModel) =>
  h.div
    .attr('data-export', '')
    .class(`${styles.block} ${phoneTargets}`)
    .children(
      h.h3.class(styles.heading).children('Export this setup as a pack'),
      h.label.class(styles.field).children(
        'Pack name',
        h.input
          .attr('id', 'packs-export-name')
          .attr('type', 'text')
          .class(panelClasses.input)
          .attr('aria-label', 'Pack name')
          .attr('placeholder', exportName)
          .value(model.exportName)
          .on('input', ({ value }) => PacksMessage.TypedExportName({ value })),
      ),
      h.p
        .class(settingsNote)
        .children('Saves every enabled plugin with its source and non-default config, plus agents, skills, triggers, MCP servers and prompts.'),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy || model.exportName.trim() === '' }, onPress: PacksMessage.ClickedExport() })
          .attr('data-action', 'export')
          .class(buttonClasses.primarySm)
          .children('Export'),
      ),
      model.document === ''
        ? []
        : h.div
            .attr('data-export-document', '')
            .class(styles.block)
            .children(
              h.p
                .class(settingsNote)
                .children(
                  `Save it as <home>/packs/${model.exportName.trim() === '' ? exportName : model.exportName.trim()}.json, or copy the string and send it.`,
                ),
              h.textarea
                .attr('id', 'packs-export-text')
                .attr('aria-label', 'Pack document')
                .attr('readonly', 'readonly')
                .attr('rows', '12')
                .class(styles.document)
                .value(model.document),
              h.div.class(styles.actions).children(
                Button(h, { props: { type: 'button' }, onPress: PacksMessage.ClickedCopy() })
                  .attr('data-action', 'copy')
                  .class(buttonClasses.secondarySm)
                  .children('Copy'),
              ),
            ),
    ),
)

/** One pack: what it is, what it holds, and its two actions. */
const rowView = PacksDef.fragment((h, model: PacksModel, row: PackRow) =>
  h.li
    .key(row.name)
    .class(styles.row)
    .attr('data-pack', row.name)
    .children(
      h.div.class(styles.head).children(h.span.class(styles.title).children(row.name), h.span.class(styles.facts).children(facts(row))),
      h.p.class(styles.body).children(row.description),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PacksMessage.ClickedPreview({ name: row.name }) })
          .attr('data-pack-action', 'preview')
          .class(buttonClasses.secondarySm)
          .children('Preview'),
        row.installed === null
          ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PacksMessage.ClickedInstall({ name: row.name }) })
              .attr('data-pack-action', 'install')
              .class(buttonClasses.primarySm)
              .children('Install')
          : [
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PacksMessage.ClickedUpdate({ name: row.name }) })
                .attr('data-pack-action', 'update')
                .attr('aria-label', `Update pack ${row.name}`)
                .class(buttonClasses.primarySm)
                .children('Update'),
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PacksMessage.ClickedRemove({ name: row.name }) })
                .attr('data-pack-action', 'remove')
                .attr('aria-label', `Remove pack ${row.name}`)
                .class(buttonClasses.secondarySm)
                .children('Remove'),
            ],
      ),
      model.selected === row.name && model.planSource === '' ? planView(h, model) : [],
      model.confirm === row.name && model.planSource === '' ? confirmView(h, model) : [],
    ),
)

/** A pack read from a typed source: preview it, then install it from that source with the same confirmation step. */
const sourceView = PacksDef.fragment((h, model: PacksModel) =>
  h.div
    .attr('data-pack-source', '')
    .class(`${styles.block} ${phoneTargets}`)
    .children(
      h.label.class(styles.field).children(
        'Pack source',
        h.input
          .attr('id', 'packs-source')
          .attr('type', 'text')
          .class(panelClasses.input)
          .attr('aria-label', 'Pack source')
          .attr('placeholder', 'Pack folder, Claude Code plugin or git URL')
          .value(model.source)
          .on('input', ({ value }) => PacksMessage.TypedSource({ value })),
      ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy || model.source.trim() === '' }, onPress: PacksMessage.ClickedPreviewSource() })
          .attr('data-action', 'preview-source')
          .class(buttonClasses.secondarySm)
          .children('Preview source'),
        model.planSource === '' || model.plan === null
          ? []
          : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PacksMessage.ClickedInstall({ name: model.plan.pack }) })
              .attr('data-action', 'install-source')
              .class(buttonClasses.primarySm)
              .children('Install'),
      ),
      ...(model.planSource === '' ? [] : [planView(h, model), confirmView(h, model)]),
    ),
)

export const PacksNoDeps = PacksDef.make({
  init: $ =>
    $.set({
      received: false,
      packs: [],
      selected: '',
      plan: null,
      confirm: '',
      document: '',
      exportName: '',
      source: '',
      planSource: '',
      notice: '',
      error: '',
      busy: false,
    }).run(LoadPacks.make()),
  update: {
    Loaded: ($, { packs }) => $.evolve({ received: true, packs, busy: false, error: '' }),
    ClickedPreview: ($, { name }) =>
      $.evolve({ selected: name, plan: null, confirm: '', planSource: '', notice: '', error: '', busy: true }).run(Preview.make({ name })),
    Previewed: ($, { plan }) => $.evolve({ plan, selected: plan.pack, busy: false }),
    ClickedInstall: ($, { name }) => $.evolve({ selected: name, confirm: name, notice: '', error: '' }),
    // An update shows what the new version changes and asks at once: the diff and its confirmation are one step.
    ClickedUpdate: ($, { name }) =>
      $.evolve({ selected: name, plan: null, confirm: name, planSource: '', notice: '', error: '', busy: true }).run(Preview.make({ name })),
    Cancelled: $ => $.evolve({ confirm: '' }),
    Confirmed: ($, { name }) => {
      const next = $.evolve({ busy: true, confirm: '', notice: '', error: '' })
      if ($.model.planSource === '' && isInstalled($.model, name)) return next.run(Update.make({ name }))
      // The fingerprint rides along when this is the pack whose preview is shown, so a moved state is refused, not written.
      const expect = $.model.plan !== null && $.model.plan.pack === name ? $.model.plan.fingerprint : undefined
      const source = $.model.planSource === '' ? undefined : $.model.planSource
      if (expect === undefined) return next.run(source === undefined ? Install.make({ name }) : Install.make({ name, source }))
      return next.run(source === undefined ? Install.make({ name, expect }) : Install.make({ name, expect, source }))
    },
    Installed: ($, { pack, summary }) =>
      $.evolve({ busy: false, notice: `Installed ${pack} (${summary}).`, plan: null, planSource: '', source: '' }).run(LoadPacks.make()),
    TypedSource: ($, { value }) => $.evolve({ source: value }),
    ClickedPreviewSource: $ =>
      $.model.source.trim() === ''
        ? $
        : $.evolve({ selected: '', plan: null, confirm: '', planSource: $.model.source.trim(), notice: '', error: '', busy: true }).run(
            Preview.make({ name: '', source: $.model.source.trim() }),
          ),
    ClickedRemove: ($, { name }) => $.evolve({ notice: '', error: '' }).run(AskRemove.make({ name })),
    Declined: $ => $,
    RemoveConfirmed: ($, { name }) => $.evolve({ busy: true, error: '' }).run(Remove.make({ name })),
    Removed: ($, { pack, items }) =>
      $.evolve({ busy: false, notice: `Removed ${pack} (${items} items reverted).`, plan: null, selected: '' }).run(LoadPacks.make()),
    TypedExportName: ($, { value }) => $.evolve({ exportName: value }),
    ClickedExport: $ => $.evolve({ busy: true, notice: '', error: '' }).run(Export.make({ name: $.model.exportName.trim() })),
    Exported: ($, { document }) => $.evolve({ document, busy: false, notice: 'Exported the setup as a pack. Copy it, or save it under <home>/packs.' }),
    ClickedCopy: $ => $.evolve({ document: $.model.document }).run(CopyDocument.make({ document: $.model.document })),
    Copied: $ => {
      toasts.show({ message: 'Copied the pack document.' })
      return $.evolve({ notice: '' })
    },
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'packs-panel')
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.busy))
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Packs',
          count: model.error === '' && model.packs.length > 0 ? model.packs.length : undefined,
          subtitle: 'Sets of plugins and their settings: preview what one would change, install it, or export this setup as one.',
        }),
        model.error === '' ? h.p.attr('id', 'packs-error') : PanelParts.error(h, { message: model.error, id: 'packs-error' }),
        model.notice === '' ? [] : h.p.attr('id', 'packs-notice').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        !model.received
          ? model.error === ''
            ? PanelParts.loading(h, { label: 'Reading packs', marker: 'data-packs-loading' })
            : []
          : model.packs.length === 0
            ? // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
              model.error === ''
              ? h.div.attr('id', 'packs-empty').children(
                  PanelParts.empty(h, {
                    icon: panelIcons.box,
                    title: 'No pack here yet',
                    text: 'Install one from a terminal with notre packs install, or save a pack folder in your notrecode home.',
                  }),
                )
              : []
            : h.ul
                .attr('id', 'packs-list')
                .class(panelClasses.list)
                .children(...model.packs.map(row => rowView(h, model, row))),
        sourceView(h, model),
        exportView(h, model),
      ),
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const PacksEvents = IslandEvents

/** Packs on Effect UI: its Commands read and write through the page's connection. */
export const Packs = PacksNoDeps.pipe(
  Component.provide([
    LoadPacks.layer,
    Preview.layer,
    Install.layer,
    Update.layer,
    Remove.layer,
    AskRemove.layer.pipe(Layer.provide(PageDialog.layer)),
    Export.layer,
    CopyDocument.layer,
  ]),
)

export default { component: Packs, events: PacksEvents } satisfies IslandModule
