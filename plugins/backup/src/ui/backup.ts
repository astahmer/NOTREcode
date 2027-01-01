import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { inlineError, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, Layer, Schema } from 'effect'
import {
  BackupResult,
  DatabaseSizes,
  installationBackup,
  installationDatabaseSizes,
  installationRestore,
  installationRestorePreview,
  RestorePlan,
} from '../backup-contracts.ts'
import { databaseSizesView } from './database-sizes-view.ts'

/**
 * The Backup section (`plans/work/ui-parity.md` §4.12): back up the whole installation (`installation.backup`), and restore
 * an archive only after `installation.restorePreview` showed what it would overwrite, behind a confirmation, because
 * `installation.restore` replaces the files it lists and the database. An Effect UI island (`effect-ui/island.ts`)
 * opened as a Settings tab. Below them, the size of each table as the last automatic backup measured it
 * (`installation.databaseSizes`, `database-sizes-view.ts`): the page reads that answer and never measures.
 */

export const BackupMessage = UiSchema.TaggedEnum({
  ClickedBackup: {},
  BackedUp: { result: BackupResult },
  TypedArchive: { value: Schema.String },
  ClickedPreview: {},
  Previewed: { plan: RestorePlan },
  ClickedRestore: { archive: Schema.String },
  Cancelled: {},
  Confirmed: {},
  Restored: { plan: RestorePlan },
  Failed: { message: Schema.String },
  ReadDatabaseSizes: { sizes: DatabaseSizes, now: Schema.Number },
  FailedDatabaseSizes: { message: Schema.String },
  ClickedRetrySizes: {},
  ToggledAllTables: {},
})

