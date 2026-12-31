import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { DoctorReport, installationDoctor } from '@notrecode/runtime-contracts/doctor'
import { Clock, Effect, Option, Schema } from 'effect'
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
import { HealthTarget } from '@notrecode/runtime-contracts/health'
import { HealthEntry, healthDismiss, healthList, healthStartThread, healthThreads } from '../health-contracts.ts'

/**
 * The Health section (`plans/work/ui-parity.md` §4.8): the background failures `health.list` folds by `source|problem` —
 * failed usage records, inbox observers and deliveries, trace exports — and what `installation.doctor` finds. The
 * health plugin's Settings section (`ui-metadata.ts` `healthSettingsSection`).
 *
 * It replicates Sentry's issue stream and GitHub's checks list (research/panels-b14-2026-12-06.md): one row per
 * failure titled by what broke, its source in mono and how often and how lately it happened under it, a state chip at
 * the end. Failures open on the hint and actions. Error details and earlier recoveries fold separately.
 * The page's two actions (Re-check, Run doctor) sit once at the top. Run doctor opens
 * its own section right under that toolbar, above the list: it says at once that it is checking, then shows the report
 * (the failed and warning checks worst first, the passed ones folded into one line) with the time it ran, or why it could
 * not run. The doctor has its own running state, so Re-check, Dismiss and the folds stay usable while it checks.
 */

/** A thread started from a row or check (`target`), still open: what the row's button says and where it opens. */
const ThreadLink = Schema.Struct({ target: Schema.String, threadId: Schema.String, title: Schema.String })
type ThreadLink = typeof ThreadLink.Type

