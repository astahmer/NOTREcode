import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { Effect, Layer, Schema, Stream } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { checksGet } from '@notrecode/project-checks/contracts'
import { IntegrationEntry, integrationsCancel, integrationsList, integrationsMove, integrationsRetry, integrationsWatch, isCancellable } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { threadsGet } from '@notrecode/threads/contracts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The Landing queue panel (work order NN1): until now the integration queue was a set of generated commands with no
 * surface, so a person could not see what is queued, what batch is being tested, which entry a bisection blamed, or
 * cancel one. The panel lists `integrations.list`, follows `integrations.watch` while it is drawn, groups the entries by
 * their target (`project#base`, the base one landing at a time is serialized on) and says where each one stands.
 *
 * Owner round 29 (r29-img7) rebuilt it after GitHub's merge queue, Mergify's queue dashboard and Graphite: sections a
 * person reads top down (Landing now with its rebase → checks → land steps and their times, Waiting with a position and
 * what each entry waits on, Needs attention with why, Done folded behind its count), each entry named by its thread's
 * title and its target as a short `project › branch` chip.
 *
 * Enqueue stays the agent and CLI path. A person cancels an entry (asked first), retries a parked or cancelled one
 * (`integrations.retry`, a new entry at the back of its line), and reorders the waiting line by dragging a row or with
 * Alt+↑/↓ on a focused one (`integrations.move`), the way GitHub's merge queue lets a maintainer jump an entry and
 * Linear moves a focused issue with Alt+arrows. A parked entry opens the gate's kept log (its `checks.run` receipt)
 * under its row.
 *
 * An Effect UI island (`effect-ui/island.ts`): it reads through the page's own connection, and the shell gives it a
 * palette row and a panel kind from `ui-metadata.ts`, loaded only when the panel first draws.
 */

/** How many entries one read asks for: `integrations.list`'s own window, without a pager nobody asked for. */
const listLimit = 200

/** Thread id → title, for the threads the caller may read; a thread missing here keeps its short id. */
const Titles = Schema.Record(Schema.String, Schema.String)

export const QueueMessage = UiSchema.TaggedEnum({
  Loaded: { entries: Schema.Array(IntegrationEntry), titles: Titles },
  TitlesSeen: { titles: Titles },
  ToggledDone: {},
  /** One change from `integrations.watch`: a new entry, or a status move of one already listed. */
  Watched: { entry: IntegrationEntry },
  Failed: { message: Schema.String },
  ClickedCancel: { id: Schema.String },
  ClickedKeep: {},
  ConfirmedCancel: { id: Schema.String },
  Cancelled: { entry: IntegrationEntry },
  Refreshed: {},
  ClickedRetry: { id: Schema.String },
  Retried: { entry: IntegrationEntry },
  /** Put `id` in front of `before` in its line, or at the back when `before` is `''`: a drop or Alt+↑/↓. */
  Moved: { id: Schema.String, before: Schema.String },
  /** The line a move answered, in its new order. */
  LineMoved: { entries: Schema.Array(IntegrationEntry) },
  ToggledLog: { id: Schema.String },
  LogSeen: { id: Schema.String, text: Schema.String },
  /** A plugin's entry on the entry's thread (`MenuItem` on `thread.row`, "Open changes in viewer"): the page runs its command. */
  PickedEntry: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
})

/** One `threads.get` per thread, four at a time: a thread the caller may not read, or no threads plugin, keeps its id. */
const titlesOf = (client: typeof KernelClient.Service, threads: ReadonlyArray<string>) =>
  Effect.forEach(
    [...new Set(threads)],
    thread =>
      client.invoke(threadsGet, { thread }).pipe(
        Effect.map(found => (found.title === '' ? [] : [[thread, found.title] as const])),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: 4 },
  ).pipe(Effect.map(pairs => Object.fromEntries(pairs.flat())))

