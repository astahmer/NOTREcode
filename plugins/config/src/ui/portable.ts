import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlFiles } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageLayout } from '@notrecode/web-plugin/page-sources'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { inlineError, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Option, Schema } from 'effect'

/**
 * Settings › Export and import, the config plugin's `SettingsSection`: VS Code's Profiles export and import, folded into
 * one page. Export: tick the parts (settings always, then plugins, layouts, skills, packs, compositions), export, then download the
 * file or copy the share string. Import: drop or pick a file, or paste, preview every change part by part, untick the
 * parts to leave out, then apply. It reads and writes through `config.export` / `config.import` only, by operation id
 * with the fields it reads decoded here, so the island never carries the config contracts.
 */

/** The parts beyond settings an export can carry; `plugins` is the built-in switches and installed plugins with theirs. */
const Part = Schema.Literals(['plugins', 'layouts', 'skills', 'packs', 'compositions'])
type Part = typeof Part.Type
const parts: ReadonlyArray<Part> = ['plugins', 'layouts', 'skills', 'packs', 'compositions']
const Section = Schema.Literals(['layouts', 'themes', 'packs', 'skills', 'compositions'])
type Section = typeof Section.Type

const partLabel = {
  plugins: 'Plugins and their settings',
  layouts: 'Layout presets',
  skills: 'Your skills',
  packs: 'Packs',
  compositions: 'Operation compositions',
} satisfies Record<Part, string>

const ExportAnswer = Schema.Struct({
  document: Schema.Struct({ settings: Schema.Array(Schema.Unknown), secrets: Schema.Array(Schema.String) }),
  share: Schema.NullOr(Schema.String),
  bytes: Schema.Int,
  redacted: Schema.Array(Schema.String),
  skipped: Schema.Array(Schema.Struct({ section: Section, reason: Schema.String })),
  machinePaths: Schema.Array(Schema.String),
})

/** The document itself, as JSON to download: decoded whole, not narrowed. */
const ExportDocument = Schema.Struct({ document: Schema.Json })

export const Exported = Schema.Struct({
  json: Schema.String,
  share: Schema.NullOr(Schema.String),
  bytes: Schema.Int,
  settings: Schema.Int,
  secrets: Schema.Array(Schema.String),
  redacted: Schema.Array(Schema.String),
  skipped: Schema.Array(Schema.Struct({ section: Section, reason: Schema.String })),
  /** Paths outside this home, left out of the export. */
  machinePaths: Schema.Array(Schema.String),
})
export type Exported = typeof Exported.Type

const SettingChange = Schema.Struct({
  key: Schema.String,
  scope: Schema.String,
  action: Schema.Literals(['set', 'unset', 'unchanged']),
  from: Schema.NullOr(Schema.Json),
  to: Schema.NullOr(Schema.Json),
})
const SectionChange = Schema.Struct({
  section: Section,
  item: Schema.String,
  action: Schema.Literals(['set', 'install', 'propose', 'unchanged', 'skipped']),
  hint: Schema.NullOr(Schema.String),
})

export const Preview = Schema.Struct({
  applied: Schema.Boolean,
  changes: Schema.Array(SettingChange),
  sections: Schema.Array(SectionChange),
  unknownPlugins: Schema.Array(Schema.Struct({ id: Schema.String, hint: Schema.String })),
  pendingGrants: Schema.Array(Schema.Struct({ id: Schema.String, permissions: Schema.Array(Schema.String) })),
  missingSecrets: Schema.Array(Schema.String),
  hint: Schema.String,
})
export type Preview = typeof Preview.Type

export const PortableMessage = UiSchema.TaggedEnum({
  PartToggled: { part: Part },
  ExportAsked: {},
  Exported: { exported: Exported },
  CopyAsked: {},
  Copied: { ok: Schema.Boolean },
  ImportTyped: { value: Schema.String },
  PickAsked: {},
  FilesChosen: { files: Schema.Array(Schema.instanceOf(File)) },
  FileRead: { name: Schema.String, text: Schema.String },
  DragOver: { over: Schema.Boolean },
  PreviewAsked: {},
  Previewed: { preview: Preview },
  SectionToggled: { section: Section },
  ApplyAsked: {},
  Failed: { message: Schema.String },
})
type PortableMessage = typeof PortableMessage.Type