export const HealthMessage = UiSchema.TaggedEnum({
  /** The list, and the clock it was read at: every "2m ago" a row says is measured from it. `threads` is the open-thread read, absent when it failed. */
  Loaded: {
    entries: Schema.Array(HealthEntry),
    now: Schema.Number,
    threads: Schema.optionalKey(Schema.Struct({ available: Schema.Boolean, links: Schema.Array(ThreadLink) })),
  },
  /** The doctor's answer, and the clock it was read at: the report says when it ran. */
  LoadedDoctor: { report: DoctorReport, now: Schema.Number },
  /** The doctor could not answer; the time is when it was tried. */
  FailedDoctor: { message: Schema.String, now: Schema.Number },
  ToggledDoctorPassed: {},
  ToggledRecovered: {},
  ToggledLastError: { key: Schema.String },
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
  /** Start a thread on a failing row (`row:<key>`) or a warning or failing check (`check:<check>`). */
  ClickedStartThread: { target: Schema.String },
  /** The thread was started, or the one already linked was found: it opens, and its message box gets the text when new. */
  StartedThread: { target: Schema.String, threadId: Schema.String, title: Schema.String, text: Schema.String, existed: Schema.Boolean },
  /** The start did not happen: its message is shown under the row or check that was pressed, not at the top of the page. */
  StartFailed: { target: Schema.String, message: Schema.String },
  /** A thread that is linked to a row or check opens in a tab; nothing is typed into it. */
  ClickedOpenThread: { threadId: Schema.String },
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

      // The open threads are read beside the list: a failed thread read leaves the list as it is, and its rows offer Start a thread.
      return () =>
        Effect.all(
          [
            client.invoke(healthList, { includeRecovered: true }),
            client.invoke(healthThreads, {}).pipe(
              Effect.map(threads => ({ available: threads.available, links: threads.links })),
              Effect.catchCause(() => Effect.succeed(undefined)),
            ),
            Clock.currentTimeMillis,
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.match({
            onSuccess: ([result, threads, now]) => HealthMessage.Loaded({ entries: result.entries, now, ...(threads === undefined ? {} : { threads }) }),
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

      // Every way the doctor can end is an answer of its own (a defect too), so the doctor's running state always ends.
      return () =>
        Effect.all([
          client.invoke(installationDoctor, {}).pipe(
            Effect.match({
              onSuccess: report => ({ ok: true as const, report }),
              onFailure: error => ({ ok: false as const, message: describeError(error) }),
            }),
            Effect.catchDefect(defect => Effect.succeed({ ok: false as const, message: describeError(defect) })),
          ),
          Clock.currentTimeMillis,
        ]).pipe(
          Effect.map(([answer, now]) =>
            answer.ok ? HealthMessage.LoadedDoctor({ report: answer.report, now }) : HealthMessage.FailedDoctor({ message: answer.message, now }),
          ),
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

const StartFailure = Schema.Struct({ reason: Schema.String, hint: Schema.String })

/** The reason and the next step of a start that did not happen, in words; any other failure is described as usual. */
const startFailure = (error: unknown): string => {
  const typed = Schema.decodeUnknownOption(StartFailure)(error)
  return Option.isSome(typed) ? `${typed.value.reason.charAt(0).toUpperCase()}${typed.value.reason.slice(1)}. ${typed.value.hint}` : describeError(error)
}

/**
 * Start a thread from a row or a check: the server makes the thread (or finds the one already open for it) and answers with
 * the text its message box gets. Nothing is sent; the page opens the thread and types the text.
 */
export class StartThread extends Command.Service<StartThread>()('health-island/StartThread', { args: { target: Schema.String }, success: HealthMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ target }: { readonly target: string }) => {
        const subject =
          target === HealthTarget.all
            ? { all: true }
            : target.startsWith('row:')
              ? { key: target.slice('row:'.length) }
              : { check: target.slice('check:'.length) }
        return client.invoke(healthStartThread, subject).pipe(
          Effect.map(started =>
            HealthMessage.StartedThread({ target, threadId: started.threadId, title: started.title, text: started.text, existed: started.existed }),
          ),
          Effect.catch(error => Effect.succeed(HealthMessage.StartFailed({ target, message: startFailure(error) }))),
          Effect.catchDefect(defect => Effect.succeed(HealthMessage.StartFailed({ target, message: startFailure(defect) }))),
        )
      }
    }),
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
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '100%',
    minWidth: 0,
    paddingInlineStart: '10px',
    paddingInlineEnd: '4px',
    paddingBlock: 0.5,
    borderRadius: 'md',
    backgroundColor: 'bg-code',
  }),
  commandText: css.class({ flex: '1 1 0', minWidth: 0, fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'nowrap', overflowX: 'auto' }),
  tap: css.class({ flex: 'none', phone: { minWidth: 'tap', minHeight: 'tap' } }),
  /** A doctor check's row: its text may shrink and wrap inside the section, a long word or inline code breaks anywhere, the status stays whole. */
  checkHead: css.class({ width: '100%', maxWidth: '100%', minWidth: 0 }),
  checkMain: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  checkStatus: css.class({ flex: 'none' }),
  checkHint: css.class({
    width: '100%',
    maxWidth: '100%',
    minWidth: 0,
    overflowWrap: 'anywhere',
    '& code': { whiteSpace: 'normal', overflowWrap: 'anywhere' },
  }),
  /** The folded line of passed checks: a text button, 44 px high on a phone like every other target. */
  fold: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    alignSelf: 'flex-start',
    minHeight: '28px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    phone: { minHeight: 'tap' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'sm' },
  }),
  lastError: css.class({
    margin: 0,
    maxHeight: '10em',
    overflowY: 'auto',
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
  /** Run doctor's own state: it is checking, or it is not. Nothing else waits on it. */
  doctorState: Schema.Literals(['idle', 'running']),
  /** The doctor's last report and the time it ran: `null` until Run doctor answered once. An earlier report stays while a new run checks. */
  doctor: Schema.NullOr(Schema.Struct({ report: DoctorReport, at: Schema.Number })),
  /** Why the last Run doctor could not answer, and when it was tried: `null` when the last try answered. */
  doctorFailure: Schema.NullOr(Schema.Struct({ message: Schema.String, at: Schema.Number })),
  /** Whether the passed and skipped checks are open: folded until the person opens them. */
  doctorPassedOpen: Schema.Boolean,
  recoveredOpen: Schema.Boolean,
  errorsOpen: Schema.Array(Schema.String),
  /** The rows whose fold the person flipped: a failing row starts open, a recovered one folded. */
  flipped: Schema.Array(Schema.String),
  /** The threads still open for a row or check: their button says Open thread. */
  threads: Schema.Array(ThreadLink),
  /**
   * The message each start of this page visit wrote, by its target: it sits under the row's or check's button, so a text
   * the box could not take (the page had not opened the thread yet, or the box was not empty) is still there to copy. It
   * goes when its row is dismissed or its thread is started again.
   */
  texts: Schema.Array(Schema.Struct({ target: Schema.String, text: Schema.String })),
  /** Whether the threads plugin is on: when it is off, no row offers a thread at all. */
  threadsAvailable: Schema.Boolean,
  /** The target whose thread is being started, or `''`: that button shows the working state. */
  starting: Schema.String,
  /** The last start that did not happen: its message sits under the row or check pressed, until the next press of a start. */
  startError: Schema.NullOr(Schema.Struct({ target: Schema.String, message: Schema.String })),
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
})

type HealthModel = typeof HealthModel.Type
type HealthRow = typeof HealthEntry.Type
type HealthFinding = DoctorReport['findings'][number]
type H = Html.H<typeof HealthMessage.Type>

const HealthDef = Html.component({ name: 'Health', model: HealthModel, message: HealthMessage, events: IslandEvents })

/** `the usage write failed` → `The usage write failed`: the server writes a clause, the row reads it as a title. */
const sentence = (text: string): string => (text === '' ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`)

/** Whether a row shows its details: what its state opens with, unless the person flipped it. */
const isOpen = (model: HealthModel, row: HealthRow): boolean => (row.state === 'failing') !== model.flipped.includes(row.key)

const toggleKey = (keys: ReadonlyArray<string>, key: string) => (keys.includes(key) ? keys.filter(each => each !== key) : [...keys, key])

/**
 * The thread button of a failing row or a warning or failing check: Open thread when a thread is still open for it, else
 * Start a thread. Nothing when the threads plugin is off. The button shows the working state while its start is waiting.
 */
const threadAction = (h: H, model: HealthModel, target: string) => {
  if (!model.threadsAvailable) return []
  const link = model.threads.find(each => each.target === target)
  if (link !== undefined) {
    return [
      Button(h, { props: { type: 'button' }, onPress: HealthMessage.ClickedOpenThread({ threadId: link.threadId }) })
        .attr('data-health-action', 'open-thread')
        .attr('data-thread-target', target)
        .class(classes(buttonClasses.secondarySm, styles.tap))
        .children(target === HealthTarget.all ? 'Open thread for all' : 'Open thread'),
    ]
  }
  const starting = model.starting === target
  return [
    Button(h, { props: { type: 'button', disabled: model.starting !== '' }, onPress: HealthMessage.ClickedStartThread({ target }) })
      .attr('data-health-action', 'start-thread')
      .attr('data-thread-target', target)
      .attr('aria-busy', String(starting))
      .class(classes(buttonClasses.secondarySm, styles.tap))
      .children(starting ? 'Starting…' : target === HealthTarget.all ? 'Start one thread for all' : 'Start a thread'),
  ]
}

/**
 * The message of a start that did not happen, right under the button that was pressed: its target's row or check only, so
 * two rows never show one message. It goes away at the next press of a start.
 */
const startAlert = (h: H, model: HealthModel, target: string) =>
  model.startError === null || model.startError.target !== target
    ? []
    : [PanelParts.error(h, { id: `health-start-error-${target.replaceAll(/[^a-z0-9-]+/giu, '-')}`, message: model.startError.message })]

/**
 * The message a start of this page visit wrote, under the row's or check's button: one quiet line with a copy button, so
 * the text is kept even when the page could not put it in the thread's box. Nothing when no start wrote one here.
 */
const keptText = (h: H, model: HealthModel, target: string) => {
  const kept = model.texts.find(each => each.target === target)
  if (kept === undefined) return []
  return [
    h.div
      .attr('data-health-kept', target)
      .class(styles.command)
      .children(
        h.span.class(panelClasses.note).children('Its message, if the box is empty:'),
        h.code.class(styles.commandText).children(kept.text),
        Button(h, { props: { type: 'button' }, onPress: HealthMessage.ClickedCopyHint({ text: kept.text }) })
          .attr('aria-label', 'Copy its message')
          .attr('data-tip', 'Copy')
          .class(classes(buttonClasses.ghostSm, styles.tap))
          .children(h.span.attr('aria-hidden', 'true').class(iconMasks.copy)),
      ),
  ]
}

/** The command a hint names in backticks — the one line a person pastes — or `null` when the hint is all prose. */
const commandOf = (hint: string): string | null => {
  for (const match of hint.matchAll(/`([^`]+)`/g)) {
    const snippet = match[1]?.trim() ?? ''
    if (snippet.includes(' ') && !/[\r\n]/.test(snippet)) return snippet
  }
  return null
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
  unconfirmed: { label: 'Unconfirmed', tone: panelClasses.chipWarning },
  recovered: { label: 'Recovered', tone: panelClasses.chipSuccess },
} satisfies Record<HealthRow['state'], { readonly label: string; readonly tone: string }>

/** One failure, Sentry's row: what broke, its source and how often and how lately, its state; open, what to do next. */
const entryRow = HealthDef.fragment((h, model: HealthModel, row: HealthRow) => {
  const open = isOpen(model, row)
  const errorOpen = model.errorsOpen.includes(row.key)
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
            .class(classes(panelClasses.rowMain, styles.checkMain))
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
          h.span.attr('data-health-chip', row.state).class(classes(stateChip[row.state].tone, styles.checkStatus)).children(stateChip[row.state].label),
        ),
      row.state === 'unconfirmed'
        ? h.p.class(panelClasses.note).children('Not seen since restart', ` · Last seen ${TextKit.timestamp({ at: row.lastAt })}`)
        : [],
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
              row.lastError === null || row.lastError.trim() === ''
                ? []
                : [
                    h.button
                      .attr('type', 'button')
                      .attr('aria-expanded', String(errorOpen))
                      .class(classes(styles.fold, styles.tap))
                      .on('click', () => HealthMessage.ToggledLastError({ key: row.key }))
                      .children(h.span.attr('aria-hidden', 'true').class(classes(iconMasks.chevron, styles.caret)), 'Last error'),
                    ...(errorOpen ? [h.pre.attr('data-health-error-text', '').attr('tabindex', '0').class(styles.lastError).children(row.lastError)] : []),
                  ],
              h.div.class(styles.actions).children(
                ...(row.state !== 'recovered' ? threadAction(h, model, HealthTarget.row(row.key)) : []),
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HealthMessage.ClickedDismiss({ key: row.key }) })
                  .attr('data-health-action', 'dismiss')
                  .class(classes(buttonClasses.ghostSm, styles.tap))
                  .children('Dismiss'),
              ),
              ...(row.state !== 'recovered' ? keptText(h, model, HealthTarget.row(row.key)) : []),
              ...(row.state !== 'recovered' ? startAlert(h, model, HealthTarget.row(row.key)) : []),
            )
        : [],
    )
})