/** `integrations.list`: every entry in queue order (enqueued first), queued and settled alike, with its thread's title. */
export class LoadQueue extends Command.Service<LoadQueue>()('queue-island/LoadQueue', {
  args: {},
  success: QueueMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(integrationsList, { limit: listLimit }).pipe(
          Effect.flatMap(entries =>
            Effect.map(
              titlesOf(
                client,
                entries.map(entry => entry.thread),
              ),
              titles => QueueMessage.Loaded({ entries, titles }),
            ),
          ),
          Effect.catch(error => Effect.succeed(QueueMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** The title of a thread an entry the watch sent names, when the panel did not know it yet. */
export class LoadTitle extends Command.Service<LoadTitle>()('queue-island/LoadTitle', {
  args: { thread: Schema.String },
  success: QueueMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }: { readonly thread: string }) => Effect.map(titlesOf(client, [thread]), titles => QueueMessage.TitlesSeen({ titles }))
    }),
  )
}

/** `integrations.cancel`: the person confirmed, so this is the one call the panel makes. */
/** Cancel is a person's decision, asked in the page dialog: a yes is `ConfirmedCancel`, a no keeps the entry. */
export class AskCancel extends Command.Service<AskCancel>()('queue-island/AskCancel', {
  args: { id: Schema.String },
  success: QueueMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id }: { readonly id: string }) =>
        askPerson<typeof QueueMessage.Type>(dialogs, {
          plugin: 'integration-queue',
          title: 'Remove this entry?',
          body: 'Nothing it holds is landed, and the thread stays as it is; queue it again to land it later.',
          confirmLabel: 'Remove the entry',
          tone: 'danger',
          yes: QueueMessage.ConfirmedCancel({ id }),
          no: QueueMessage.ClickedKeep(),
          busy: message => QueueMessage.Failed({ message }),
        })
    }),
  )
}