const failed = (error: unknown) => Effect.succeed(PortableMessage.Failed({ message: describeError(error) }))

/**
 * `config.export` with the ticked parts: the JSON to download, the share string when it is short enough, what was left out.
 */
export class ExportSetup extends Command.Service<ExportSetup>()('portable-island/ExportSetup', {
  args: { parts: Schema.Array(Part) },
  success: PortableMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ parts: ticked }: { readonly parts: ReadonlyArray<Part> }) =>
        Effect.gen(function* () {
          const sections = ticked.filter(part => part !== 'plugins')
          const includePlugins = ticked.includes('plugins')
          // This device's own arrangement travels as a preset with the layouts. config.export reads the stored one, which lags
          // the screen by the layout's save delay and is absent until the first change: the page saves what it shows first and
          // names the device it saved under, so a person exporting right after load keeps their arrangement.
          const device = sections.includes('layouts') ? yield* pageLayout.save.pipe(Effect.provideService(KernelClient, client)) : ''
          const withDevice = device !== ''
          const answer = yield* client.invokeById(
            'config.export',
            sections.length === 0 ? { includePlugins } : withDevice ? { includePlugins, sections, device } : { includePlugins, sections },
          )
          const result = yield* Schema.decodeUnknownEffect(ExportAnswer)(answer)
          const document = yield* Schema.decodeUnknownEffect(ExportDocument)(answer)

          return PortableMessage.Exported({
            exported: {
              json: JSON.stringify(document.document, null, 2),
              share: result.share,
              bytes: result.bytes,
              settings: result.document.settings.length,
              secrets: result.document.secrets,
              redacted: result.redacted,
              skipped: result.skipped,
              machinePaths: result.machinePaths,
            },
          })
        }).pipe(Effect.catch(failed))
    }),
  )
}

const payloadOf = (text: string): Option.Option<{ readonly share: string } | { readonly document: Schema.Json }> => {
  const trimmed = text.trim()
  if (trimmed.startsWith('notre1.')) return Option.some({ share: trimmed })
  return Option.map(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(trimmed), document => ({ document }))
}

/** `config.import` of the dropped, picked or pasted export: a preview, or with `apply` the write a person confirmed. */
export class ImportSetup extends Command.Service<ImportSetup>()('portable-island/ImportSetup', {
  args: { text: Schema.String, apply: Schema.Boolean, sections: Schema.NullOr(Schema.Array(Section)) },
  success: PortableMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly text: string; readonly apply: boolean; readonly sections: ReadonlyArray<Section> | null }) =>
        Option.match(payloadOf(input.text), {
          onNone: () =>
            Effect.succeed(PortableMessage.Failed({ message: 'This is not an export: drop the .json file an export saved, or paste its notre1. string.' })),
          onSome: payload => {
            const scoped = input.sections === null ? payload : { ...payload, sections: [...input.sections] }
            return client.invokeById('config.import', input.apply ? { ...scoped, apply: true, confirm: true } : scoped).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Preview)),
              Effect.map(preview => PortableMessage.Previewed({ preview })),
              Effect.catch(failed),
            )
          },
        })
    }),
  )
}

/** The share string onto the clipboard. */
export class CopyShare extends Command.Service<CopyShare>()('portable-island/CopyShare', { args: { text: Schema.String }, success: PortableMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }) => Effect.map(copyText(text), ok => PortableMessage.Copied({ ok }))),
  )
}

/** The first dropped or picked file, as text. */
export class ReadExportFile extends Command.Service<ReadExportFile>()('portable-island/ReadExportFile', {
  args: { files: Schema.Array(Schema.instanceOf(File)) },
  success: PortableMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ files }: { readonly files: ReadonlyArray<File> }) => {
      const [file] = files
      if (file === undefined) return Effect.succeed(PortableMessage.Failed({ message: 'No file was dropped.' }))
      return HtmlFiles.readAsText(file).pipe(
        Effect.map(text => PortableMessage.FileRead({ name: file.name, text })),
        Effect.catch(() => Effect.succeed(PortableMessage.Failed({ message: `${file.name} could not be read: pick it again.` }))),
      )
    }),
  )
}