/** Keep the newest first within each group. A lone recovered row already folds into one line. */
const entryList = HealthDef.fragment((h, model: HealthModel) => {
  const failing = model.entries.filter(row => row.state === 'failing')
  const unconfirmed = model.entries.filter(row => row.state === 'unconfirmed')
  const recovered = model.entries.filter(row => row.state === 'recovered')
  return h.ul
    .attr('id', 'health-list')
    .class(panelClasses.list)
    .children(
      ...failing.map(row => entryRow(h, model, row)),
      ...unconfirmed.map(row => entryRow(h, model, row)),
      ...(recovered.length > 1
        ? [
            h.li.key('recovered').children(
              h.button
                .attr('type', 'button')
                .attr('data-health-recovered', '')
                .attr('aria-expanded', String(model.recoveredOpen))
                .class(classes(styles.fold, styles.tap))
                .on('click', () => HealthMessage.ToggledRecovered())
                .children(h.span.attr('aria-hidden', 'true').class(classes(iconMasks.chevron, styles.caret)), `${recovered.length} recovered`),
            ),
          ]
        : []),
      ...(recovered.length === 1 || model.recoveredOpen ? recovered.map(row => entryRow(h, model, row)) : []),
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

/** One check: its summary, its check name, its status, and the hint with its command to copy. */
const checkRow = HealthDef.fragment((h, model: HealthModel, finding: HealthFinding) =>
  h.li
    .key(finding.check)
    .attr('data-doctor-check', finding.check)
    .class(classes(panelClasses.row, panelClasses.rowStack))
    .children(
      h.div
        .class(classes(panelClasses.rowHead, styles.checkHead))
        .children(
          h.span
            .class(classes(panelClasses.rowMain, styles.checkMain))
            .children(h.span.class(panelClasses.rowTitle).children(sentence(finding.summary)), h.span.class(panelClasses.mono).children(finding.check)),
          h.span
            .attr('data-doctor-status', finding.status)
            .class(classes(checkChip[finding.status].tone, styles.checkStatus))
            .children(checkChip[finding.status].label),
        ),
      finding.hint === null ? [] : h.p.class(classes(panelClasses.note, styles.checkHint)).children(...PanelParts.inlineCode(h, finding.hint)),
      finding.hint === null ? [] : copyBlock(h, finding.hint),
      // Only a warning or a failure offers a thread; a passed or skipped check has nothing to start one for.
      finding.status === 'fail' || finding.status === 'warn'
        ? h.div.class(styles.actions).children(...threadAction(h, model, HealthTarget.check(finding.check)))
        : [],
      finding.status === 'fail' || finding.status === 'warn' ? keptText(h, model, HealthTarget.check(finding.check)) : [],
      finding.status === 'fail' || finding.status === 'warn' ? startAlert(h, model, HealthTarget.check(finding.check)) : [],
    ),
)

/** The checks a person must read: failed and warned, worst first. */
const needsReading = (findings: ReadonlyArray<HealthFinding>): ReadonlyArray<HealthFinding> =>
  orderedFindings(findings).filter(finding => finding.status === 'fail' || finding.status === 'warn')

/** The checks that passed or never ran: folded into one line that opens on a press. */
const passedChecks = (findings: ReadonlyArray<HealthFinding>): ReadonlyArray<HealthFinding> =>
  orderedFindings(findings).filter(finding => finding.status === 'ok' || finding.status === 'skipped')

/** `17 passed · 1 skipped`: the folded line's label. */
const passedSummary = (findings: ReadonlyArray<HealthFinding>): string =>
  (['ok', 'skipped'] as const)
    .map(status => ({ status, count: findings.filter(finding => finding.status === status).length }))
    .filter(each => each.count > 0)
    .map(each => TextKit.plural({ count: each.count, one: checkChip[each.status].one, many: checkChip[each.status].many }))
    .join(' · ')

/**
 * Run doctor's section, right under the toolbar and above the list: a status line (checking, the summary, or that it did not
 * finish), the time of the last answer, its error with the time tried, the failed and warned checks, and the passed ones folded.
 */
const doctorSection = HealthDef.fragment((h, model: HealthModel) => {
  const running = model.doctorState === 'running'
  const answer = model.doctor
  const failure = model.doctorFailure
  const status = running
    ? 'Checking this installation…'
    : answer !== null
      ? answer.report.worst === 'ok'
        ? 'Everything checked out.'
        : reportSummary(answer.report)
      : 'Run doctor did not finish.'
  return h.div
    .attr('data-doctor', '')
    .class(styles.section)
    .children(
      h.div.class(styles.bar).children(
        h.h3.class(styles.sectionTitle).children('Doctor'),
        h.p
          .attr('role', 'status')
          .attr('data-doctor-worst', running || answer === null ? '' : answer.report.worst)
          .class(panelClasses.note)
          .children(status),
      ),
      answer === null
        ? []
        : h.p
            .attr('data-doctor-ran', '')
            .class(panelClasses.note)
            .children(`Ran at ${TextKit.time({ at: answer.at })}`),
      failure === null
        ? []
        : PanelParts.error(h, {
            id: 'health-doctor-error',
            message: failure.message,
            recovery: `Tried at ${TextKit.time({ at: failure.at })}. Press Run doctor to retry.`,
          }),
      // Flat on purpose: the scene walker reads each child as one node, so a nested list of nodes is not a child it can read.
      ...(answer === null
        ? []
        : [
            ...(needsReading(answer.report.findings).length === 0
              ? []
              : [
                  h.ul
                    .attr('data-doctor-checks', '')
                    .class(panelClasses.list)
                    .children(...needsReading(answer.report.findings).map(finding => checkRow(h, model, finding))),
                ]),
            ...(passedChecks(answer.report.findings).length === 0
              ? []
              : [
                  h.button
                    .attr('type', 'button')
                    .attr('data-doctor-passed', '')
                    .attr('aria-expanded', String(model.doctorPassedOpen))
                    .attr('aria-controls', 'health-doctor-passed')
                    .class(classes(styles.fold, styles.tap))
                    .on('click', () => HealthMessage.ToggledDoctorPassed())
                    .children(h.span.attr('aria-hidden', 'true').class(classes(iconMasks.chevron, styles.caret)), passedSummary(answer.report.findings)),
                ]),
            ...(answer !== null && model.doctorPassedOpen && passedChecks(answer.report.findings).length > 0
              ? [
                  h.ul
                    .attr('id', 'health-doctor-passed')
                    .class(panelClasses.list)
                    .children(...passedChecks(answer.report.findings).map(finding => checkRow(h, model, finding))),
                ]
              : []),
          ]),
    )
})

/** `2 failing · 1 recovered`: what the list holds, before any row is read. */
const listSummary = (entries: ReadonlyArray<HealthRow>): string => {
  const failing = entries.filter(entry => entry.state === 'failing').length
  const unconfirmed = entries.filter(entry => entry.state === 'unconfirmed').length
  const recovered = entries.length - failing - unconfirmed
  return [failing === 0 ? '' : `${failing} failing`, unconfirmed === 0 ? '' : `${unconfirmed} unconfirmed`, recovered === 0 ? '' : `${recovered} recovered`]
    .filter(each => each !== '')
    .join(' · ')
}

export const HealthNoDeps = HealthDef.make({
  init: $ =>
    $.set({
      entries: [],
      now: 0,
      loading: true,
      doctorState: 'idle',
      doctor: null,
      doctorFailure: null,
      doctorPassedOpen: false,
      recoveredOpen: false,
      errorsOpen: [],
      flipped: [],
      threads: [],
      texts: [],
      threadsAvailable: true,
      starting: '',
      startError: null,
      notice: '',
      error: '',
      busy: false,
    }).run(LoadHealth.make()),
  update: {
    // A thread read that failed keeps what the page knows; the start itself says whether a thread can be made.
    Loaded: ($, { entries, now, threads }) =>
      $.evolve({
        entries,
        now,
        loading: false,
        busy: false,
        error: '',
        threads: threads?.links ?? $.model.threads,
        threadsAvailable: threads?.available ?? $.model.threadsAvailable,
      }),
    // The doctor's answer ends its own running state only; a list read in flight is not the doctor's.
    LoadedDoctor: ($, { report, now }) => $.evolve({ doctorState: 'idle', doctor: { report, at: now }, doctorFailure: null }),
    FailedDoctor: ($, { message, now }) => $.evolve({ doctorState: 'idle', doctorFailure: { message, at: now } }),
    ToggledDoctorPassed: $ => $.evolve({ doctorPassedOpen: open => !open }),
    ToggledRecovered: $ => $.evolve({ recoveredOpen: open => !open }),
    ToggledLastError: ($, { key }) => $.evolve({ errorsOpen: keys => toggleKey(keys, key) }),
    ClickedDismiss: ($, { key }) => $.evolve({ busy: true, notice: '', error: '' }).run(Dismiss.make({ key })),
    Dismissed: ($, { key, removed }) => {
      const title = sentence($.model.entries.find(entry => entry.key === key)?.problem ?? key)
      const target = HealthTarget.row(key)
      return $.evolve({
        busy: false,
        notice: removed ? `Dismissed “${title}”.` : `“${title}” was already gone.`,
        errorsOpen: keys => keys.filter(each => each !== key),
        flipped: keys => keys.filter(each => each !== key),
        texts: texts => texts.filter(each => each.target !== target),
      }).run(LoadHealth.make())
    },
    // Run doctor has its own state: Re-check, Dismiss and the folds stay usable while it checks.
    ClickedDoctor: $ => $.evolve({ doctorState: 'running', doctorFailure: null }).run(RunDoctor.make({})),
    // Copying never leaves the page, so it is not busy: the list stays usable while a read is in flight.
    ClickedCopyHint: ($, { text }) => $.run(CopyHint.make({ text })),
    CopiedHint: ($, { text }) => $.evolve({ notice: `Copied ${text}.`, error: '' }),
    ClickedRecheck: $ => $.evolve({ busy: true, notice: '', error: '' }).run(LoadHealth.make()),
    ToggledEntry: ($, { key }) => $.evolve({ flipped: keys => toggleKey(keys, key) }),
    // One start at a time: a press while a start waits does nothing, so two presses make one thread.
    ClickedStartThread: ($, { target }) =>
      $.model.starting !== '' ? $ : $.evolve({ starting: target, startError: null, notice: '', error: '' }).run(StartThread.make({ target })),
    StartedThread: ($, { target, threadId, title, text, existed }) => {
      const threads = [...$.model.threads.filter(each => each.target !== target), { target, threadId, title }]
      const texts = [...$.model.texts.filter(each => each.target !== target), { target, text }]
      const notice = existed
        ? `Opened “${sentence(title)}”, the thread already open for it.`
        : `Started “${sentence(title)}”: its message is written, not sent.`
      // One command opens the thread in front with the text in its message box; an open thread's draft is never overwritten.
      const input = existed ? { threadId, newTab: true } : { threadId, newTab: true, draft: text }
      return $.evolve({ starting: '', startError: null, notice, threads, texts }).emit(IslandEvents.RunCommand({ command: 'thread.open', input }))
    },
    // A start that did not happen ends its own waiting only; the page's loading, busy and top error are not its.
    StartFailed: ($, { target, message }) => $.evolve({ starting: '', startError: { target, message } }),
    ClickedOpenThread: ($, { threadId }) => $.emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId, newTab: true } })),
    // A list read or another command ending never ends a start that waits: only its own answer does.
    Failed: ($, { message }) => $.evolve({ busy: false, loading: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'health-panel')
      .attr('aria-busy', String(model.busy))
      .class(settingsPanel)
      .children(
        // Keep actions that cover the whole list together.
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
            Button(h, { props: { type: 'button', disabled: model.doctorState === 'running' }, onPress: HealthMessage.ClickedDoctor() })
              .attr('data-action', 'doctor')
              .attr('aria-busy', String(model.doctorState === 'running'))
              .class(classes(buttonClasses.secondarySm, styles.tap))
              .children(model.doctorState === 'running' ? 'Running doctor…' : 'Run doctor'),
            ...(model.entries.some(entry => entry.state !== 'recovered') ||
            model.doctor?.report.findings.some(finding => finding.status === 'warn' || finding.status === 'fail') ||
            model.threads.some(link => link.target === HealthTarget.all)
              ? threadAction(h, model, HealthTarget.all)
              : []),
          ),
        ),
        ...startAlert(h, model, HealthTarget.all),
        ...keptText(h, model, HealthTarget.all),
        // The doctor's section sits right under the toolbar, above the list: its report is what a person reads first.
        model.doctorState === 'running' || model.doctor !== null || model.doctorFailure !== null ? doctorSection(h, model) : [],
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
          : entryList(h, model),
      ),
})

/** Health on Effect UI: its Commands read, dismiss and copy through the page's connection and the clipboard. */
const Health = HealthNoDeps.pipe(Component.provide([LoadHealth.layer, Dismiss.layer, RunDoctor.layer, CopyHint.layer, StartThread.layer]))

export default { component: Health, events: IslandEvents } satisfies IslandModule