export class CancelIntegration extends Command.Service<CancelIntegration>()('queue-island/CancelIntegration', {
  args: { id: Schema.String },
  success: QueueMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(integrationsCancel, { id }).pipe(
          Effect.match({
            onSuccess: entry => QueueMessage.Cancelled({ entry }),
            onFailure: error => QueueMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class RetryIntegration extends Command.Service<RetryIntegration>()('queue-island/RetryIntegration', {
  args: { id: Schema.String },
  success: QueueMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(integrationsRetry, { id }).pipe(
          Effect.match({
            onSuccess: entry => QueueMessage.Retried({ entry }),
            onFailure: error => QueueMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class MoveIntegration extends Command.Service<MoveIntegration>()('queue-island/MoveIntegration', {
  args: { id: Schema.String, before: Schema.String },
  success: QueueMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, before }: { readonly id: string; readonly before: string }) =>
        client.invoke(integrationsMove, before === '' ? { id } : { id, before }).pipe(
          Effect.match({
            onSuccess: entries => QueueMessage.LineMoved({ entries }),
            onFailure: error => QueueMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The gate's kept log: the failed checks of the receipt the landing was decided on, each with its output tail. */
export class LoadGateLog extends Command.Service<LoadGateLog>()('queue-island/LoadGateLog', {
  args: { id: Schema.String, runId: Schema.String, thread: Schema.String },
  success: QueueMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, runId, thread }: { readonly id: string; readonly runId: string; readonly thread: string }) =>
        client.invoke(checksGet, { runId, threadId: thread }).pipe(
          Effect.map(receipt => {
            const shown = receipt.results.filter(result => result.status !== 'passed')
            const text = (shown.length === 0 ? receipt.results : shown)
              .map(result => `── ${result.checkId} · ${result.status}\n${result.output.trimEnd()}`)
              .join('\n\n')
            return QueueMessage.LogSeen({ id, text: text === '' ? 'The receipt holds no output.' : text })
          }),
          Effect.catch(error => Effect.succeed(QueueMessage.LogSeen({ id, text: `${describeError(error)} — read it with notre checks get ${runId}` }))),
        )
    }),
  )
}

const styles = {
  sections: css.class({ display: 'flex', flexDirection: 'column', gap: 3 }),
  sectionTitle: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg-muted' }),
  head: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0, flexWrap: 'wrap' }),
  position: css.class({ flex: 'none', fontFamily: 'mono', fontSize: 'xs', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums', minWidth: '20px' }),
  title: css.class({ flex: '1 1 auto', minWidth: 0, fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  state: css.class({ flex: 'none', fontSize: 'sm', color: 'fg-muted' }),
  stateDanger: css.class({ flex: 'none', fontSize: 'sm', color: 'danger-ink' }),
  facts: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  // The status phrase carries the red; the note under it is the recovery a person reads, so it stays quiet.
  reason: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  // Graphite's step strip: one line, done steps with their time, the current one marked, the rest quiet.
  steps: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, margin: 0, padding: 0, listStyle: 'none', fontSize: 'sm' }),
  step: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    color: 'fg-subtle',
    fontVariantNumeric: 'tabular-nums',
    '&[data-step-state="done"]': { color: 'fg-muted' },
    '&[data-step-state="current"]': { color: 'accent-ink', fontWeight: 'medium' },
  }),
  stepDot: css.class({
    width: '6px',
    height: '6px',
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'currentColor',
    '[data-step-state="done"] > &, [data-step-state="current"] > &': { backgroundColor: 'currentColor' },
  }),
  stepArrow: css.class({ color: 'fg-subtle' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  // A waiting row is the drag source and the drop target; the focus ring is where Alt+↑/↓ acts.
  movable: css.class({ cursor: 'grab', _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' } }),
  log: css.class({
    margin: 0,
    maxHeight: '320px',
    overflow: 'auto',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-code',
    fontFamily: 'mono',
    fontSize: 'xs',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  doneToggle: css.class({
    alignSelf: 'flex-start',
    minHeight: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minHeight: 'tap' },
    '&::before': { content: '"▸ "' },
    '&[aria-expanded="true"]::before': { content: '"▾ "' },
  }),
}

const QueueModel = Schema.Struct({
  entries: Schema.Array(IntegrationEntry),
  titles: Titles,
  /** Whether this instance unfolded its Done section. */
  showDone: Schema.Boolean,
  /** The entry whose Cancel was clicked and is waiting on its second press; `''` when none is armed. */
  confirming: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  /** Whether `integrations.list` has answered at least once: until it does, the panel knows nothing about the queue. */
  loaded: Schema.Boolean,
  /** Entries whose gate log this instance unfolded. */
  openLogs: Schema.Array(Schema.String),
  /** Each read gate log, by entry. */
  logs: Schema.Record(Schema.String, Schema.String),
})

type QueueModel = typeof QueueModel.Type
type QueueEntry = typeof IntegrationEntry.Type

/** Whether the entry parked instead of landing: its note is then a failure, drawn as one. */
const parked = (entry: QueueEntry): boolean => entry.status === 'conflicted' || entry.status === 'refused' || entry.status === 'failed'

/**
 * One entry's state, in the words a person reads. The status is the contract's (`queued`, `running`, `landed` …), and
 * the two derived phrases come from the entry itself: a running entry says how big the batch it is gated with, and a
 * parked one names the gate that failed, or says the bisection blamed it.
 */
const stateOf = (entry: QueueEntry, batch: number): string => {
  if (entry.status === 'running') return batch > 1 ? `testing in batch of ${batch}` : 'landing'
  if (entry.status === 'queued') return 'queued'
  if (entry.status === 'landed') return 'landed'
  if (entry.status === 'skipped') return 'skipped'
  if (entry.status === 'cancelled') return 'cancelled'
  if (entry.status === 'conflicted') return 'not landed: the rebase conflicted'
  const gate =
    entry.failedChecks.length > 0 ? `${entry.failedChecks.join(', ')} failed` : entry.status === 'refused' ? 'the gate refused' : 'the landing failed'
  return `not landed: ${gate}${bisected(entry) ? ' · blamed by bisection' : ''}`
}

/** A batch of one is `alone`, so the phrase only appears when a bisection really named this entry out of a stack. */
const bisected = (entry: QueueEntry): boolean => {
  const blamed = /failed in a batch of (\d+)/u.exec(entry.note ?? '')
  return blamed !== null && Number(blamed[1]) > 1
}

/** The entries of one target being gated together: the batch a running one is tested with. */
const batchOf = (entries: ReadonlyArray<QueueEntry>, target: string): number =>
  entries.filter(entry => entry.target === target && entry.status === 'running').length

/** `6d23cd3a-…` → `thread 6d23cd3a` when the panel knows no title: the short id the CLI prints. */
const titleOf = (titles: Readonly<Record<string, string>>, entry: QueueEntry): string =>
  titles[entry.thread] ?? entry.description ?? `thread ${entry.thread.slice(0, 8)}`

/** `<home>/fleet/notre-live-proj` + `main` → `notre-live-proj › main`: the full target stays in the chip's tip. */
const targetLabel = (entry: QueueEntry): string => `${entry.project.split('/').findLast(part => part !== '') ?? entry.project} › ${entry.base}`

/** `12s`, `4m 05s`, `1h 02m`: how long a step took. */
const duration = (millis: number): string => {
  const seconds = Math.round(millis / 1000)
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(seconds / 3_600)}h ${String(Math.floor((seconds % 3_600) / 60)).padStart(2, '0')}m`
}

/** The three steps of one landing (Graphite's strip), each done with its time, current, or still ahead. */
const stepsOf = (entry: QueueEntry) => {
  const phases = entry.phases ?? {}
  const gateTimes = Object.values(phases.gates ?? {})
  const measured = [
    { id: 'rebase', label: 'Rebase', time: phases.rebase },
    { id: 'gates', label: 'Checks', time: gateTimes.length === 0 || phases.push === undefined ? undefined : gateTimes.reduce((sum, time) => sum + time, 0) },
    { id: 'push', label: 'Land', time: phases.push },
  ]
  const current = measured.findIndex(step => step.time === undefined)
  return measured.map((step, index) => ({
    ...step,
    state: step.time !== undefined ? 'done' : index === current ? 'current' : 'pending',
  }))
}

/** Where an entry stands in its line: the key a move gave it, else its enqueue time. */
const orderOf = (entry: QueueEntry): number => entry.order ?? entry.enqueuedAt

/** A target's waiting line, first to land first. */
const lineOf = (model: QueueModel, target: string): ReadonlyArray<QueueEntry> =>
  model.entries.filter(other => other.target === target && other.status === 'queued').toSorted((left, right) => orderOf(left) - orderOf(right))

/** Mergify's "waits on": the entry ahead of this one in its target's line, or the landing it waits behind. */
const waitsOn = (model: QueueModel, entry: QueueEntry): string => {
  const line = [...model.entries.filter(other => other.target === entry.target && other.status === 'running'), ...lineOf(model, entry.target)]
  const ahead = line[line.findIndex(other => other.id === entry.id) - 1]
  return ahead === undefined ? 'next' : `behind ${titleOf(model.titles, ahead)}`
}

const positionOf = (model: QueueModel, entry: QueueEntry): number => lineOf(model, entry.target).findIndex(other => other.id === entry.id) + 1

/** Alt+↑ puts the entry in front of the one ahead; Alt+↓ in front of the one two behind (or at the back). */
const keyMove = (model: QueueModel, entry: QueueEntry, key: string): typeof QueueMessage.Type | undefined => {
  const line = lineOf(model, entry.target)
  const at = line.findIndex(other => other.id === entry.id)
  if (key === 'ArrowUp') return at <= 0 ? undefined : QueueMessage.Moved({ id: entry.id, before: line[at - 1]?.id ?? '' })
  if (key === 'ArrowDown') return at === line.length - 1 ? undefined : QueueMessage.Moved({ id: entry.id, before: line[at + 2]?.id ?? '' })
  return undefined
}

/** What a dragged waiting row carries: its entry id. */
const dragType = 'application/x-notrecode-integration'

/** An entry a person may queue again: parked, or ended without landing. */
const retryable = (entry: QueueEntry): boolean => parked(entry) || entry.status === 'cancelled' || entry.status === 'skipped'

/** What a settled row says: when it settled, how long the whole landing took, and the attempts it used. */
const settledFacts = (entry: QueueEntry, now: number): string =>
  [
    entry.settledAt === null
      ? `queued ${TextKit.age({ now, at: entry.enqueuedAt, style: 'detail' })}`
      : `${entry.status} ${TextKit.age({ now, at: entry.settledAt, style: 'detail' })}`,
    entry.settledAt === null ? '' : `took ${duration(entry.settledAt - entry.enqueuedAt)}`,
    entry.attempts > 1 ? `attempt ${entry.attempts}` : '',
  ]
    .filter(Boolean)
    .join(' · ')

const sectionOf = (entry: QueueEntry): 'running' | 'waiting' | 'attention' | 'done' => {
  if (entry.status === 'running') return 'running'
  if (entry.status === 'queued') return 'waiting'
  return parked(entry) ? 'attention' : 'done'
}

const QueueDef = Html.component({ name: 'Queue', model: QueueModel, message: QueueMessage, events: IslandEvents })

/** One entry: its title and target, where it stands for its section, why it parked, and the one write it allows. */
const rowView = QueueDef.fragment((h, model: QueueModel, entry: QueueEntry, now: number) => {
  const section = sectionOf(entry)
  const danger = section === 'attention'
  const row = h.li.attr('data-queue-entry', entry.id).attr('data-queue-state', entry.status).class(panelClasses.row, panelClasses.rowStack)
  const logOpen = model.openLogs.includes(entry.id)
  // The entry's thread's entries other plugins add to a thread row (the code viewer's "Open changes in viewer"), as
  // buttons beside Cancel and Retry: a phone has no right click.
  const entries = pageMenuItems.entries({ menu: 'thread.row', facts: { threadId: entry.thread } })
  const placed =
    section !== 'waiting'
      ? row
      : row
          .attr('tabindex', '0')
          .attr('aria-label', `${titleOf(model.titles, entry)}, #${positionOf(model, entry)} in line. Alt+Up or Alt+Down moves it.`)
          .attr('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown')
          .class(styles.movable)
          .draggable({ [dragType]: entry.id }, { effectAllowed: 'move' })
          .dropTarget({ accepts: [dragType], dropEffect: 'move' })
          .on('drop', ({ data, y, height }) => {
            // The backlog board's halves: the upper half drops in front of this row, the lower half behind it.
            const dragged = data[dragType] ?? ''
            if (dragged === '' || dragged === entry.id) return undefined
            const rest = lineOf(model, entry.target).filter(other => other.id !== dragged)
            const behind = rest[rest.findIndex(other => other.id === entry.id) + 1]?.id ?? ''
            return QueueMessage.Moved({ id: dragged, before: y < height / 2 ? entry.id : behind })
          })
          .on('keydown', ({ key, alt, editable }) => (alt && !editable && !model.busy ? keyMove(model, entry, key) : undefined), { preventDefault: true })
  return placed.children(
    h.div.class(styles.head).children(
      section === 'waiting'
        ? h.span
            .attr('data-queue-position', '')
            .class(styles.position)
            .children(`#${positionOf(model, entry)}`)
        : [],
      h.span.attr('data-queue-title', '').attr('data-queue-thread', entry.thread).class(styles.title).children(titleOf(model.titles, entry)),
      h.span.attr('data-queue-target-chip', '').attr('data-tip', entry.target).class(panelClasses.chip).children(targetLabel(entry)),
      h.span
        .attr('data-queue-status', entry.status)
        .class(danger ? styles.stateDanger : styles.state)
        .children(stateOf(entry, batchOf(model.entries, entry.target))),
    ),
    section === 'running'
      ? h.ol
          .attr('aria-label', 'Steps')
          .class(styles.steps)
          .children(
            ...stepsOf(entry).flatMap((step, index) => [
              index === 0 ? [] : h.li.attr('aria-hidden', 'true').class(styles.stepArrow).children('→'),
              h.li
                .attr('data-queue-step', step.id)
                .attr('data-step-state', step.state)
                .class(styles.step)
                .children(
                  h.span.attr('aria-hidden', 'true').class(styles.stepDot),
                  step.time === undefined ? step.label : `${step.label} ${duration(step.time)}`,
                ),
            ]),
          )
      : [],
    section === 'waiting'
      ? h.p
          .class(styles.facts)
          .children(
            h.span.attr('data-queue-waits', '').children(waitsOn(model, entry)),
            ` · queued ${TextKit.age({ now, at: entry.enqueuedAt, style: 'detail' })}`,
          )
      : h.p
          .class(styles.facts)
          .children(
            section === 'running'
              ? `started ${TextKit.age({ now, at: entry.startedAt ?? entry.enqueuedAt, style: 'detail' })}${entry.attempts > 1 ? ` · attempt ${entry.attempts}` : ''}`
              : settledFacts(entry, now),
          ),
    // A parked entry's note is the failure a person acts on; a landed one's is a flake or a skip, read as a note.
    entry.note === null
      ? []
      : h.p
          .attr('data-queue-reason', String(parked(entry)))
          .class(parked(entry) ? styles.reason : panelClasses.note)
          .children(entry.note),
    isCancellable(entry.status) || retryable(entry) || entry.checkRunId !== null || entries.length > 0
      ? h.div.class(styles.actions).children(
          isCancellable(entry.status)
            ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: QueueMessage.ClickedCancel({ id: entry.id }) })
                .attr('data-queue-action', 'cancel')
                .class(buttonClasses.secondarySm)
                .children('Cancel')
            : [],
          retryable(entry)
            ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: QueueMessage.ClickedRetry({ id: entry.id }) })
                .attr('data-queue-action', 'retry')
                .class(buttonClasses.secondarySm)
                .children('Retry')
            : [],
          entry.checkRunId === null || section === 'waiting' || section === 'running'
            ? []
            : Button(h, { props: { type: 'button' }, onPress: QueueMessage.ToggledLog({ id: entry.id }) })
                .attr('data-queue-action', 'gate-log')
                .attr('aria-expanded', String(logOpen))
                .attr('aria-controls', `queue-log-${entry.id}`)
                .class(buttonClasses.secondarySm)
                .children(logOpen ? 'Hide gate log' : 'Gate log'),
          ...entries.map(item =>
            Button(h, { props: { type: 'button' }, onPress: QueueMessage.PickedEntry(pageMenuItems.runArgs(item)) })
              .key(item.value)
              .attr('data-queue-entry-action', item.value)
              .class(buttonClasses.secondarySm)
              .children(item.label),
          ),
        )
      : [],
    logOpen
      ? h.pre
          .attr('id', `queue-log-${entry.id}`)
          .attr('data-queue-log', entry.id)
          .attr('aria-busy', String(model.logs[entry.id] === undefined))
          .class(styles.log)
          .children(model.logs[entry.id] ?? 'Reading the gate log…')
      : [],
  )
})

const sectionTitles = { running: 'Landing now', waiting: 'Waiting', attention: 'Needs attention', done: 'Done' } as const

/** One section: its title with a count, then its rows; Done is folded behind a disclosure until this instance opens it. */
const sectionView = QueueDef.fragment((h, model: QueueModel, name: keyof typeof sectionTitles, entries: ReadonlyArray<QueueEntry>, now: number) =>
  h.section
    .attr('data-queue-section', name)
    .attr('aria-label', sectionTitles[name])
    .class(panelClasses.section)
    .children(
      name === 'done'
        ? h.button
            .attr('type', 'button')
            .attr('data-queue-done-toggle', '')
            .attr('aria-expanded', String(model.showDone))
            .on('click', QueueMessage.ToggledDone())
            .class(styles.doneToggle)
            .children(`${sectionTitles[name]} · ${entries.length}`)
        : h.h2.class(styles.sectionTitle).children(`${sectionTitles[name]} · ${entries.length}`),
      name === 'done' && !model.showDone ? [] : h.ul.class(panelClasses.list).children(...entries.map(entry => rowView(h, model, entry, now))),
    ),
)

export const QueueNoDeps = QueueDef.make({
  init: $ =>
    $.set({ entries: [], titles: {}, showDone: false, confirming: '', notice: '', error: '', busy: true, loaded: false, openLogs: [], logs: {} }).run(
      LoadQueue.make(),
    ),
  update: {
    Loaded: ($, { entries, titles }) => $.evolve({ entries: [...entries], titles, busy: false, error: '', loaded: true }),
    TitlesSeen: ($, { titles }) => $.evolve({ titles: { ...$.model.titles, ...titles } }),
    ToggledDone: $ => $.evolve({ showDone: !$.model.showDone }),
    PickedEntry: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command, input })),
    // The watch re-sends an entry on every change: the row moves in place instead of a reload losing the scroll.
    Watched: ($, { entry }) => {
      const known = $.model.entries.some(row => row.id === entry.id)
      if (known) return $.evolve({ entries: $.model.entries.map(row => (row.id === entry.id ? entry : row)) })
      const next = $.evolve({ entries: [...$.model.entries, entry] })
      return entry.thread in $.model.titles ? next : next.run(LoadTitle.make({ thread: entry.thread }))
    },
    Failed: ($, { message }) => $.evolve({ busy: false, confirming: '', error: message }),
    // Asking first: the click arms the confirmation and sends nothing.
    ClickedCancel: ($, { id }) => $.evolve({ confirming: id, notice: '', error: '' }).run(AskCancel.make({ id })),
    ClickedKeep: $ => $.evolve({ confirming: '', notice: 'Kept: the entry is still in the queue.' }),
    ConfirmedCancel: ($, { id }) => $.evolve({ busy: true, confirming: '', notice: '', error: '' }).run(CancelIntegration.make({ id })),
    Cancelled: ($, { entry }) =>
      $.evolve({
        busy: false,
        notice: `Cancelled: ${titleOf($.model.titles, entry)} settles cancelled and nothing was landed. Queue it again to land it later.`,
        entries: $.model.entries.map(row => (row.id === entry.id ? entry : row)),
      }),
    Refreshed: $ => $.evolve({ busy: true, notice: '', error: '' }).run(LoadQueue.make()),
    ClickedRetry: ($, { id }) => ($.model.busy ? $ : $.evolve({ busy: true, notice: '', error: '' }).run(RetryIntegration.make({ id }))),
    Retried: ($, { entry }) => {
      const listed = $.model.entries.some(row => row.id === entry.id)
      return $.evolve({
        busy: false,
        notice: `Queued again: ${titleOf($.model.titles, entry)} waits at the back of its line.`,
        entries: listed ? $.model.entries.map(row => (row.id === entry.id ? entry : row)) : [...$.model.entries, entry],
      })
    },
    Moved: ($, { id, before }) => ($.model.busy ? $ : $.evolve({ busy: true, notice: '', error: '' }).run(MoveIntegration.make({ id, before }))),
    LineMoved: ($, { entries }) => {
      const moved = new Map(entries.map(entry => [entry.id, entry]))
      return $.evolve({ busy: false, entries: $.model.entries.map(row => moved.get(row.id) ?? row) })
    },
    ToggledLog: ($, { id }) => {
      const open = $.model.openLogs.includes(id)
      const next = $.evolve({ openLogs: open ? $.model.openLogs.filter(each => each !== id) : [...$.model.openLogs, id] })
      const entry = $.model.entries.find(row => row.id === id)
      return open || entry === undefined || entry.checkRunId === null || id in $.model.logs
        ? next
        : next.run(LoadGateLog.make({ id, runId: entry.checkRunId, thread: entry.thread }))
    },
    LogSeen: ($, { id, text }) => $.evolve({ logs: { ...$.model.logs, [id]: text } }),
  },
  subscriptions: () => [
    // The panel follows the queue while it is drawn: an entry a colleague queues, and every status move, land here.
    Subscription.make(
      'queue-watch',
      Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(integrationsWatch, {})))).pipe(
        Stream.map(entry => QueueMessage.Watched({ entry })),
        Stream.catchCause(() => Stream.make(QueueMessage.Failed({ message: 'integrations.watch stopped: refresh the panel to follow the queue again.' }))),
      ),
    ),
  ],
  view: (h, model) => {
    const now = WallClock.currentTimeMillis()
    const bySection = (name: ReturnType<typeof sectionOf>) => model.entries.filter(entry => sectionOf(entry) === name)
    const done = bySection('done').toSorted((left, right) => (right.settledAt ?? 0) - (left.settledAt ?? 0))
    return h.section
      .attr('id', 'queue-panel')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Landing queue',
          count: model.loaded && model.error === '' ? model.entries.length : undefined,
          subtitle: 'Thread workspaces landing one at a time on their branch.',
          actions: [
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: QueueMessage.Refreshed() })
              .attr('data-queue-refresh', '')
              .class(buttonClasses.secondarySm)
              .children('Refresh'),
          ],
        }),
        model.error === '' ? h.p.attr('id', 'queue-error') : PanelParts.error(h, { message: model.error, id: 'queue-error' }),
        model.notice === ''
          ? []
          : h.p.attr('id', 'queue-notice').attr('data-queue-notice', '').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.entries.length === 0
          ? model.error !== ''
            ? // A failed read knows nothing about the queue: the alert says why, and no slot claims there is none.
              []
            : // Before the first answer, the panel says it is reading; only a read that came back empty says "Nothing queued".
              model.loaded
              ? h.div
                  .attr('id', 'queue-empty')
                  .attr('data-queue-empty', '')
                  .children(
                    PanelParts.empty(h, {
                      icon: iconMasks.merge,
                      title: 'Nothing queued',
                      text: 'The command palette’s “Landing: Enqueue” adds a thread once its workspace is snapshotted (“Workspaces: Snapshot”); from a terminal, notre landing enqueue --thread <thread> does the same.',
                    }),
                  )
              : h.p.attr('id', 'queue-reading').attr('role', 'status').class(panelClasses.note).children('Reading the landing queue…')
          : h.div
              .attr('id', 'queue-groups')
              .class(styles.sections)
              .children(
                ...(['running', 'waiting', 'attention'] as const).flatMap(name => {
                  const entries = name === 'waiting' ? bySection(name).toSorted((left, right) => orderOf(left) - orderOf(right)) : bySection(name)
                  return entries.length === 0 ? [] : [sectionView(h, model, name, entries, now)]
                }),
                done.length === 0 ? [] : sectionView(h, model, 'done', done, now),
              ),
      )
  },
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const QueueEvents = IslandEvents

/** The Landing queue on Effect UI: its read, its watch and its one write all run through the page's connection. */
export const Queue = QueueNoDeps.pipe(
  Component.provide([
    LoadQueue.layer,
    LoadTitle.layer,
    CancelIntegration.layer,
    RetryIntegration.layer,
    MoveIntegration.layer,
    LoadGateLog.layer,
    AskCancel.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: Queue, events: QueueEvents } satisfies IslandModule