const styles = {
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  parts: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, padding: 0, border: 0 }),
  part: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '28px', fontSize: 'md', phone: { minHeight: 'tap' } }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  drop: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
    minHeight: '96px',
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'border-strong',
    borderRadius: 'md',
    color: 'fg-muted',
    fontSize: 'sm',
    textAlign: 'center',
    '&[data-over="true"]': { borderColor: 'accent', backgroundColor: 'bg-hover', color: 'fg' },
  }),
  text: css.class(
    {
      boxSizing: 'border-box',
      minHeight: '64px',
      padding: 1,
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: 'border',
      borderRadius: 'md',
      backgroundColor: 'bg-raised',
      color: 'fg',
      fontFamily: 'mono',
      fontSize: 'sm',
      resize: 'vertical',
    },
    { width: '100%' },
  ),
  changes: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    margin: 0,
    paddingLeft: 2,
    fontFamily: 'mono',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  group: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'semibold' }),
}

const PortableModel = Schema.Struct({
  ticked: Schema.Array(Part),
  exported: Schema.NullOr(Exported),
  copied: Schema.String,
  importText: Schema.String,
  fileName: Schema.String,
  over: Schema.Boolean,
  preview: Schema.NullOr(Preview),
  /** The sections the person unticked in the preview: left out of the apply. */
  leftOut: Schema.Array(Section),
  /** `''` idle, else what is on its way to the kernel. */
  busy: Schema.Literals(['', 'export', 'preview', 'apply']),
  error: Schema.String,
})
type PortableModel = typeof PortableModel.Type

const PortableDef = Html.component({ name: 'Portable', model: PortableModel, message: PortableMessage, events: IslandEvents })

const show = (value: Schema.Json | null) => (value === null ? '—' : typeof value === 'string' ? value : JSON.stringify(value))

