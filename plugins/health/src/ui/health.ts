import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { DoctorReport, installationDoctor } from '@notrecode/runtime-contracts/doctor'
import { Clock, Effect, Schema } from 'effect'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes, settingsPanel } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts, panelClasses, panelIcons } from '@notrecode/web-plugin/panel'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { HealthEntry, healthDismiss, healthList } from '../health-contracts.ts'

/**
 * The Health section (`plans/work/ui-parity.md` §4.8): the background failures `health.list` folds by `source|problem` —
 * failed usage records, inbox observers and deliveries, trace exports — and what `installation.doctor` finds. The
 * health plugin's Settings section (`ui-metadata.ts` `healthSettingsSection`).
 *
 * It replicates Sentry's issue stream and GitHub's checks list (research/panels-b14-2026-12-06.md): one row per
 * failure titled by what broke, its source in mono and how often and how lately it happened under it, a state chip at
 * the end; a failing row opens on its hint, the command that fixes it as a block to copy, its last error and Dismiss, a
 * recovered row folds until pressed. The page's two actions (Re-check, Run doctor) sit once at the top, and the doctor's
 * report is a checks list, worst first, each with its status glyph.
 */

export const HealthMessage = UiSchema.TaggedEnum({
  /** The list, and the clock it was read at: every "2m ago" a row says is measured from it. */
  Loaded: { entries: Schema.Array(HealthEntry), now: Schema.Number },
  LoadedDoctor: { report: DoctorReport },
  ClickedDismiss: { key: Schema.String },
  Dismissed: { key: Schema.String, removed: Schema.Boolean },
  ClickedDoctor: {},
  /** A hint's command, onto the clipboard. */
  ClickedCopyHint: { text: Schema.String },
  CopiedHint: { text: Schema.String },
  /** The list read again: one read for the installation, so it re-checks every row at once. */
  ClickedRecheck: {},
  /** A row's head was pressed: its details open, or fold again. */
  ToggledEntry: { key: Schema.String },
  Failed: { message: Schema.String },
})

type HealthMessage = typeof HealthMessage.Type

