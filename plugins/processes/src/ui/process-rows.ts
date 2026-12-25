import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Link } from '@notrecode/web-plugin/link'
import { linkNodes } from '@notrecode/web-plugin/link-nodes'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { LiveTrouble } from '@notrecode/web-plugin/live-trouble'
import { stackCard, stackIcons, stackReadable, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { staleLine } from '@notrecode/web-plugin/stale-line'
import { Clock, Effect, Record, Schema, Stream } from 'effect'
import { processesFollow, processesList, processesShutdown, processesStop } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { processChanges } from './process-changes.ts'

/**
 * DSH's process rows in the stack above the composer (owner round 6, r6-img4/5): one card per background process the
 * thread started that still runs. Folded, one line: the fold, its title, the command line (mono, cut to one line,
 * whole on hover), how long it has run, and Open in Processes. Unfolded, the last lines of its output, "Started by this
 * thread", Open in Processes and Stop. A slot item of `thread.composer.dock`, under the turn's Working row.
 *
 * Every value is an operation's answer: the rows are `processes.list` for the slot's thread, read when the row mounts,
 * whenever the installation's processes changed (`processes.watch`), and every 2 s only while a row runs on another
 * machine, whose supervisor tells nobody here that a process ended; an open row follows its output (`processes.follow`). Stop is `processes.stop`; a thread with nothing running draws
 * nothing.
 */

const Row = Schema.Struct({ name: Schema.String, command: Schema.String, startedAt: Schema.Number, elsewhere: Schema.Boolean })
type Row = typeof Row.Type

/** The output lines an open row keeps: DSH shows a few, the Processes panel has the whole log. */
const tailLines = 8

export const ProcessRowsMessage = UiSchema.TaggedEnum({
  Loaded: { rows: Schema.Array(Row), now: Schema.Number },
  Failed: { message: Schema.String },
  /** An older build's supervisor runs processes for this home: the read failed, and one press replaces it. */
  Outdated: { message: Schema.String },
  /** The rows' reads have failed for a while, or answer again. */
  TroubleChanged: { state: Schema.Literals(['none', 'waits', 'reads']) },
  AskedAgain: {},
  /** The line's Retry was passed on; the read that follows brings the rows. */
  Asked: {},
  PressedRestart: {},
  Refresh: {},
  /** Once a second while a row runs: the durations move. */
  Ticked: { now: Schema.Number },
  Toggled: { name: Schema.String },
  /** Output of an open row: its first answer replaces what the row had, every next one is appended. */
  Output: { name: Schema.String, text: Schema.String, replace: Schema.Boolean },
  PressedOpen: { name: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  PressedStop: { name: Schema.String },
  Stopped: { name: Schema.String },
})

const troubleOf = (threadId: string) => LiveTrouble.of(`processes ${threadId}`)

const troubles = Stream.unwrap(IslandParams.use(({ threadId = '' }) => Effect.map(troubleOf(threadId), trouble => trouble.state))).pipe(
  Stream.map(state => ProcessRowsMessage.TroubleChanged({ state })),
)

/** The line's Retry: the rows are read now, not after the pause. */
export class ReadRowsAgain extends Command.Service<ReadRowsAgain>()('process-rows/ReadAgain', { args: {}, success: ProcessRowsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const trouble = yield* troubleOf(params.threadId ?? '')

      return () => Effect.as(trouble.retry, ProcessRowsMessage.Asked())
    }),
  )
}

/**
 * The running processes of this slot item's thread (its `threadId` param), oldest first as DSH stacks them, read again
 * as processes change; `elsewhere` reads on a timer too, for a row on another machine.
 */
const rowsRead = (elsewhere: boolean) =>
  Stream.unwrap(
    IslandParams.use(({ threadId = '' }) =>
      Effect.map(troubleOf(threadId), trouble =>
        threadId === ''
          ? Stream.empty
          : LiveRead.follow({
              opensWithWord: true,
              changes: elsewhere ? Stream.merge(processChanges, Stream.tick('2 seconds')) : processChanges,
              read: Effect.gen(function* () {
                const client = yield* KernelClient
                const processes = yield* client.invoke(processesList, { thread: threadId })
                const rows = processes
                  .filter(process => process.status === 'running' && !process.terminal)
                  .map(process => ({ name: process.name, command: process.command, startedAt: process.startedAt, elsewhere: process.worker !== undefined }))
                  .toSorted((left, right) => left.startedAt - right.startedAt)

                return ProcessRowsMessage.Loaded({ rows, now: yield* Clock.currentTimeMillis })
              }).pipe(
                // Asking again never answers this one: a person's press does.
                Effect.catchIf(
                  error => error._tag === 'SupervisorUnavailable' && error.outdated !== undefined,
                  error => Effect.succeed(ProcessRowsMessage.Outdated({ message: `The thread's processes could not be read: ${describeError(error)}` })),
                ),
              ),
              trouble,
            }),
      ),
    ),
  )

/**
 * Restart supervisor: `processes.shutdown` on the older build's supervisor, which stops what it runs, then the list is
 * read again and that read starts a current supervisor. A person's press, never automatic: their processes end.
 */
