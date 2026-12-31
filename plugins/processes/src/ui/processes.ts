import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { linkNodes } from '@notrecode/web-plugin/link-nodes'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { readThreadTitles, ThreadTitle, titleOfThread } from '@notrecode/web-plugin/thread-titles'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Effect, Layer, Schema, Stream } from 'effect'
import { Process, processesList, processesLogs, processesRestart, processesStart, processesStop } from '../contracts.ts'
import { ProcessNames } from '../names.ts'
import { processChanges } from './process-changes.ts'

/**
 * The Processes panel (`plans/work/ui-parity.md` §4.3), rebuilt after VS Code's terminals and tasks (a terminal is named
 * Terminal, its owner beside it), Docker Desktop's containers (a state dot, the port as a link) and PM2 (the restart
 * count): running processes first, each named for a person and by the thread that started it, the finished ones folded
 * into one closed group whose rows say why they ended (plugins/processes/README.md). Every process
 * `processes.list` records, with Start
 * (`processes.start`), Stop (`processes.stop`) and Restart (`processes.restart`), and the output `processes.logs`
 * returns in a pane that refreshes while it is open. An Effect UI island (`effect-ui/island.ts`): it reads through the
 * page's connection and the shell gives it a palette row and a panel kind (`effect-ui/islands.ts`).
 *
 * Quiet until action is needed: the list is a skeleton until the first read answers, a row leads with its name and one
 * status mark, and the pid, command, directory, log path and restart policy sit behind one Details. Logs is the direct
 * recovery a failed process needs, and it only reads. Every action is a native `button` whose press is registered once,
 * so a row that is busy for a moment never loses the handler its next press needs.
 *
 * The pane polls a unary read instead of following: `processes.follow` is a subscription and the palette only carries
 * unary calls (`plans/work/ui-parity.md` §8.2). `processes.logs` takes a `tail`, not a `from` offset, so each poll replaces
 * the tail it shows rather than appending to a cursor.
 */

/** Lines one poll reads from the end: what a terminal shows of a long-running dev server. */
const logTail = 200

/** The states nothing runs in any more: they fold into the Finished group. */
const finishedStatuses: ReadonlyArray<ProcessRow['status']> = ['exited', 'failed', 'stopped', 'lost']

export const ProcessesMessage = UiSchema.TaggedEnum({
  /** `focus`: the process the panel was opened on (its `process` param, Open in Processes from a thread's stack). */
  Loaded: { rows: Schema.Array(Process), focus: Schema.optionalKey(Schema.String), titles: Schema.optionalKey(Schema.Array(ThreadTitle)) },
  LoadedLogs: { name: Schema.String, text: Schema.String, cursor: Schema.Int, truncated: Schema.Boolean },
  /** One log read that failed, named by its process: its own outcome, never the panel's `Failed`. */
  LogsRefused: { name: Schema.String, message: Schema.String },
  ClickedLogs: { name: Schema.String },
  ClosedLogs: {},
  TypedName: { value: Schema.String },
  TypedCommand: { value: Schema.String },
  ClickedStart: {},
  Started: { name: Schema.String },
  ClickedStop: { name: Schema.String },
  Stopped: { name: Schema.String },
  ClickedRestart: { name: Schema.String },
  Restarted: { name: Schema.String },
  /** `list`: the list could not be read, so the next list that is read takes the reason away. */
  Failed: { message: Schema.String, list: Schema.optionalKey(Schema.Boolean) },
})

/** The processes this installation records, running ones first, and the one the panel was opened on; read again as they change. */
const processesRead = () =>
  LiveRead.follow({
    opensWithWord: true,
    changes: processChanges,
    read: Effect.gen(function* () {
      const client = yield* KernelClient
      const focus = (yield* IslandParams).process ?? ''
      const rows = yield* client.invoke(processesList, {})
      // One `threads.get` per drawn thread, shared through the page's client with every panel that draws it; the threads
      // plugin stays an optional peer, so a title it cannot give leaves that row named by the thread the process belongs to.
      const titles = yield* readThreadTitles(client, rows.map(ProcessNames.threadOf))

      return ProcessesMessage.Loaded({ rows, focus, titles })
    }),
    failed: error => ProcessesMessage.Failed({ message: describeError(error), list: true }),
  })