/** `installation.backup`: one archive of the database snapshot, config, plugins, trust and onboarding state. */
export class BackUp extends Command.Service<BackUp>()('backup-island/BackUp', {
  args: {},
  success: BackupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(installationBackup, {}).pipe(
          Effect.match({
            onSuccess: result => BackupMessage.BackedUp({ result }),
            onFailure: error => BackupMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `installation.restorePreview`: verifies every checksum and says what each entry would do. Writes nothing. */
export class PreviewRestore extends Command.Service<PreviewRestore>()('backup-island/PreviewRestore', {
  args: { archive: Schema.String },
  success: BackupMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ archive }: { readonly archive: string }) =>
        client.invoke(installationRestorePreview, { archive }).pipe(
          Effect.match({
            onSuccess: plan => BackupMessage.Previewed({ plan }),
            onFailure: error => BackupMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `installation.restore`: applies the previewed plan; the database this runtime has open is swapped in at the next start. */
/** Restore asks first: a person answers it in the page dialog, and their answer is `Confirmed` or `Cancelled`. */
export class AskConfirm extends Command.Service<AskConfirm>()('backup-island/AskConfirm', {
  args: { title: Schema.String, body: Schema.String, confirmLabel: Schema.String, danger: Schema.Boolean },
  success: BackupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({
        title,
        body,
        confirmLabel,
        danger,
      }: {
        readonly title: string
        readonly body: string
        readonly confirmLabel: string
        readonly danger: boolean
      }) =>
        askPerson<typeof BackupMessage.Type>(dialogs, {
          plugin: 'backup',
          title,
          body,
          confirmLabel,
          tone: danger ? 'danger' : 'primary',
          yes: BackupMessage.Confirmed(),
          no: BackupMessage.Cancelled(),
          busy: message => BackupMessage.Failed({ message }),
        })
    }),
  )
}

export class Restore extends Command.Service<Restore>()('backup-island/Restore', {
  args: { archive: Schema.String },
  success: BackupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ archive }: { readonly archive: string }) =>
        client.invoke(installationRestore, { archive, confirm: true }).pipe(
          Effect.match({
            onSuccess: plan => BackupMessage.Restored({ plan }),
            onFailure: error => BackupMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `installation.databaseSizes`: the last measurement, a small file on the server; the database is not read. */
export class ReadSizes extends Command.Service<ReadSizes>()('backup-island/ReadSizes', {
  args: {},
  success: BackupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all({ sizes: client.invoke(installationDatabaseSizes, {}), now: Clock.currentTimeMillis }).pipe(
          Effect.match({
            onSuccess: read => BackupMessage.ReadDatabaseSizes(read),
            onFailure: error => BackupMessage.FailedDatabaseSizes({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  form: css.class({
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
  result: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, padding: 1.25, backgroundColor: 'bg-muted', borderRadius: 'md' }),
  path: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  facts: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  fields: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 1.5 }),
  // The path field is a 44 px touch seat on a phone, as the buttons beside it are.
  field: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    flex: '1 1 260px',
    fontSize: 'sm',
    color: 'fg-muted',
    phone: { '& input': { minHeight: 'tap' } },
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  plan: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  files: css.class({ margin: 0, padding: 0, listStyle: 'none', fontFamily: 'mono', fontSize: 'xs', lineHeight: 'code', maxHeight: '240px', overflow: 'auto' }),
  file: css.class({ display: 'flex', gap: 1.5, overflowWrap: 'anywhere' }),
  change: css.class({ flex: 'none', width: '80px', color: 'fg-muted' }),
}

const BackupModel = Schema.Struct({
  /** The archive the restore field names; the last backup fills it, so a restore of it is one click away. */
  archive: Schema.String,
  result: Schema.NullOr(BackupResult),
  /**
   * The archive the shown plan was requested for, exactly as the field held it: the server may answer with a canonical
   * path, so the plan is tied to the request, not to what the answer named. `null` when no preview is in flight.
   */
  requested: Schema.NullOr(Schema.String),
  /** What the preview found for `requested`; `null` until one ran, and cleared when the field names another archive. */
  plan: Schema.NullOr(RestorePlan),
  /** The archive whose restore waits for its confirmation; `null` when none does. */
  pending: Schema.NullOr(Schema.String),
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  /** The last measurement, `null` until it was read; its failure is its own, so a backup's error never hides it. */
  sizes: Schema.NullOr(DatabaseSizes),
  sizesAt: Schema.Number,
  sizesError: Schema.String,
  allTables: Schema.Boolean,
})

type BackupModel = typeof BackupModel.Type
type BackupResultValue = typeof BackupResult.Type
type RestorePlanValue = typeof RestorePlan.Type

const BackupDef = Html.component({ name: 'Backup', model: BackupModel, message: BackupMessage, events: IslandEvents })

/** `2026-11-26 18:02` in UTC: the same moment in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

const countOf = (plan: RestorePlanValue): string => {
  const count = (action: RestorePlanValue['files'][number]['action']) => plan.files.filter(file => file.action === action).length
  return `${count('add')} added, ${count('change')} changed, ${count('unchanged')} unchanged${count('remove') > 0 ? `, ${count('remove')} removed` : ''}`
}

const databaseText = (plan: RestorePlanValue): string => {
  if (plan.database.action === 'unchanged') return 'The database is unchanged.'
  const verb = plan.database.action === 'add' ? 'added' : 'replaced'
  return plan.database.atRestart
    ? `The database would be ${verb} at the next start: this runtime has it open, so the restored copy is staged.`
    : `The database would be ${verb}.`
}

/** The plan the preview showed: what is verified, what changes, and the one next step. */
const planView = BackupDef.fragment((h, plan: RestorePlanValue) =>
  h.div
    .attr('data-restore-plan', '')
    .class(styles.plan)
    .children(
      h.p.attr('data-restore-archive', '').class(styles.path).children(plan.archive),
      h.p
        .class(styles.facts)
        .children(
          `${plan.verified ? 'checksums verified' : 'checksums not verified'} · ${plan.fresh ? 'a fresh home' : `restores into ${plan.home}`} · from ${moment(plan.createdAt)}`,
        ),
      h.p.class(settingsNote).children(countOf(plan)),
      h.p.class(settingsNote).children(databaseText(plan)),
      plan.files.length === 0
        ? []
        : h.ul
            .attr('data-restore-files', '')
            .class(styles.files)
            .children(
              ...plan.files.map(file =>
                h.li.key(file.path).class(styles.file).children(h.span.class(styles.change).children(file.action), h.span.children(file.path)),
              ),
            ),
      h.p.class(settingsNote).children(plan.next),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: plan.applied }, onPress: BackupMessage.ClickedRestore({ archive: plan.archive }) })
          .attr('data-action', 'restore')
          .class(buttonClasses.danger)
          .children('Restore'),
      ),
    ),
)

/** What the last backup wrote: its path, its size and what it left out. */
const resultView = BackupDef.fragment((h, result: BackupResultValue) =>
  h.div
    .attr('data-backup-result', '')
    .class(styles.result)
    .children(
      h.p.class(styles.path).children(result.archive),
      h.p
        .class(styles.facts)
        .children(
          `${result.files} file(s) · ${TextKit.bytes(result.bytes)} · database ${TextKit.bytes(result.database.bytes)} · ${result.database.migrations} migration(s)`,
        ),
      result.skipped.length === 0
        ? []
        : h.p.class(settingsNote).children(`Left out ${result.skipped.length} path(s): ${result.skipped.map(skipped => skipped.path).join(', ')}`),
      h.p.class(settingsNote).children(`Not in any backup: ${result.excluded.join('; ')}`),
    ),
)

export const BackupNoDeps = BackupDef.make({
  init: $ =>
    $.set({
      archive: '',
      result: null,
      requested: null,
      plan: null,
      pending: null,
      notice: '',
      error: '',
      busy: false,
      sizes: null,
      sizesAt: 0,
      sizesError: '',
      allTables: false,
    }).run(ReadSizes.make({})),
  update: {
    ClickedBackup: $ => $.evolve({ busy: true, notice: '', error: '' }).run(BackUp.make({})),
    // The new archive becomes the restore field's value: restoring the backup just written is the common next step.
    BackedUp: ($, { result }) =>
      $.evolve({
        busy: false,
        result,
        archive: result.archive,
        // The field now names another archive: its plan and any armed confirmation no longer apply.
        requested: null,
        plan: null,
        pending: null,
        notice: `Backed up to ${result.archive}.`,
      }),
    TypedArchive: ($, { value }) => {
      // The plan described the archive this preview asked for: another one drops it, and the confirmation armed from it,
      // rather than restore a backup the reader replaced. Both are the requested input, never the server's canonical path.
      const stillRequested = value.trim() === $.model.requested
      return $.evolve({
        archive: value,
        plan: stillRequested ? $.model.plan : null,
        pending: stillRequested ? $.model.pending : null,
      })
    },
    ClickedPreview: $ => {
      const archive = $.model.archive.trim()
      return $.evolve({ requested: archive, plan: null, pending: null, busy: true, notice: '', error: '' }).run(PreviewRestore.make({ archive }))
    },
    Previewed: ($, { plan }) =>
      // A previewed plan answers one request: when the reader replaced that archive meanwhile, it is not this field's.
      $.model.requested === null || $.model.requested === $.model.archive.trim()
        ? $.evolve({ busy: false, plan, error: '' })
        : $.evolve({ busy: false, plan: null }),
    ClickedRestore: ($, { archive }) =>
      $.evolve({ pending: archive, notice: '' }).run(
        AskConfirm.make({
          title: 'Restore this archive?',
          body: `${archive}: the files it lists are overwritten and its database replaces this one. Files it does not hold stay.`,
          confirmLabel: 'Restore',
          danger: true,
        }),
      ),
    Cancelled: $ => $.evolve({ pending: null }),
    Confirmed: $ => {
      const pending = $.model.pending
      if (pending === null) return $.evolve({})
      return $.evolve({ pending: null, busy: true, error: '' }).run(Restore.make({ archive: pending }))
    },
    Restored: ($, { plan }) => $.evolve({ busy: false, plan, notice: plan.next }),
    Failed: ($, { message }) => $.evolve({ busy: false, pending: null, error: message }),
    ReadDatabaseSizes: ($, { sizes, now }) => $.evolve({ sizes, sizesAt: now, sizesError: '' }),
    FailedDatabaseSizes: ($, { message }) => $.evolve({ sizesError: message }),
    ClickedRetrySizes: $ => $.evolve({ sizesError: '' }).run(ReadSizes.make({})),
    ToggledAllTables: $ => $.evolve({ allTables: !$.model.allTables }),
  },
  view: (h, model) => {
    const empty = model.result === null && model.plan === null && model.error === ''
    return h.section
      .attr('id', 'backup-panel')
      .attr('aria-busy', String(model.busy))
      .class(settingsPanel)
      .children(
        model.error === '' ? h.p.attr('id', 'backup-error') : h.p.attr('id', 'backup-error').attr('role', 'alert').class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attr('id', 'backup-notice').attr('role', 'status').class(settingsNote).children(model.notice),
        empty
          ? h.p
              .attr('id', 'backup-empty')
              .class(settingsNote)
              .children(
                'No backup yet. Back up now writes one archive of the database, settings, plugins, trust and onboarding state to NOTRECODE_HOME/backups.',
              )
          : [],
        model.result === null ? [] : resultView(h, model.result),
        h.div
          .attr('data-backup-form', '')
          .class(styles.form)
          .children(
            h.div.class(styles.actions).children(
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BackupMessage.ClickedBackup() })
                .attr('data-action', 'backup')
                .class(buttonClasses.primarySm)
                .children('Back up now'),
            ),
            h.div.class(styles.fields).children(
              h.label.class(styles.field).children(
                'Archive',
                h.input
                  .attr('id', 'backup-archive')
                  .attr('type', 'text')
                  .attr('aria-label', 'Archive')
                  .attr('placeholder', '<home>/.notrecode/backups/notrecode-20261126T201500Z.tar.gz')
                  .value(model.archive)
                  .on('input', ({ value }) => BackupMessage.TypedArchive({ value })),
              ),
              Button(h, {
                props: { type: 'button', disabled: model.busy || model.archive.trim() === '' },
                onPress: BackupMessage.ClickedPreview(),
              })
                .attr('data-action', 'preview')
                .class(buttonClasses.secondarySm)
                .children('Preview restore'),
            ),
            h.p
              .class(settingsNote)
              .children('A restore previews first: it verifies every checksum and lists what would change, and nothing is written until you confirm.'),
          ),
        model.plan === null ? [] : planView(h, model.plan),
        databaseSizesView(h, {
          sizes: model.sizes,
          now: model.sizesAt,
          error: model.sizesError,
          all: model.allTables,
          retry: BackupMessage.ClickedRetrySizes(),
          toggleAll: BackupMessage.ToggledAllTables(),
        }),
      )
  },
})

/** What the section tells the shell: the one upward event an island has. */
export const BackupEvents = IslandEvents

/** Backup on Effect UI: its Commands read and write through the page's connection. */
export const Backup = BackupNoDeps.pipe(
  Component.provide([ReadSizes.layer, BackUp.layer, PreviewRestore.layer, Restore.layer, AskConfirm.layer.pipe(Layer.provide(PageDialog.layer))]),
)

/** The plugin island `@notrecode/backup/ui/backup`: its component and the events it emits. */
export default { component: Backup, events: BackupEvents } satisfies IslandModule