export class RestartSupervisor extends Command.Service<RestartSupervisor>()('process-rows/RestartSupervisor', { args: {}, success: ProcessRowsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(processesShutdown, { confirm: true }).pipe(
          Effect.match({
            onSuccess: () => ProcessRowsMessage.Refresh(),
            onFailure: error => ProcessRowsMessage.Failed({ message: `The supervisor could not be restarted: ${describeError(error)}` }),
          }),
        )
    }),
  )
}

/** `processes.stop` on one row: its whole process group, its record and log kept. */
export class StopProcessRow extends Command.Service<StopProcessRow>()('process-rows/Stop', { args: { name: Schema.String }, success: ProcessRowsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(processesStop, { name }).pipe(
          Effect.match({
            onSuccess: () => ProcessRowsMessage.Stopped({ name }),
            onFailure: error => ProcessRowsMessage.Failed({ message: `${name} could not be stopped: ${describeError(error)}` }),
          }),
        )
    }),
  )
}

/** An open row's output: the last lines, then what the process writes next, until it stops. */
const followOutput = (name: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(processesFollow, { name, tail: tailLines })))).pipe(
    Stream.map(event => {
      if (event._tag === 'Snapshot') return ProcessRowsMessage.Output({ name, text: event.text, replace: true })
      if (event._tag === 'Append') return ProcessRowsMessage.Output({ name, text: event.text, replace: false })
      return ProcessRowsMessage.Refresh()
    }),
    Stream.catchCause(() => Stream.empty),
  )

const ticks = Stream.tick('1 second').pipe(Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, now => ProcessRowsMessage.Ticked({ now }))))

/** The last `tailLines` lines of what a row has, a partial last line included. */
const lastLines = (text: string) =>
  text
    .split('\n')
    .slice(-tailLines - 1)
    .join('\n')

const Model = Schema.Struct({
  rows: Schema.Array(Row),
  /** The page's last tick: each row's duration is measured from it, so the view reads no clock. */
  now: Schema.Number,
  /** The rows unfolded, by process name. */
  open: Schema.Array(Schema.String),
  output: Schema.Record(Schema.String, Schema.String),
  /** The rows whose Stop was pressed and has not answered. */
  stopping: Schema.Array(Schema.String),
  trouble: Schema.Literals(['none', 'waits', 'reads']),
  error: Schema.String,
  /** The error is an older build's supervisor, so the error offers Restart supervisor; `restarting` once it was pressed. */
  restart: Schema.Literals(['none', 'offered', 'restarting']),
  /** How often the person's own action (Stop, Restart supervisor) or an open row's end asked for a read at once. */
  asked: Schema.Int,
})
type Model = typeof Model.Type

const styles = {
  rows: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, '&[data-empty="true"]': { display: 'none' } }),
}

const Def = Html.component({ name: 'ProcessRows', model: Model, message: ProcessRowsMessage, events: IslandEvents })

const rowView = Def.fragment((h, model: Model, row: Row) => {
  const open = model.open.includes(row.name)
  const openIn = (part: string) =>
    Link.on(h.button.attr('type', 'button').class(stackRow.open).attr('data-process-row-action', part).attr('aria-label', `Open ${row.name} in Processes`), {
      as: 'button',
      activate: intent => ProcessRowsMessage.PressedOpen({ name: row.name, intent }),
    }).children(h.span.class(stackRow.openWords).children('Open in Processes'), h.span.class(stackIcons.external).attr('aria-hidden', 'true'))
  return h.div
    .key(row.name)
    .class(classes(stackCard, stackRow.card))
    .attr('data-process-row', row.name)
    .children(
      h.div
        .class(classes(stackRow.line, phoneTargets))
        .attr('data-row-fold', '')
        .children(
          h.button
            .attr('type', 'button')
            .class(stackRow.toggle)
            .attr('data-process-row-action', 'toggle')
            .attr('aria-expanded', open ? 'true' : 'false')
            .attr('aria-label', open ? `Fold ${row.name}` : `Show the output of ${row.name}`)
            .on('click', ProcessRowsMessage.Toggled({ name: row.name }))
            .children(h.span.class(stackIcons.chevron).attr('aria-hidden', 'true')),
          h.span.class(stackRow.word).attr('data-banner-title', '').children('Process'),
          h.span.class(classes(stackRow.detail, stackText)).attr('data-process-row-part', 'command').attrs(stackReadable(row.command)).children(row.command),
          h.span
            .class(stackRow.duration)
            .attr('data-process-row-part', 'duration')
            .children(TextKit.duration({ millis: model.now - row.startedAt })),
          openIn('open'),
        ),
      open &&
        h.div.class(classes(stackRow.body, phoneTargets)).children(
          h.pre
            .class(stackRow.tail)
            .attr('data-process-row-part', 'output')
            .children(...linkNodes(h, lastLines(model.output[row.name] ?? ''))),
          h.div.class(stackRow.foot).children(
            h.span.class(stackRow.footStart).children('Started by this thread'),
            Link.on(
              h.button
                .attr('type', 'button')
                .class(stackRow.action)
                .attr('data-process-row-action', 'open-foot')
                .attr('aria-label', `Open ${row.name} in Processes`),
              { as: 'button', activate: intent => ProcessRowsMessage.PressedOpen({ name: row.name, intent }) },
            ).children('Open in Processes'),
            h.button
              .attr('type', 'button')
              .class(stackRow.action)
              .attr('data-process-row-action', 'stop')
              .attr('aria-label', `Stop ${row.name}`)
              .disabled(model.stopping.includes(row.name))
              .on('click', ProcessRowsMessage.PressedStop({ name: row.name }))
              .children('Stop'),
          ),
        ),
    )
})