/** The background failures this installation recorded, newest first, recovered ones included. */
export class LoadHealth extends Command.Service<LoadHealth>()('health-island/LoadHealth', {
  args: {},
  success: HealthMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all([client.invoke(healthList, { includeRecovered: true }), Clock.currentTimeMillis]).pipe(
          Effect.match({
            onSuccess: ([result, now]) => HealthMessage.Loaded({ entries: result.entries, now }),
            onFailure: error => HealthMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `health.dismiss`: the entry goes away once its cause is fixed; a failure that repeats brings it back. */
export class Dismiss extends Command.Service<Dismiss>()('health-island/Dismiss', {
  args: { key: Schema.String },
  success: HealthMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key }: { readonly key: string }) =>
        client.invoke(healthDismiss, { key }).pipe(
          Effect.match({
            onSuccess: result => HealthMessage.Dismissed({ key, removed: result.removed }),
            onFailure: error => HealthMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `installation.doctor`: reads the installation and says how to fix each problem; writes nothing. */
export class RunDoctor extends Command.Service<RunDoctor>()('health-island/RunDoctor', {
  args: {},
  success: HealthMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(installationDoctor, {}).pipe(
          Effect.match({
            onSuccess: report => HealthMessage.LoadedDoctor({ report }),
            onFailure: error => HealthMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** A hint's command onto the clipboard: the same text the hint shows, so what is pasted is what was read. */
export class CopyHint extends Command.Service<CopyHint>()('health-island/CopyHint', {
  args: { text: Schema.String },
  success: HealthMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }): Effect.Effect<HealthMessage> =>
      copyText(text).pipe(
        Effect.flatMap(copied =>
          Effect.succeed<HealthMessage>(
            copied ? HealthMessage.CopiedHint({ text }) : HealthMessage.Failed({ message: `Could not copy ${text} — select it and copy it by hand.` }),
          ),
        ),
      ),
    ),
  )
}

const styles = {
  bar: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap', minWidth: 0 }),
  /** The row's head is the disclosure: the whole line is the target, 44 px on a phone like every row. */
  head: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    width: '100%',
    minWidth: 0,
    minHeight: '44px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'sm' },
  }),
  caret: css.class({
    color: 'fg-subtle',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    '[aria-expanded="true"] > &': { transform: 'rotate(90deg)' },
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 1, paddingInlineStart: '28px', minWidth: 0, phone: { paddingInlineStart: '0px' } }),
  /** The command a hint names, as a block to copy: GitHub's and Vercel's copyable snippet. */
  command: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    paddingInlineStart: '10px',
    paddingInlineEnd: '4px',
    paddingBlock: 0.5,
    borderRadius: 'md',
    backgroundColor: 'bg-code',
  }),
  commandText: css.class({ flex: '1 1 0', minWidth: 0, fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'nowrap', overflowX: 'auto' }),
  tap: css.class({ flex: 'none', phone: { minWidth: '44px', minHeight: '44px' } }),
  lastError: css.class({
    margin: 0,
    paddingBlock: 0.75,
    paddingInline: 1.25,
    backgroundColor: 'bg-code',
    borderRadius: 'md',
    fontFamily: 'mono',
    fontSize: 'xs',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  /** The toolbar's actions stay at the end even when there is no summary beside them. */
  end: css.class({ marginLeft: 'auto' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1.25 }),
  sectionTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
}

const HealthModel = Schema.Struct({
  entries: Schema.Array(HealthEntry),
  /** The clock the list was read at: the rows' ages are measured from it, so a redraw never moves them. */
  now: Schema.Number,
  /** The first `health.list` has not answered yet: the list is unknown, so the view says it is reading, not that it is empty. */
  loading: Schema.Boolean,
  /** The doctor's last report: `null` until Run doctor ran once. */
  doctor: Schema.NullOr(DoctorReport),
  /** The rows whose fold the person flipped: a failing row starts open, a recovered one folded. */
  flipped: Schema.Array(Schema.String),
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
})

type HealthModel = typeof HealthModel.Type
type HealthRow = typeof HealthEntry.Type
type HealthFinding = DoctorReport['findings'][number]
type H = Html.Tags<HealthMessage>

const HealthDef = Html.component({ name: 'Health', model: HealthModel, message: HealthMessage, events: IslandEvents })

/** `the usage write failed` → `The usage write failed`: the server writes a clause, the row reads it as a title. */
const sentence = (text: string): string => (text === '' ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`)

/** Whether a row shows its details: what its state opens with, unless the person flipped it. */
const isOpen = (model: HealthModel, row: HealthRow): boolean => (row.state === 'failing') !== model.flipped.includes(row.key)

/** The command a hint names in backticks — the one line a person pastes — or `null` when the hint is all prose. */
const commandOf = (hint: string): string | null => {
  const named = /`([^`]+)`/.exec(hint)?.[1]?.trim() ?? ''
  return named === '' ? null : named
}

/** The hint's command as a block to copy, or nothing at all: a hint with no command gets no empty button. */
const copyBlock = (h: H, hint: string) => {
  const command = commandOf(hint)
  if (command === null) return []
  return [
    h.div
      .attr('data-copy-hint', command)
      .class(styles.command)
      .children(
        h.code.class(styles.commandText).children(command),
        Button(h, { props: { type: 'button' }, onPress: HealthMessage.ClickedCopyHint({ text: command }) })
          .attr('aria-label', `Copy ${command}`)
          .attr('data-tip', 'Copy')
          .class(classes(buttonClasses.ghostSm, styles.tap))
          .children(h.span.attr('aria-hidden', 'true').class(iconMasks.copy)),
      ),
  ]
}

const stateChip = {
  failing: { label: 'Failing', tone: panelClasses.chipDanger },
  recovered: { label: 'Recovered', tone: panelClasses.chipSuccess },
} satisfies Record<HealthRow['state'], { readonly label: string; readonly tone: string }>

/** One failure, Sentry's row: what broke, its source and how often and how lately, its state; open, what to do next. */
const entryRow = HealthDef.fragment((h, model: HealthModel, row: HealthRow) => {
  const open = isOpen(model, row)
  const bodyId = `health-body-${row.key.replaceAll(/[^a-z0-9-]+/giu, '-')}`
  return h.li
    .key(row.key)
    .class(classes(panelClasses.row, panelClasses.rowStack))
    .attr('data-health', row.key)
    .attr('data-health-state', row.state)
    .attr('data-open', String(open))
    .children(
      h.button
        .attr('type', 'button')
        .attr('aria-expanded', String(open))
        .attr('aria-controls', bodyId)
        .attr('data-health-toggle', row.key)
        .class(styles.head)
        .on('click', () => HealthMessage.ToggledEntry({ key: row.key }))
        .children(
          h.span.attr('aria-hidden', 'true').class(classes(iconMasks.chevron, styles.caret)),
          h.span
            .class(panelClasses.rowMain)
            .children(
              h.span.attr('data-health-title', '').class(panelClasses.rowTitle).children(sentence(row.problem)),
              h.span
                .class(panelClasses.rowMeta)
                .children(
                  h.span.class(panelClasses.mono).children(row.source),
                  ` · ${TextKit.plural({ count: row.count, one: 'failure' })} · `,
                  h.span
                    .attr('data-tip', `First ${TextKit.timestamp({ at: row.firstAt })} · last ${TextKit.timestamp({ at: row.lastAt })}`)
                    .children(`last ${TextKit.age({ now: model.now, at: row.lastAt, style: 'detail' })}`),
                ),
            ),
          h.span.attr('data-health-chip', row.state).class(stateChip[row.state].tone).children(stateChip[row.state].label),
        ),
      open
        ? h.div
            .attr('id', bodyId)
            .class(styles.body)
            .children(
              h.p
                .attr('data-health-hint', '')
                .class(panelClasses.note)
                .children(...PanelParts.inlineCode(h, row.hint)),
              copyBlock(h, row.hint),
              row.lastError === null ? [] : h.pre.class(styles.lastError).children(row.lastError),
              h.div.class(styles.actions).children(
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HealthMessage.ClickedDismiss({ key: row.key }) })
                  .attr('data-health-action', 'dismiss')
                  .class(classes(buttonClasses.ghostSm, styles.tap))
                  .children('Dismiss'),
              ),
            )
        : [],
    )
})

/** How much a check asks of the reader: the failures first, then the warnings, then what passed and what never ran. */
const statusRank = { fail: 0, warn: 1, ok: 2, skipped: 3 } satisfies Record<HealthFinding['status'], number>

/** The report's findings, worst first; ties keep the doctor's own order, which is how a person compares two runs. */
const orderedFindings = (findings: ReadonlyArray<HealthFinding>): ReadonlyArray<HealthFinding> =>
  [...findings].sort((left, right) => statusRank[left.status] - statusRank[right.status])

const checkChip = {
  fail: { label: 'Failed', one: 'failed', many: 'failed', tone: panelClasses.chipDanger },
  warn: { label: 'Warning', one: 'warning', many: 'warnings', tone: panelClasses.chipWarning },
  ok: { label: 'Passed', one: 'passed', many: 'passed', tone: panelClasses.chipSuccess },
  skipped: { label: 'Skipped', one: 'skipped', many: 'skipped', tone: panelClasses.chip },
} satisfies Record<HealthFinding['status'], { readonly label: string; readonly one: string; readonly many: string; readonly tone: string }>

/** `1 warning · 1 passed · 1 skipped`, worst first: GitHub's checks summary line. */
const reportSummary = (report: DoctorReport): string =>
  (['fail', 'warn', 'ok', 'skipped'] as const)
    .map(status => ({ status, count: report.findings.filter(finding => finding.status === status).length }))
    .filter(each => each.count > 0)
    .map(each => TextKit.plural({ count: each.count, one: checkChip[each.status].one, many: checkChip[each.status].many }))
    .join(' · ')

/** What Run doctor found, GitHub's checks list: a summary, then each check worst first with its status, hint and command. */
const doctorView = HealthDef.fragment((h, report: DoctorReport) =>
  h.div
    .attr('data-doctor', '')
    .class(styles.section)
    .children(
      h.div.class(styles.bar).children(
        h.h3.class(styles.sectionTitle).children('Doctor'),
        h.p
          .attr('data-doctor-worst', report.worst)
          .class(panelClasses.note)
          .children(report.worst === 'ok' ? 'Everything checked out.' : reportSummary(report)),
      ),
      h.ul
        .attr('data-doctor-checks', '')
        .class(panelClasses.list)
        .children(
          ...orderedFindings(report.findings).map(finding =>
            h.li
              .key(finding.check)
              .attr('data-doctor-check', finding.check)
              .class(classes(panelClasses.row, panelClasses.rowStack))
              .children(
                h.div
                  .class(panelClasses.rowHead)
                  .children(
                    h.span
                      .class(panelClasses.rowMain)
                      .children(
                        h.span.class(panelClasses.rowTitle).children(sentence(finding.summary)),
                        h.span.class(panelClasses.mono).children(finding.check),
                      ),
                    h.span.attr('data-doctor-status', finding.status).class(checkChip[finding.status].tone).children(checkChip[finding.status].label),
                  ),
                finding.hint === null ? [] : h.p.class(panelClasses.note).children(...PanelParts.inlineCode(h, finding.hint)),
                finding.hint === null ? [] : copyBlock(h, finding.hint),
              ),
          ),
        ),
    ),
)

/** `2 failing · 1 recovered`: what the list holds, before any row is read. */
const listSummary = (entries: ReadonlyArray<HealthRow>): string => {
  const failing = entries.filter(entry => entry.state === 'failing').length
  const recovered = entries.length - failing
  return [failing === 0 ? '' : `${failing} failing`, recovered === 0 ? '' : `${recovered} recovered`].filter(each => each !== '').join(' · ')
}

export const HealthNoDeps = HealthDef.make({
  init: $ => $.set({ entries: [], now: 0, loading: true, doctor: null, flipped: [], notice: '', error: '', busy: false }).run(LoadHealth.make()),
  update: {
    Loaded: ($, { entries, now }) => $.evolve({ entries, now, loading: false, busy: false, error: '' }),
    LoadedDoctor: ($, { report }) => $.evolve({ doctor: report, busy: false, error: '' }),
    ClickedDismiss: ($, { key }) => $.evolve({ busy: true, notice: '', error: '' }).run(Dismiss.make({ key })),
    Dismissed: ($, { key, removed }) => {
      const title = sentence($.model.entries.find(entry => entry.key === key)?.problem ?? key)
      return $.evolve({ busy: false, notice: removed ? `Dismissed “${title}”.` : `“${title}” was already gone.` }).run(LoadHealth.make())
    },
    ClickedDoctor: $ => $.evolve({ busy: true, notice: '', error: '' }).run(RunDoctor.make({})),
    // Copying never leaves the page, so it is not busy: the list stays usable while a read is in flight.
    ClickedCopyHint: ($, { text }) => $.run(CopyHint.make({ text })),
    CopiedHint: ($, { text }) => $.evolve({ notice: `Copied ${text}.`, error: '' }),
    ClickedRecheck: $ => $.evolve({ busy: true, notice: '', error: '' }).run(LoadHealth.make()),
    ToggledEntry: ($, { key }) => $.evolve({ flipped: flipped => (flipped.includes(key) ? flipped.filter(each => each !== key) : [...flipped, key]) }),
    Failed: ($, { message }) => $.evolve({ busy: false, loading: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'health-panel')
      .attr('aria-busy', String(model.busy))
      .class(settingsPanel)
      .children(
        // The page's two actions, once: Sentry's and GitHub's toolbar over the list, never a button row per item.
        h.div.class(styles.bar).children(
          h.p
            .attr('id', 'health-summary')
            .class(panelClasses.note)
            .children(model.loading ? 'Reading the background failures…' : model.entries.length === 0 ? '' : listSummary(model.entries)),
          h.div.class(classes(styles.actions, styles.end)).children(
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HealthMessage.ClickedRecheck() })
              .attr('data-action', 'recheck-all')
              .class(classes(buttonClasses.secondarySm, styles.tap))
              .children('Re-check'),
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HealthMessage.ClickedDoctor() })
              .attr('data-action', 'doctor')
              .class(classes(buttonClasses.secondarySm, styles.tap))
              .children('Run doctor'),
          ),
        ),
        model.error === '' ? h.p.attr('id', 'health-error') : PanelParts.error(h, { id: 'health-error', message: model.error }),
        model.notice === '' ? [] : h.p.attr('id', 'health-notice').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.entries.length === 0
          ? model.loading
            ? // The read is in flight: the list is unknown, so nothing claims there is no failure.
              PanelParts.loading(h, { label: 'Reading the background failures', rows: 2, marker: 'data-health-loading' })
            : // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
              model.error === ''
              ? PanelParts.empty(h, { icon: panelIcons.check, title: 'No background failures', marker: 'data-health-empty' })
              : []
          : h.ul
              .attr('id', 'health-list')
              .class(panelClasses.list)
              .children(...model.entries.map(row => entryRow(h, model, row))),
        model.doctor === null ? [] : doctorView(h, model.doctor),
      ),
})

/** Health on Effect UI: its Commands read, dismiss and copy through the page's connection and the clipboard. */
const Health = HealthNoDeps.pipe(Component.provide([LoadHealth.layer, Dismiss.layer, RunDoctor.layer, CopyHint.layer]))

export default { component: Health, events: IslandEvents } satisfies IslandModule