const sizeText = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`)

const exportView = PortableDef.fragment((h, model: PortableModel) => {
  const exported = model.exported
  return h.section
    .attr('id', 'portable-export')
    .class(styles.card)
    .children(
      h.h3.class(styles.heading).children('Export'),
      h.fieldset.class(styles.parts).children(
        h.label.class(styles.part).children(h.input.attr('type', 'checkbox').checked(true).disabled(true).attr('id', 'portable-part-settings'), 'Settings'),
        ...parts.map(part =>
          h.label
            .key(part)
            .class(styles.part)
            .children(
              h.input
                .attr('type', 'checkbox')
                .attr('id', `portable-part-${part}`)
                .attr('data-portable-part', part)
                .checked(model.ticked.includes(part))
                .on('change', () => PortableMessage.PartToggled({ part })),
              partLabel[part],
            ),
        ),
      ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: PortableMessage.ExportAsked() })
          .attr('id', 'portable-export-run')
          .class(buttonClasses.primarySm)
          .children(model.busy === 'export' ? 'Exporting…' : 'Export'),
        exported !== null &&
          h.a
            .attr('id', 'portable-download')
            .class(buttonClasses.secondarySm)
            .attr('href', `data:application/json;charset=utf-8,${encodeURIComponent(exported.json)}`)
            .attr('download', 'notrecode-setup.json')
            .children('Download file'),
        !(exported === null || exported.share === null) &&
          Button(h, { props: { type: 'button' }, onPress: PortableMessage.CopyAsked() })
            .attr('id', 'portable-copy')
            .class(buttonClasses.secondarySm)
            .children(model.copied === '' ? 'Copy share string' : model.copied),
      ),
      exported !== null &&
        h.p
          .attr('id', 'portable-export-summary')
          .attr('role', 'status')
          .class(settingsNote)
          .children(
            [
              `${exported.settings} setting${exported.settings === 1 ? '' : 's'}, ${sizeText(exported.bytes)}`,
              exported.share === null ? 'too long for a share string: share the file' : '',
              exported.secrets.length === 0 ? '' : `secrets as references only: ${exported.secrets.join(', ')}`,
              exported.redacted.length === 0 ? '' : `${exported.redacted.length} value(s) that looked like credentials replaced`,
              exported.machinePaths.length === 0 ? '' : `left out ${exported.machinePaths.join(', ')}: outside this home`,
            ]
              .filter(part => part !== '')
              .join(' · '),
          ),
      ...(exported?.skipped ?? []).map(skip =>
        h.p.key(skip.section).attr('data-portable-skipped', skip.section).class(settingsNote).children(`Left out ${skip.section}: ${skip.reason}`),
      ),
    )
})

const sectionsIn = (preview: Preview): ReadonlyArray<Section> => [...new Set(preview.sections.map(change => change.section))]

const sectionLine = (change: Preview['sections'][number]) => `${change.action} ${change.item}${change.hint === null ? '' : ` — ${change.hint}`}`

const previewView = PortableDef.fragment((h, model: PortableModel, preview: Preview) => {
  const settings = preview.changes.filter(change => change.action !== 'unchanged')
  const notes = [
    ...preview.unknownPlugins.map(plugin => plugin.hint),
    ...preview.pendingGrants.map(grant => `Review ${grant.permissions.join(', ')} in Plugins → ${grant.id} → Permissions. Importing does not grant access.`),
    ...preview.missingSecrets.map(alias => `Provide NOTRECODE_SECRET_${alias}: the import names secret:${alias}.`),
  ]
  const writes =
    settings.length +
    preview.sections.filter(
      change => (change.action === 'set' || change.action === 'install' || change.action === 'propose') && !model.leftOut.includes(change.section),
    ).length
  const count = `${writes} change${writes === 1 ? '' : 's'}`
  return h.div
    .attr('id', 'portable-preview')
    .class(styles.parts)
    .children(
      h.p
        .class(styles.group)
        .children(`Settings: ${settings.length === 0 ? 'nothing changes' : `${settings.length} change${settings.length === 1 ? '' : 's'}`}`),
      settings.length !== 0 &&
        h.ul
          .attr('id', 'portable-preview-settings')
          .class(styles.changes)
          .children(
            ...settings.map(change =>
              h.li
                .key(`${change.scope}:${change.key}`)
                .children(`${change.key} [${change.scope}] ${show(change.from)} → ${change.action === 'unset' ? 'Not set' : show(change.to)}`),
            ),
          ),
      ...sectionsIn(preview).map(section =>
        h.div.key(section).children(
          // Once applied there is nothing left to leave out: the section is a heading, not a choice.
          preview.applied
            ? h.p.class(styles.group).children(section)
            : h.label.class(styles.part).children(
                h.input
                  .attr('type', 'checkbox')
                  .attr('data-portable-section', section)
                  .checked(!model.leftOut.includes(section))
                  .on('change', () => PortableMessage.SectionToggled({ section })),
                h.span.class(styles.group).children(section),
              ),
          h.ul
            .class(styles.changes)
            .children(...preview.sections.filter(change => change.section === section).map(change => h.li.key(change.item).children(sectionLine(change)))),
        ),
      ),
      notes.length !== 0 &&
        h.ul
          .attr('id', 'portable-preview-notes')
          .class(styles.changes)
          .children(...notes.map(note => h.li.key(note).children(note))),
      h.p
        .attr('id', 'portable-import-hint')
        .attr('role', 'status')
        .class(settingsNote)
        .children(preview.applied ? preview.hint : `Nothing was written. ${count} would apply.`),
      !preview.applied &&
        h.div.class(styles.actions).children(
          Button(h, { props: { type: 'button', disabled: model.busy !== '' || writes === 0 }, onPress: PortableMessage.ApplyAsked() })
            .attr('id', 'portable-apply')
            .class(buttonClasses.primarySm)
            .children(model.busy === 'apply' ? 'Applying…' : `Apply ${count}`),
        ),
    )
})

const importView = PortableDef.fragment((h, model: PortableModel) =>
  h.section
    .attr('id', 'portable-import')
    .class(styles.card)
    .children(
      h.h3.class(styles.heading).children('Import'),
      h.div
        .attr('id', 'portable-drop')
        .attr('data-over', String(model.over))
        .class(styles.drop)
        .dropTarget({ accepts: ['Files'], dropEffect: 'copy' })
        .on('dragenter', () => PortableMessage.DragOver({ over: true }))
        .on('dragleave', () => PortableMessage.DragOver({ over: false }))
        .on('drop', ({ files }) => PortableMessage.FilesChosen({ files }))
        .children(
          model.fileName === '' ? 'Drop an exported .json file here' : model.fileName,
          Button(h, { props: { type: 'button' }, onPress: PortableMessage.PickAsked() })
            .attr('id', 'portable-pick')
            .class(buttonClasses.secondarySm)
            .children('Choose file'),
        ),
      h.textarea
        .attr('id', 'portable-import-text')
        .attr('aria-label', 'Export to import')
        .attr('placeholder', 'or paste the JSON or notre1. share string')
        .attr('rows', '3')
        .class(styles.text)
        .value(model.importText)
        .on('input', ({ value }) => PortableMessage.ImportTyped({ value })),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy !== '' || model.importText.trim() === '' }, onPress: PortableMessage.PreviewAsked() })
          .attr('id', 'portable-preview-run')
          .class(buttonClasses.secondarySm)
          .children(model.busy === 'preview' ? 'Reading…' : 'Preview'),
      ),
      model.preview !== null && previewView(h, model, model.preview),
    ),
)

const leftOutOrNull = (model: PortableModel): ReadonlyArray<Section> | null =>
  model.preview === null || model.leftOut.length === 0 ? null : sectionsIn(model.preview).filter(section => !model.leftOut.includes(section))

export const PortableNoDeps = PortableDef.make({
  init: $ => $.set({ ticked: parts, exported: null, copied: '', importText: '', fileName: '', over: false, preview: null, leftOut: [], busy: '', error: '' }),
  update: {
    PartToggled: ($, { part }) =>
      $.evolve({ ticked: $.model.ticked.includes(part) ? $.model.ticked.filter(each => each !== part) : [...$.model.ticked, part], exported: null }),
    ExportAsked: $ => ($.model.busy === '' ? $.evolve({ busy: 'export', error: '', copied: '' }).run(ExportSetup.make({ parts: $.model.ticked })) : $),
    Exported: ($, { exported }) => $.evolve({ busy: '', exported }),
    CopyAsked: $ => ($.model.exported?.share == null ? $ : $.run(CopyShare.make({ text: $.model.exported.share }))),
    Copied: ($, { ok }) => $.evolve({ copied: ok ? 'Copied' : 'Select it by hand' }),
    ImportTyped: ($, { value }) => $.evolve({ importText: value, fileName: '', preview: null, leftOut: [], error: '' }),
    PickAsked: $ =>
      $.run(HtmlFiles.pick(picked => PortableMessage.FilesChosen({ files: picked.files }), { accept: ['.json', 'application/json', 'text/plain'] })),
    FilesChosen: ($, { files }) => (files.length === 0 ? $.evolve({ over: false }) : $.evolve({ over: false }).run(ReadExportFile.make({ files }))),
    // A dropped file is previewed at once: dropping it is the ask, as VS Code's import opens its preview.
    FileRead: ($, { name, text }) =>
      $.evolve({ importText: text, fileName: name, preview: null, leftOut: [], busy: 'preview', error: '' }).run(
        ImportSetup.make({ text, apply: false, sections: null }),
      ),
    DragOver: ($, { over }) => $.evolve({ over }),
    PreviewAsked: $ =>
      $.model.busy === ''
        ? $.evolve({ busy: 'preview', error: '', leftOut: [] }).run(ImportSetup.make({ text: $.model.importText, apply: false, sections: null }))
        : $,
    Previewed: ($, { preview }) => $.evolve({ busy: '', preview }),
    SectionToggled: ($, { section }) =>
      $.evolve({ leftOut: $.model.leftOut.includes(section) ? $.model.leftOut.filter(each => each !== section) : [...$.model.leftOut, section] }),
    // Applying is a person's click on the preview they read: the same text, minus the sections they unticked.
    ApplyAsked: $ =>
      $.model.busy === '' && $.model.preview !== null
        ? $.evolve({ busy: 'apply', error: '' }).run(ImportSetup.make({ text: $.model.importText, apply: true, sections: leftOutOrNull($.model) }))
        : $,
    Failed: ($, { message }) => $.evolve({ busy: '', over: false, error: message }),
  },
  view: (h, model) =>
    h.div
      .attr('id', 'portable')
      .class(settingsPanel)
      .children(
        exportView(h, model),
        importView(h, model),
        model.error !== '' && h.p.attr('id', 'portable-error').attr('role', 'alert').class(inlineError).children(model.error),
      ),
})

/** Export and import on Effect UI: its Commands read and write through the page's connection, provided by the island at mount. */
export const Portable = PortableNoDeps.pipe(Component.provide([ExportSetup.layer, ImportSetup.layer, CopyShare.layer, ReadExportFile.layer]))

export default { component: Portable, events: IslandEvents } satisfies IslandModule