export const ProcessRowsNoDeps = Def.make({
  init: $ => $.set({ rows: [], now: 0, open: [], output: {}, stopping: [], trouble: 'none', error: '', restart: 'none', asked: 0 }),
  update: {
    Loaded: ($, { rows, now }) => {
      const names = new Set(rows.map(row => row.name))
      return $.evolve({
        rows,
        now: Math.max($.model.now, now),
        error: '',
        restart: 'none',
        // A process that stopped leaves the stack, and its fold and output with it.
        open: $.model.open.filter(name => names.has(name)),
        stopping: $.model.stopping.filter(name => names.has(name)),
        output: Record.filter($.model.output, (_, name) => names.has(name)),
      })
    },
    Failed: ($, { message }) => $.evolve({ error: message, stopping: [], restart: 'none' }),
    Outdated: ($, { message }) => $.evolve({ error: message, stopping: [], restart: $.model.restart === 'restarting' ? 'restarting' : 'offered' }),
    TroubleChanged: ($, { state }) => $.evolve({ trouble: state }),
    AskedAgain: $ => ($.model.trouble === 'waits' ? $.run(ReadRowsAgain.make()) : $),
    Asked: $ => $,
    PressedRestart: $ => ($.model.restart === 'offered' ? $.evolve({ restart: 'restarting' }).run(RestartSupervisor.make()) : $),
    Refresh: $ => $.evolve({ asked: $.model.asked + 1 }),
    Ticked: ($, { now }) => $.evolve({ now }),
    Toggled: ($, { name }) => $.evolve({ open: $.model.open.includes(name) ? $.model.open.filter(each => each !== name) : [...$.model.open, name] }),
    Output: ($, { name, text, replace }) =>
      $.model.open.includes(name) ? $.evolve({ output: { ...$.model.output, [name]: lastLines(replace ? text : `${$.model.output[name] ?? ''}${text}`) } }) : $,
    PressedOpen: ($, { name, intent }) =>
      $.emit(
        IslandEvents.OpenPanel(
          intent === 'newTab'
            ? { kind: 'processes', params: { process: name }, background: true }
            : intent === 'split'
              ? { kind: 'processes', params: { process: name }, beside: true }
              : { kind: 'processes', params: { process: name } },
        ),
      ),
    PressedStop: ($, { name }) =>
      $.model.stopping.includes(name) ? $ : $.evolve({ stopping: [...$.model.stopping, name], error: '' }).run(StopProcessRow.make({ name })),
    Stopped: $ => $.evolve({ asked: $.model.asked + 1 }),
  },
  subscriptions: ({ model }) => {
    const running = model.rows.length > 0
    return [
      Subscription.make('rows', [model.asked, model.rows.some(row => row.elsewhere)], ([, elsewhere]) => rowsRead(elsewhere)),
      Subscription.make('trouble', troubles),
      running ? Subscription.make('tick', ticks) : false,
      ...model.open.map(name => Subscription.make('output', name, followOutput)),
    ]
  },
  view: (h, model) =>
    h.div
      .attr('data-process-rows', String(model.rows.length))
      // Nothing running draws no box, so the stack keeps no gap for it.
      .attr('data-empty', model.rows.length === 0 && model.error === '' ? 'true' : 'false')
      .class(styles.rows)
      .children(
        ...model.rows.map(row => rowView(h, model, row)),
        // A thread with nothing running says nothing about rows it never had.
        model.rows.length > 0 && staleLine(h, { what: 'Processes', state: model.trouble, onRetry: ProcessRowsMessage.AskedAgain() }),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').attr('data-process-rows-error', '').children(model.error),
        model.restart !== 'none' &&
          h.div.class(phoneTargets).children(
            h.button
              .attr('type', 'button')
              .class(stackRow.action)
              .attr('data-process-rows-action', 'restart-supervisor')
              .disabled(model.restart === 'restarting')
              .on('click', ProcessRowsMessage.PressedRestart())
              .children(model.restart === 'restarting' ? 'Restarting supervisor…' : 'Restart supervisor'),
          ),
      ),
})

/** The rows on Effect UI: their reads take this instance's thread (`local`), never a sibling island's. */
export const ProcessRows = ProcessRowsNoDeps.pipe(Component.provide([StopProcessRow.layer, RestartSupervisor.layer, ReadRowsAgain.layer], { local: true }))

export default { component: ProcessRows, events: IslandEvents } satisfies IslandModule