/** `processes.logs`: the last `logTail` lines of one process and its status, also when it is stopped. */
export class LoadLogs extends Command.Service<LoadLogs>()('processes-island/LoadLogs', {
  args: { name: Schema.String },
  success: ProcessesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(processesLogs, { name, tail: logTail }).pipe(
          Effect.match({
            onSuccess: result => ProcessesMessage.LoadedLogs({ name, text: result.text, cursor: result.cursor, truncated: result.truncated }),
            onFailure: error => ProcessesMessage.LogsRefused({ name, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `processes.start`: idempotent by name, so a second click on a running name returns the running one. It belongs to the thread the page acts on, if any. */
export class Start extends Command.Service<Start>()('processes-island/Start', {
  args: { name: Schema.String, command: Schema.String },
  success: ProcessesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const focused = yield* FocusedThread

      return ({ name, command }: { readonly name: string; readonly command: string }) =>
        Effect.suspend(() => {
          const thread = focused.current()

          return client.invoke(processesStart, thread === '' ? { name, command } : { name, command, thread })
        }).pipe(
          Effect.match({
            onSuccess: started => ProcessesMessage.Started({ name: started.name }),
            onFailure: error => ProcessesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `processes.stop`: SIGTERM then SIGKILL on the whole group; the record and the log stay. */
export class Stop extends Command.Service<Stop>()('processes-island/Stop', {
  args: { name: Schema.String },
  success: ProcessesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(processesStop, { name }).pipe(
          Effect.match({
            onSuccess: stopped => ProcessesMessage.Stopped({ name: stopped.name }),
            onFailure: error => ProcessesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `processes.restart`: the same command, cwd, environment and ports, with the log appended. */
export class Restart extends Command.Service<Restart>()('processes-island/Restart', {
  args: { name: Schema.String },
  success: ProcessesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(processesRestart, { name }).pipe(
          Effect.match({
            onSuccess: restarted => ProcessesMessage.Restarted({ name: restarted.name }),
            onFailure: error => ProcessesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    paddingBlock: 1.5,
    paddingInline: 2,
    _hover: { backgroundColor: 'bg-hover' },
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, minWidth: 0, flexWrap: 'wrap' }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', minWidth: 0, overflowWrap: 'anywhere' }),
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 0' }),
  meta: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75, minWidth: 0, color: 'fg-muted', fontSize: 'sm' }),
  command: css.class({
    minWidth: 0,
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-subtle',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  port: css.class({ color: 'accent-ink', fontFamily: 'mono', fontSize: 'xs', textDecoration: 'none', _hover: { textDecoration: 'underline' } }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  groupSummary: css.class({
    cursor: 'pointer',
    fontSize: 'md',
    fontWeight: 'medium',
    color: 'fg',
    width: 'fit-content',
    minHeight: '28px',
    phone: { minHeight: 'tap' },
  }),
  status: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, color: 'fg-muted', fontSize: 'sm', whiteSpace: 'nowrap' }),
  mark: css.class({ width: '8px', height: '8px', borderRadius: 'full', flexShrink: 0 }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  details: css.class({ minWidth: 0, maxHeight: '240px', overflowY: 'auto', overflowX: 'hidden', fontSize: 'sm', color: 'fg-muted' }),
  summary: css.class({ cursor: 'pointer', color: 'fg-muted', fontSize: 'sm', width: 'fit-content' }),
  detailsList: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, marginTop: 1, minWidth: 0 }),
  detail: css.class({ display: 'flex', gap: 1, minWidth: 0, alignItems: 'baseline' }),
  detailLabel: css.class({ flexShrink: 0, width: '72px', color: 'fg-subtle', fontSize: 'xs' }),
  detailValue: css.class({ margin: 0, minWidth: 0, flex: '1 1 auto', fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  skeleton: css.class({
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
  skeletonRow: css.class({ height: '16px', borderRadius: 'sm', backgroundColor: 'bg-muted' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' }),
  // Stop and Restart travel together, a tighter gap apart; Logs stands on its own as the quiet read.
  control: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5, alignItems: 'center' }),
  fields: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1.5, minWidth: 0, '& > *': { flex: '1 1 200px' } }),
  logs: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  log: css.class({
    margin: 0,
    padding: 1.5,
    backgroundColor: 'bg-code',
    borderRadius: 'md',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    maxHeight: '320px',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
}

/** The status mark's tone: one dot per state, so a row says how it is before it says anything else. */
const marks = {
  running: css.class({ backgroundColor: 'success' }),
  failed: css.class({ backgroundColor: 'danger' }),
  orphaned: css.class({ backgroundColor: 'warning' }),
  exited: css.class({ backgroundColor: 'fg-subtle' }),
  stopped: css.class({ backgroundColor: 'fg-subtle' }),
  lost: css.class({ backgroundColor: 'warning' }),
  unknown: css.class({ backgroundColor: 'warning' }),
} as const

const ProcessesModel = Schema.Struct({
  rows: Schema.Array(Process),
  /** Whether `processes.list` has answered once: until it has, the list is a skeleton, never an empty claim. */
  loaded: Schema.Boolean,
  /** The process whose output the pane shows; `''` when the pane is closed. */
  logsOf: Schema.String,
  logs: Schema.String,
  logsTruncated: Schema.Boolean,
  /** Whether the open pane's log has answered once: only a successful read may claim the process wrote nothing. */
  logsRead: Schema.Boolean,
  /** Why the open pane's last read failed: the log's own refusal, beside the tail the pane already has. */
  logsError: Schema.String,
  /** The new process's name and command, as the Start form holds them until it is submitted. */
  name: Schema.String,
  command: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  /** The reason in `error` is the list's own, not a refused action's. */
  listFailed: Schema.Boolean,
  busy: Schema.Boolean,
  /** Whether the process the panel was opened on had its output opened: a later read never opens it again. */
  focused: Schema.Boolean,
  /** The titles of the threads that started the processes, by id. */
  titles: Schema.Array(ThreadTitle),
  /** How often the person's own action (Start, Stop, Restart) asked for a read at once. */
  asked: Schema.Int,
})

type ProcessesModel = typeof ProcessesModel.Type
type ProcessRow = typeof Process.Type

const ProcessesDef = Html.component({ name: 'Processes', model: ProcessesModel, message: ProcessesMessage, events: IslandEvents })

/** `2026-11-26 18:02` in UTC: when the last write touched the record, the same in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** The restart policy in the user's words: what happens when this process exits. */
const policy = (row: ProcessRow): string => (row.restart.policy === 'never' ? 'No restart' : `Restart ${row.restart.policy}, up to ${row.restart.maxRestarts}`)

/**
 * The output pane: the tail `processes.logs` returned, refreshed by the `logs` Subscription while it is open. A read
 * that failed keeps the tail it had and states its own reason above it, named by the process it belongs to: an empty
 * `pre` means only that no read has answered yet, never that the process wrote nothing.
 */
const logsView = ProcessesDef.fragment((h, model: ProcessesModel) =>
  h.div.class(styles.logs).children(
    model.logsError === ''
      ? []
      : h.p
          .attr('data-logs-error', model.logsOf)
          .attr('role', 'alert')
          .class(panelClasses.error)
          .children(`Could not read the output of ${model.logsOf}. ${model.logsError}`),
    h.pre
      .attr('data-logs', model.logsOf)
      .class(styles.log)
      .children(...linkNodes(h, model.logs !== '' ? model.logs : model.logsRead ? 'No output yet.' : '')),
    model.logsTruncated ? h.p.class(panelClasses.note).children('Only the end of the log is shown: older output is not in this window.') : [],
    h.div.class(styles.actions).children(
      Button(h, { props: { type: 'button' }, onPress: ProcessesMessage.ClosedLogs() })
        .attr('data-action', 'close-logs')
        .class(buttonClasses.secondarySm)
        .children('Close logs'),
    ),
  ),
)

/**
 * One process: its name and one status mark, the output it wrote (the recovery a failed process needs), Stop and
 * Restart as one control, and everything else — pid, command, directory, log path, policy — behind one Details.
 */
const rowView = ProcessesDef.fragment((h, model: ProcessesModel, row: ProcessRow) => {
  const detail = (label: string, value: string) =>
    h.div
      .attr('data-process-detail', label)
      .class(styles.detail)
      .children(h.dt.class(styles.detailLabel).children(label), h.dd.class(styles.detailValue).children(value))
  // Stop and Restart come and go with `busy`, so they are native buttons: a kit button that starts disabled would keep
  // the no-op press it was mounted with, and never take the press the next state needs.
  const action = (label: string, marker: string, tone: string, disabled: boolean, message: typeof ProcessesMessage.Type) =>
    h.button
      .attr('type', 'button')
      .attr('data-process-action', marker)
      .class(tone)
      .disabled(disabled)
      .on('click', () => message)
      .children(label)
  const owner = ProcessNames.threadOf(row)
  const ownerTitle = titleOfThread(model.titles, owner)
  const running = !finishedStatuses.includes(row.status)
  const ports = Object.entries(row.ports)
  return h.li
    .key(row.name)
    .class(styles.row)
    .attr('data-process', row.name)
    .children(
      h.div.class(styles.head).children(
        h.div.class(styles.main).children(
          h.span.attr('data-process-title', '').attr('data-tip', row.name).class(styles.title).children(ProcessNames.displayName(row.name)),
          h.span.class(styles.meta).children(
            h.span
              .attr('data-process-owner', '')
              .children(ownerTitle === '' ? (owner === null ? 'This installation' : `Thread ${owner.slice(0, 8)}`) : ownerTitle),
            ...ports.map(([label, port]) =>
              h.a
                .key(label)
                .attr('data-process-port', String(port))
                .attr('href', `http://localhost:${port}`)
                .attr('target', '_blank')
                .attr('rel', 'noreferrer')
                .attr('data-tip', label)
                .class(styles.port)
                .children(`:${port}`),
            ),
            row.restarts === 0
              ? []
              : h.span
                  .attr('data-process-restarts', '')
                  .class(panelClasses.chipWarning)
                  .children(TextKit.plural({ count: row.restarts, one: 'restart' })),
          ),
          h.span.class(styles.command).attr('data-tip', row.command).attr('data-tip-when', 'cut').children(row.command),
        ),
        h.span
          .attr('data-status', row.status)
          .class(styles.status)
          .children(h.span.attr('aria-hidden', 'true').class(styles.mark, marks[row.status]), row.status),
      ),
      row.note === null ? [] : h.p.attr('data-process-note', '').class(styles.note).children(row.note),
      h.div.class(styles.actions).children(
        h.div
          .attr('data-process-control', '')
          .class(styles.control)
          .children(
            // A finished process has nothing to stop: Restart is its one control.
            running ? action('Stop', 'stop', buttonClasses.danger, model.busy, ProcessesMessage.ClickedStop({ name: row.name })) : [],
            action('Restart', 'restart', buttonClasses.secondarySm, model.busy || row.command === '', ProcessesMessage.ClickedRestart({ name: row.name })),
          ),
        // The recovery a failed process needs, and it only reads: never disabled, so its press always reaches the island.
        Button(h, { props: { type: 'button' }, onPress: ProcessesMessage.ClickedLogs({ name: row.name }) })
          .attr('data-process-action', 'logs')
          .class(buttonClasses.secondarySm)
          .children('Logs'),
      ),
      h.details
        .attr('data-process-details', 'true')
        .class(styles.details)
        .children(
          h.summary.class(styles.summary).children('Details'),
          h.dl
            .class(styles.detailsList)
            .children(
              detail('Command', row.command),
              row.cwd === '' ? [] : detail('Folder', row.cwd),
              detail('PID', row.pid === null ? '—' : String(row.pid)),
              row.log === '' ? [] : detail('Log', row.log),
              detail('Restart', policy(row)),
              detail('Since', moment(row.startedAt)),
            ),
        ),
      model.logsOf === row.name ? logsView(h, model) : [],
    )
})

/** The Start form: both fields are needed, and the Start action sits below the one line that says what it does. */
const startForm = ProcessesDef.fragment((h, model: ProcessesModel) =>
  h.div
    .attr('data-start-form', '')
    .class(panelClasses.card)
    .children(
      h.h2.class(panelClasses.sectionTitle).children('Start a process'),
      h.div.class(styles.fields).children(
        h.label.class(panelClasses.field).children(
          'Name',
          h.input
            .class(panelClasses.input)
            .attr('id', 'process-name')
            .attr('type', 'text')
            .attr('aria-label', 'Name')
            .attr('placeholder', 'dev')
            .value(model.name)
            .on('input', ({ value }) => ProcessesMessage.TypedName({ value })),
        ),
        h.label.class(panelClasses.field).children(
          'Command',
          h.input
            .class(panelClasses.input)
            .attr('id', 'process-command')
            .attr('type', 'text')
            .attr('aria-label', 'Command')
            .attr('placeholder', 'pnpm run dev')
            .value(model.command)
            .on('input', ({ value }) => ProcessesMessage.TypedCommand({ value })),
        ),
      ),
      h.p.class(panelClasses.note).children('Runs under this installation’s supervisor, so it outlives a page reload and a harness restart.'),
      h.div.class(styles.actions).children(
        h.button
          .attr('type', 'button')
          .attr('data-action', 'start')
          .class(buttonClasses.primarySm)
          .disabled(model.busy || model.name.trim() === '' || model.command.trim() === '')
          .on('click', () => ProcessesMessage.ClickedStart())
          .children('Start'),
      ),
    ),
)

/** What the panel says while the first read is in flight: three quiet rows, and no claim about what it has not read. */
const skeleton = ProcessesDef.fragment((h, _model: ProcessesModel) =>
  h.div
    .attr('data-processes-loading', 'true')
    .attr('aria-hidden', 'true')
    .class(styles.skeleton)
    .children(h.div.class(styles.skeletonRow), h.div.class(styles.skeletonRow), h.div.class(styles.skeletonRow)),
)

/** Running first, newest first; a finished process's record waits in the closed group, the last to end on top. */
const running = (model: ProcessesModel) => model.rows.filter(row => !finishedStatuses.includes(row.status)).toSorted((a, b) => b.startedAt - a.startedAt)
const finished = (model: ProcessesModel) => model.rows.filter(row => finishedStatuses.includes(row.status)).toSorted((a, b) => b.updatedAt - a.updatedAt)

export const ProcessesNoDeps = ProcessesDef.make({
  init: $ =>
    $.set({
      rows: [],
      loaded: false,
      logsOf: '',
      logs: '',
      logsTruncated: false,
      logsRead: false,
      logsError: '',
      name: '',
      command: '',
      notice: '',
      error: '',
      listFailed: false,
      busy: false,
      focused: false,
      titles: [],
      asked: 0,
    }),
  update: {
    // The list is also read when a process changed by itself: a running action stays busy and a refused one keeps its reason.
    Loaded: ($, { rows, focus, titles = $.model.titles }) => {
      const read = { rows, titles, loaded: true, listFailed: false, error: $.model.listFailed ? '' : $.model.error }
      // Opened on one process: its output opens once, as its Logs button would.
      return $.model.focused || focus === undefined || !rows.some(row => row.name === focus)
        ? $.evolve(read)
        : $.evolve({ ...read, focused: true, logsOf: focus, logs: '', logsTruncated: false, logsRead: false, logsError: '' }).run(
            LoadLogs.make({ name: focus }),
          )
    },
    // A poll answers for the process whose pane is open: a tail that arrives after the pane moved is not this pane's.
    // A read that answered clears only this pane's own refusal, and leaves an unrelated mutation's refusal alone.
    LoadedLogs: ($, { name, text, truncated }) =>
      $.model.logsOf === name ? $.evolve({ logs: text, logsTruncated: truncated, logsRead: true, logsError: '' }) : $,
    // A failed read keeps the tail it had and the work a mutation is doing: only its own pane hears it.
    LogsRefused: ($, { name, message }) => ($.model.logsOf === name ? $.evolve({ logsError: message }) : $),
    // Opening another process starts empty; refreshing the one already open keeps its tail until the read answers.
    ClickedLogs: ($, { name }) =>
      ($.model.logsOf === name
        ? $.evolve({ logsError: '' })
        : $.evolve({ logsOf: name, logs: '', logsTruncated: false, logsRead: false, logsError: '', error: '' })
      ).run(LoadLogs.make({ name })),
    ClosedLogs: $ => $.evolve({ logsOf: '', logs: '', logsTruncated: false, logsRead: false, logsError: '' }),
    TypedName: ($, { value }) => $.evolve({ name: value }),
    TypedCommand: ($, { value }) => $.evolve({ command: value }),
    ClickedStart: $ =>
      $.model.busy || $.model.name.trim() === '' || $.model.command.trim() === ''
        ? $
        : $.evolve({ busy: true, notice: '', error: '' }).run(Start.make({ name: $.model.name.trim(), command: $.model.command.trim() })),
    Started: ($, { name }) => $.evolve({ busy: false, name: '', command: '', notice: `Started ${name}.`, asked: $.model.asked + 1 }),
    ClickedStop: ($, { name }) => ($.model.busy ? $ : $.evolve({ busy: true, notice: '', error: '' }).run(Stop.make({ name }))),
    Stopped: ($, { name }) => $.evolve({ busy: false, notice: `Stopped ${name}.`, asked: $.model.asked + 1 }),
    ClickedRestart: ($, { name }) => ($.model.busy ? $ : $.evolve({ busy: true, notice: '', error: '' }).run(Restart.make({ name }))),
    Restarted: ($, { name }) => $.evolve({ busy: false, notice: `Restarted ${name}.`, asked: $.model.asked + 1 }),
    // A list that failed on its own says so without ending the action that runs.
    Failed: ($, { message, list = false }) => $.evolve({ busy: list && $.model.busy, error: message, listFailed: list }),
  },
  subscriptions: ({ model }) => [
    Subscription.make('processes', model.asked, processesRead),
    // While a log pane is open: one unary read per tick, keyed on the process so changing it restarts the poll cleanly.
    model.logsOf === ''
      ? false
      : Subscription.make('logs', model.logsOf, name =>
          PageVisibility.poll('2 seconds').pipe(
            Stream.mapEffect(() =>
              KernelClient.use(client =>
                client.invoke(processesLogs, { name, tail: logTail }).pipe(
                  Effect.match({
                    onSuccess: result => ProcessesMessage.LoadedLogs({ name, text: result.text, cursor: result.cursor, truncated: result.truncated }),
                    onFailure: error => ProcessesMessage.LogsRefused({ name, message: describeError(error) }),
                  }),
                ),
              ),
            ),
          ),
        ),
  ],
  view: (h, model) =>
    h.section
      .attr('id', 'processes-panel')
      .attr('aria-busy', String(model.busy || !model.loaded))
      // The Start form's two fields are bare `<input>`s a browser draws 32 px tall: the phone rule lifts them to 44.
      .attr('data-panel-page', '')
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, {
          title: 'Processes',
          count: model.loaded && model.error === '' ? running(model).length : undefined,
        }),
        model.error === '' ? h.p.attr('id', 'processes-error') : PanelParts.error(h, { message: model.error, id: 'processes-error' }),
        model.notice === '' ? [] : h.p.attr('id', 'processes-notice').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
        !model.loaded && model.error === ''
          ? skeleton(h, model)
          : model.rows.length === 0
            ? model.error === ''
              ? h.div
                  .attr('id', 'processes-empty')
                  .children(PanelParts.empty(h, { icon: panelIcons.bolt, title: 'No process started from here yet', text: 'Start one below.' }))
              : []
            : [
                running(model).length === 0
                  ? null
                  : h.ul
                      .attr('id', 'processes-list')
                      .class(panelClasses.list)
                      .children(...running(model).map(row => rowView(h, model, row))),
                finished(model).length === 0
                  ? null
                  : // Open when nothing runs, or when a finished row's output is open: a closed group would hide what a person reads.
                    (running(model).length === 0 || finished(model).some(row => row.name === model.logsOf) ? h.details.attr('open', '') : h.details)
                      .attr('data-processes-finished', '')
                      .class(styles.group)
                      .children(
                        h.summary.class(styles.groupSummary).children(`${finished(model).length} finished`),
                        h.ul
                          .attr('id', 'processes-finished')
                          .class(panelClasses.list)
                          .children(...finished(model).map(row => rowView(h, model, row))),
                      ),
              ],
        startForm(h, model),
      ),
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const ProcessesEvents = IslandEvents

/** Processes on Effect UI: its Commands and the log poll read and write through the page's connection. */
export const Processes = ProcessesNoDeps.pipe(
  Component.provide([LoadLogs.layer, Start.layer.pipe(Layer.provide(FocusedThread.layer)), Stop.layer, Restart.layer], { local: true }),
)

export default { component: Processes, events: ProcessesEvents } satisfies IslandModule
