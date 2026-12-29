import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { runsRetry } from '@notrecode/runs/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageBatch, perConnection } from '@notrecode/web-plugin/page-batch'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { classes, inlineError, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { waitingWords } from '@notrecode/web-plugin/hovered-row'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { LiveTrouble } from '@notrecode/web-plugin/live-trouble'
import { staleLine } from '@notrecode/web-plugin/stale-line'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { toasts } from '@notrecode/web-plugin/toast'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { stackBanner, stackCard, stackIcons, stackRow } from '@notrecode/web-plugin/stack-card'
import { groupHeading, groupHeadingToggle } from '@notrecode/web-plugin/group-heading'
import { StripFold, type StripPlace } from '@notrecode/web-plugin/strip-fold'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Clock, Effect, Layer, Option, Schema, Stream, SubscriptionRef } from 'effect'
import { delegationPageTurnChildren, delegationRunning, TurnChild } from '../contracts.ts'
import { SubagentLabels } from './subagent-labels.ts'
import { shownState } from './subagent-state.ts'
import { threadChanges } from './thread-changes.ts'
import { ThreadSubagentsSource } from './thread-subagents-source.ts'

/**
 * DSH's per-turn subagent rows (`@dshfiles/chat` run fold, MIT), each one line as dshfiles' Live work dock draws it
 * (`subagent-preview-dock.tsx`, owner 2026-12-11): under a turn, every subagent that turn started, a notrecode delegation
 * or the external CLI's own `Agent` call alike. A header that folds the list ("3 subagents · 1 failed · 1 running · 1
 * finished", failures first), then per row a glyph by state, its name, what it does now or came to, its model in a
 * fixed column, how long it ran, and its own ↗ to the delegation's thread or the CLI's call. Rows in more than one state
 * group under a quiet heading each (Claude Code's agents list): Failed, Running, then Finished, each group in the order
 * it started. A running row has an accent bar and a live whole-second timer on the page's wall-second tick, a failed one
 * a red bar and a verdict ("Failed · the model rejected the request"). A press opens a row in place (a chevron down, up
 * once open): its whole task, its closing message (a failure's raw error, muted), Open thread or Show its call, Stop and
 * Retry. A slot item of `timeline.turn.footer`; a turn that started none draws nothing.
 * A Claude Code subagent has no thread: its opened row lists its own steps (what it wrote, each tool it called), as
 * Claude Code folds a subagent's transcript under its `Agent` call, followed live with the rest of the list.
 *
 * Also the thread's one row of subagents above the composer (`thread.composer.dock`, folded into the thread's line with
 * the other bands): the running turn's own, settled ones too until it ends, and whoever an earlier turn started that still
 * works. It starts folded and only a press on its fold opens or folds it: the thread keeps that over new turns and a
 * reload (`StripFold`).
 * A footer reads `delegation.turnChildren` for its turn, with the rest of its page through `delegation.pageTurnChildren`;
 * the row reads `delegation.running` and the page's one subagents source (`thread-subagents-source.ts`). Both read at
 * mount, on each new message of the thread and every 30 s while one runs, the row also when that source says a subagent's
 * state changed; a list mounted again draws what it drew last until its read answers.
 */

export const TurnSubagentsMessage = UiSchema.TaggedEnum({
  /** `docked`: the thread's one row above the composer, else a finished turn's footer. `panel`: the tab that draws it. */
  Loaded: {
    threadId: Schema.String,
    runId: Schema.String,
    rows: Schema.Array(TurnChild),
    now: Schema.Number,
    docked: Schema.Boolean,
    panel: Schema.String,
  },
  /** What this turn's list or the thread's subagents source last drew, at mount: drawn until the read answers. */
  Recalled: {
    threadId: Schema.String,
    runId: Schema.String,
    rows: Schema.Array(TurnChild),
    now: Schema.Number,
    docked: Schema.Boolean,
    panel: Schema.String,
  },
  /** Nothing kept for it yet. */
  Missed: {},
  /** How the reads of the thread's subagents stand, for every place that draws them: only the row above the composer hears it. */
  TroubleChanged: { state: Schema.Literals(['none', 'waits', 'reads']) },
  AskedAgain: {},
  Ticked: { now: Schema.Number },
  /** A row's Open thread or Show its call. */
  Pressed: { id: Schema.String },
  /** A row pressed: its closing message opens in place, or closes. */
  RowToggled: { key: Schema.String },
  /** The header pressed: the list folds to it, or opens. */
  Toggled: {},
  /** A press on the band's button in the jump row asked this row open (`StripFold.ask`). */
  Opened: {},
  /** One state's group folded or unfolded: the person's press on its heading. */
  ToggledGroup: { state: Schema.String },
  /** An opened running row's Stop subagent: asked first in the page dialog, stopping a child is a person's decision. */
  PressedStop: { id: Schema.String },
  ConfirmedStop: { id: Schema.String },
  Kept: { id: Schema.String },
  Stopped: {},
  StopFailed: { id: Schema.String, message: Schema.String },
  /** An opened failed row's Retry: `runs.retry` at once, the press is the person's explicit ask. */
  PressedRetry: { id: Schema.String },
  Retried: { id: Schema.String },
  RetryFailed: { id: Schema.String, message: Schema.String },
  /** A failed CLI subagent's Copy failure details: what it was asked, its last steps and its error, for the turn. */
  PressedCopy: { id: Schema.String },
  PressedCall: { id: Schema.String },
  /** A redone row's link to the delegation that redid it: its thread in a tab. */
  PressedRedo: { id: Schema.String },
  Copied: { ok: Schema.Boolean },
})

/**
 * The turns a page draws ask `delegation.pageTurnChildren` once, by thread, each mount and each refresh (every footer of
 * the thread refreshes on the same change, so they batch again). Never kept: a running child's row changes between reads.
 */
const turnRowsOf = perConnection((client: KernelClient['Service']) =>
  pageBatch({
    max: 50,
    read: request =>
      client.invoke(delegationPageTurnChildren, { threadId: request.group, runIds: request.ids }).pipe(
        Effect.map(rows => {
          const byTurn = new Map<string, Array<TurnChild>>()
          for (const row of rows) {
            const turn = row.turnRunId ?? ''
            byTurn.set(turn, [...(byTurn.get(turn) ?? []), row])
          }
          return byTurn
        }),
        // A call that lost its answer must not hold back the turns drawn after it.
        Effect.timeout('1 minute'),
      ),
  }),
)

/** The dock's items are told their thread alone, a footer its turn. */
const isDocked = (params: Readonly<Record<string, string | undefined>>) => params['runId'] === undefined

/** The lists this page drew, by thread and turn (none for the row above the composer): one mounted again draws its last rows at once. */
const keptLists = 64
const keptRows = new Map<string, ReadonlyArray<TurnChild>>()
const keyOf = (input: { readonly threadId: string; readonly runId: string }) => `${input.threadId}\u0000${input.runId}`
const keep = (key: string, rows: ReadonlyArray<TurnChild>) => {
  keptRows.delete(key)
  keptRows.set(key, rows)
  const oldest = keptRows.keys().next()
  if (keptRows.size > keptLists && oldest.done !== true) keptRows.delete(oldest.value)
}

/**
 * What the list drew before it mounted again: its own last rows, else, for the row above the composer, the thread's
 * running subagents the page's one source already holds (`thread-subagents-source.ts`, the rows the Subagents card draws).
 */
export class RecallTurnSubagents extends Command.Service<RecallTurnSubagents>()('turn-subagents/Recall', { args: {}, success: TurnSubagentsMessage }) {
  /** What a list mounted with these params draws first. */
  static readonly recall = (input: {
    readonly threadId: string
    readonly runId: string
    readonly docked: boolean
    readonly panel: string
    readonly now: number
  }): typeof TurnSubagentsMessage.Type => {
    if (input.threadId === '') return TurnSubagentsMessage.Missed()
    const own = keptRows.get(keyOf(input))
    const rows =
      own !== undefined
        ? Option.some(own)
        : input.docked
          ? Option.map(ThreadSubagentsSource.kept(input.threadId), answer => TurnSubagentRows.withRunning({ turn: [], thread: answer.rows }))
          : Option.none()
    return Option.match(rows, {
      onNone: () => TurnSubagentsMessage.Missed(),
      onSome: recalled =>
        TurnSubagentsMessage.Recalled({
          threadId: input.threadId,
          runId: input.runId,
          rows: recalled,
          now: input.now,
          docked: input.docked,
          panel: input.panel,
        }),
    })
  }

  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const threadId = params.threadId ?? ''
      const runId = params['runId'] ?? ''
      const docked = isDocked(params)
      const panel = params['panel'] ?? ''

      return () => Effect.map(Clock.currentTimeMillis, now => RecallTurnSubagents.recall({ threadId, runId, docked, panel, now }))
    }),
  )
}

/** The interrupt's answer, decoded here so this island holds no contract of the agent loop (an optional plugin). */
const Interrupted = Schema.Struct({ runId: Schema.String, state: Schema.String })
const decodeInterrupted = Schema.decodeUnknownEffect(Interrupted)

export class AskStopTurnSubagent extends Command.Service<AskStopTurnSubagent>()('turn-subagents/AskStop', {
  args: { id: Schema.String, name: Schema.String },
  success: TurnSubagentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, name }: { readonly id: string; readonly name: string }) =>
        askPerson<typeof TurnSubagentsMessage.Type>(dialogs, {
          plugin: 'delegation',
          title: `Stop “${name}”?`,
          body: 'It ends cancelled at its next step, and its thread keeps what it wrote.',
          confirmLabel: 'Stop subagent',
          tone: 'danger',
          yes: TurnSubagentsMessage.ConfirmedStop({ id }),
          no: TurnSubagentsMessage.Kept({ id }),
          busy: message => TurnSubagentsMessage.StopFailed({ id, message }),
        })
    }),
  )
}

/**
 * `agent.interrupt` on one child's run, by operation id: the agent loop is an optional plugin of a kernel that runs
 * delegation, and a kernel without it answers the call as unexposed, which the row's error names.
 */
export class StopTurnSubagent extends Command.Service<StopTurnSubagent>()('turn-subagents/Stop', {
  args: { id: Schema.String },
  success: TurnSubagentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invokeById('agent.interrupt', { runId: id, reason: "Stopped from its turn's subagent list." }).pipe(
          Effect.flatMap(value => decodeInterrupted(value)),
          Effect.match({
            onSuccess: () => TurnSubagentsMessage.Stopped(),
            onFailure: error => TurnSubagentsMessage.StopFailed({ id, message: `The subagent could not be stopped: ${describeError(error)}` }),
          }),
        )
    }),
  )
}

/** `runs.retry` on one failed child's run: its committed steps are kept, the failed one runs again. */
export class RetryTurnSubagent extends Command.Service<RetryTurnSubagent>()('turn-subagents/Retry', {
  args: { id: Schema.String },
  success: TurnSubagentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(runsRetry, { runId: id }).pipe(
          Effect.match({
            onSuccess: () => TurnSubagentsMessage.Retried({ id }),
            onFailure: error => TurnSubagentsMessage.RetryFailed({ id, message: `The subagent could not be retried: ${describeError(error)}` }),
          }),
        )
    }),
  )
}

/**
 * What a failed subagent hands the person to paste back into the turn (every seat's "draft a follow-up" idea, kept to
 * the copy): its task, its last steps and how it failed, as plain text.
 */
const failureDetails = (row: TurnChild) =>
  [
    `Subagent: ${row.name}`,
    `Asked: ${row.task}`,
    ...(row.steps.length === 0 ? [] : ['Last steps:', ...row.steps.slice(-5).map(step => `- ${step.text}`)]),
    `Failed: ${row.detail ?? row.result ?? 'it ended without a closing message'}`,
  ].join('\n')

export class CopyFailure extends Command.Service<CopyFailure>()('turn-subagents/CopyFailure', {
  args: { text: Schema.String },
  success: TurnSubagentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }) => Effect.map(copyText(text), ok => TurnSubagentsMessage.Copied({ ok }))),
  )
}

const ticks = wallSeconds.pipe(Stream.map(now => TurnSubagentsMessage.Ticked({ now })))
/** A subagent no run journals and no message of the thread announces still settles within this. */
const polls = PageVisibility.rereads('30 seconds')

const groupWord = { failed: 'Failed', running: 'Running', waiting: 'Waiting', finished: 'Finished', redone: 'Redone' } as const
const stateOrder = ['failed', 'running', 'waiting', 'finished', 'redone'] as const
type Shown = (typeof stateOrder)[number]

/**
 * A failed row its coordinator delegated again reads as redone: the redo carries the task now, nothing here to decide.
 * Every other row reads as `shownState` says, the rule the card's tabs share.
 */
const shownOf = (row: TurnChild): Shown => (row.state === 'failed' && row.redoneBy !== undefined ? 'redone' : shownState(row.state, row))

/**
 * What a row is remembered by while the list reads again: a delegation's thread, since its `id` is its child's newest run
 * and moves on when the child is woken or resumed. A CLI subagent keeps its call, whose thread can turn up later.
 */
const childKey = (row: TurnChild): string => (row.source === 'notrecode' ? (row.threadId ?? row.id) : row.id)

/**
 * Whether the thread's subagents moved on from what the list draws: one works that it does not draw working, or one it
 * draws is in another state. A settled one of an earlier turn is not the list's.
 */
const movedOn = (drawn: ReadonlyArray<TurnChild>, thread: ReadonlyArray<TurnChild>): boolean => {
  const states = new Map(drawn.map(row => [childKey(row), shownOf(row)]))
  return thread.some(row => (row.state === 'running' || states.has(childKey(row))) && states.get(childKey(row)) !== shownOf(row))
}

/** The thread's one line about reads that fail for a while is the row above the composer's: a footer says nothing of it. */
const troubles = Stream.unwrap(
  Effect.gen(function* () {
    const params = yield* IslandParams
    if (params.threadId === undefined || !isDocked(params)) return Stream.empty
    const trouble = yield* ThreadSubagentsSource.trouble(params.threadId)

    return trouble.state.pipe(Stream.map(state => TurnSubagentsMessage.TroubleChanged({ state })))
  }),
)

/** The line's Retry: every place that draws the thread's subagents reads now. */
export class ReadSubagentsAgain extends Command.Service<ReadSubagentsAgain>()('turn-subagents/ReadAgain', { args: {}, success: TurnSubagentsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const trouble = yield* ThreadSubagentsSource.trouble(params.threadId ?? '')

      return () => Effect.as(trouble.retry, TurnSubagentsMessage.Missed())
    }),
  )
}

const isRunning = (rows: ReadonlyArray<TurnChild>) => rows.some(row => row.state === 'running')

const statesOf = (rows: ReadonlyArray<TurnChild>) => rows.map(row => `${childKey(row)} ${shownOf(row)}`).join('\n')

/**
 * The list, read again as its subagents move on. The thread's messages and runs tell of most of it (a CLI turn posts its
 * `Agent` calls and their answers, a report ends a delegation), with a slow poll while one runs. A finished turn's footer
 * with nothing running gets no new subagents, so it follows nothing: only its own buttons read.
 *
 * The row above the composer names whoever works, so it also follows the page's one subagents source, once per change of
 * a state: a message or a wake starts a subagent's new turn on its own thread, which the coordinator's messages and runs
 * never tell. The list's own read hands its answer to that source too, so an answer that draws the same asks for nothing.
 */
const liveRows = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient
    const params = yield* IslandParams
    const threadId = params.threadId ?? ''
    const runId = params['runId'] ?? ''
    const docked = isDocked(params)
    const panel = params['panel'] ?? ''
    if (threadId === '' || (runId === '' && !docked)) return Stream.succeed(TurnSubagentsMessage.Loaded({ threadId, runId, rows: [], now: 0, docked, panel }))

    const key = keyOf({ threadId, runId })
    const drawn = yield* SubscriptionRef.make<ReadonlyArray<TurnChild>>(keptRows.get(key) ?? [])
    const turnRows = docked
      ? client.invoke(delegationRunning, { threads: [threadId] }).pipe(Effect.map(threads => threads.flatMap(thread => thread.children)))
      : turnRowsOf(client)({ group: threadId, id: runId }).pipe(Effect.map(rows => rows ?? []))
    // A thread read this server refuses leaves the list what it drew last, never fewer subagents.
    const threadRows = docked
      ? ThreadSubagentsSource.read(threadId).pipe(
          Effect.provideService(KernelClient, client),
          Effect.map(answer => answer.rows),
          Effect.catch(error => (LiveTrouble.passes(error) ? Effect.fail(error) : Effect.sync(() => keptRows.get(key) ?? []))),
        )
      : Effect.succeed<ReadonlyArray<TurnChild>>([])
    const read = Effect.gen(function* () {
      const [turn, thread, now] = yield* Effect.all([turnRows, threadRows, Clock.currentTimeMillis], { concurrency: 'unbounded' })
      const rows = TurnSubagentRows.withRunning({ turn, thread })
      keep(key, rows)
      yield* SubscriptionRef.set(drawn, rows)

      return TurnSubagentsMessage.Loaded({ threadId, runId, rows, now, docked, panel })
    })

    const whileRunning = <A, E, R>(source: Stream.Stream<A, E, R>) =>
      SubscriptionRef.changes(drawn).pipe(
        Stream.map(isRunning),
        Stream.changes,
        Stream.switchMap(running => (running ? source : Stream.empty)),
      )
    const woken = ThreadSubagentsSource.follow(threadId).pipe(
      Stream.changesWith((a, b) => statesOf(a.rows) === statesOf(b.rows)),
      Stream.filterEffect(answer => Effect.map(SubscriptionRef.get(drawn), rows => movedOn(rows, answer.rows))),
      Stream.map((): void => undefined),
    )
    const thread = threadChanges(threadId)

    const rows = LiveRead.follow({
      changes: docked ? Stream.mergeAll([thread, woken, whileRunning(polls)], { concurrency: 'unbounded' }) : whileRunning(Stream.merge(thread, polls)),
      read,
      trouble: yield* ThreadSubagentsSource.trouble(threadId),
      // The thread's messages open with where they stand: the row reads after that word, not before it and again for it.
      opensWithWord: docked,
    })

    // A footer with nothing running is done: a tab that comes back reads no finished turn again.
    return docked ? rows : rows.pipe(Stream.takeUntil(message => message._tag === 'Loaded' && !isRunning(message.rows)))
  }),
)

/** The turn's own subagents: a row whose parent is not in the list (it was cut) counts as the turn's own. */
const turnOwn = (rows: ReadonlyArray<TurnChild>) => rows.filter(row => row.parent === null || !rows.some(each => each.id === row.parent))

const childrenOf = (rows: ReadonlyArray<TurnChild>, id: string) => rows.filter(row => row.parent === id)

/** A subagent somewhere under this row failed: its chevron says so, its own state stays its own. */
const nestedFailed = (rows: ReadonlyArray<TurnChild>, id: string): boolean =>
  childrenOf(rows, id).some(child => shownOf(child) === 'failed' || nestedFailed(rows, child.id))

/** Claude Code's agents list: what needs a look first, each group in the order it started; nested rows stay under their parent. */
const groupsOf = (rows: ReadonlyArray<TurnChild>) =>
  stateOrder.flatMap(state => {
    const members = turnOwn(rows).filter(row => shownOf(row) === state)
    return members.length === 0 ? [] : [{ state, rows: members }]
  })

/** What needs a look first: `1 failed`, then `1 running`, then `2 finished`; a state nobody is in says nothing. */
const countsOf = (rows: ReadonlyArray<TurnChild>): ReadonlyArray<{ readonly state: Shown; readonly text: string }> =>
  stateOrder.flatMap(state => {
    const count = turnOwn(rows).filter(row => shownOf(row) === state).length
    return count === 0 ? [] : [{ state, text: `${count} ${state}` }]
  })

/** What the list reads from its rows: the summary and each row's duration. */
export class TurnSubagentRows {
  /**
   * The turn's own rows, then the thread's other subagents still running: the thread's row names every one at work. The
   * two are read apart, so a child woken in between is in both: its later run is listed, once, and of one run the
   * thread's, which is followed live and says it works again while the turn's still says it ended.
   */
  static readonly withRunning = (input: { readonly turn: ReadonlyArray<TurnChild>; readonly thread: ReadonlyArray<TurnChild> }): ReadonlyArray<TurnChild> => {
    const running = new Map(input.thread.filter(row => row.state === 'running').map(row => [childKey(row), row] as const))
    const turn = input.turn.map(row => {
      const now = running.get(childKey(row))
      return now !== undefined && now.startedAt >= row.startedAt ? now : row
    })
    const own = new Set(turn.map(childKey))
    return [...turn, ...[...running].filter(([key]) => !own.has(key)).map(([, row]) => row)]
  }

  /** DSH's run-fold summary: the turn's own total with its noun, then the failed, the running and the finished counts. */
  static readonly summary = (rows: ReadonlyArray<TurnChild>): string =>
    [TextKit.plural({ count: turnOwn(rows).length, one: 'subagent' }), ...countsOf(rows).map(count => count.text)].join(' · ')

  /** The whole list's time, first start to last end (now while one runs): the header's right edge. */
  static readonly total = (rows: ReadonlyArray<TurnChild>, now: number): string =>
    TurnSubagentRows.span(Math.min(...rows.map(row => row.startedAt)), Math.max(...rows.map(row => row.finishedAt ?? now)))

  private static readonly span = (from: number, to: number): string => (to - from < 1_000 ? '<1s' : TextKit.elapsed({ since: 0, now: to - from }))
}

const styles = {
  // An opened row's own subagents and its detail hang from one guide under its glyph (VS Code's indent guide), so the
  // detail after the children reads as the parent's.
  nest: css.class({
    $raw: {
      backgroundImage: 'linear-gradient(var(--notre-color-border), var(--notre-color-border))',
      backgroundRepeat: 'no-repeat',
      backgroundSize: '1px 100%',
    },
    '&[data-depth="0"]': { $raw: { backgroundPosition: '19px 0' } },
    '&[data-depth="1"]': { $raw: { backgroundPosition: '45px 0' } },
    '&[data-depth="2"]': { $raw: { backgroundPosition: '71px 0' } },
    '&[data-depth="3"]': { $raw: { backgroundPosition: '97px 0' } },
    // Under its children, the parent's task is a quiet footnote to them, not another row's title.
    '& > [data-part="body"] > [data-part="task"]': { color: 'fg-muted', fontWeight: 'normal' },
  }),
  // A quiet card (GitHub Actions' job list, Linear's sub-issues): its border keeps the turn's stats line below apart.
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    marginBlock: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflow: 'hidden',
  }),
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '32px',
    paddingInline: 1.5,
    border: 0,
    // No band of its own: the header is the list's quiet first line, lighter than its rows.
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _active: { backgroundColor: 'bg-active' },
    _focusVisible: { outline: 'none', backgroundColor: 'bg-active', $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-fg-muted)' } },
    // The `>` fold every folded row of the stack draws (owner 2026-12-19), turning down when open.
    '& > [data-part="chevron"]': { width: '14px', height: '14px', color: 'fg-subtle', transitionProperty: 'transform', transitionDuration: 'fast' },
    '&[aria-expanded="true"] > [data-part="chevron"]': { transform: 'rotate(90deg)' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  total: css.class({ color: 'fg', fontWeight: 'medium', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }),
  counts: css.class({
    display: 'flex',
    gap: 1,
    minWidth: 0,
    color: 'fg-subtle',
    fontVariantNumeric: 'tabular-nums',
    '& > [data-state="failed"]': { color: 'danger-ink' },
    '& > *::before': { content: '"·"', marginRight: 1, color: 'fg-subtle' },
  }),
  // Its ring is drawn inside: the first group's heading, opaque, stands right under it.
  dockedToggle: css.class({ _focusVisible: { outlineOffset: '-2px' } }),
  dockedCounts: css.class({ minWidth: 0, color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  // The list's whole time on the header's right edge, on the rows' duration column.
  // A phone has no room beside the counts, and a status word is never cut for it: each row keeps its own time there.
  elapsed: css.class({
    marginLeft: 'auto',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    phone: { display: 'none' },
  }),
  // Its rows lay out by the width it has, not the page's: a thread in a side panel is as narrow as a phone.
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none', minWidth: 0, containerType: 'inline-size' }),
  // Under a turn an open list scrolls in its own box, so a long one never fills the thread. In Status the Status box is
  // what scrolls (`status-place.ts`): a second box in it would be a scroll inside a scroll.
  scroller: css.class({ maxHeight: 'min(40dvh, 400px)', overflowY: 'auto' }),
  // Its headings stand over its own rows only: Status's title stays over them.
  groups: css.class({
    isolation: 'isolate',
    // The list's first heading keeps the line above it; every other one is separated by the heading before it, once
    // (owner 2026-12-27: a folded group followed by another heading drew two hairlines on top of each other).
    '& > li:first-child > h3': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  // A group's quiet heading (Claude Code's agents list): the state in words, over the rows in it. It stays at the top of
  // what scrolls while its rows pass under it (Linear's grouped view), so it is opaque and draws its own line below.
  groupHeading: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    backgroundColor: 'bg',
    margin: 0,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    // A phone's Status is a raised sheet whose own 44 px title stays at its top.
    '[data-phone] [data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { top: '44px', backgroundColor: 'bg-raised' },
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'medium',
    '&[data-state="failed"]': { color: 'danger-ink' },
  }),
  // The heading's line stands for the first row's own. The heading's padding and the rows' scroll margin are
  // `groupHeading.padded` and `groupHeading.rows`: they size the same heading, so they live with it.
  groupRows: css.class({
    '& > li:first-child > div:first-child': { borderTopWidth: 0 },
  }),
  // dshfiles' Live work row (subagent-preview-dock.tsx), one 32 px line per subagent: the row's press target, then its own ↗.
  line: css.class({
    display: 'flex',
    alignItems: 'stretch',
    minWidth: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    // No fills: the glyph and the outcome's colour say the state. The row you watch and the one that failed keep a bar on
    // their left edge, so they stand out where they started instead of moving.
    '&[data-state="running"]': { $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-accent)' } },
    '&[data-state="failed"]': { $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-danger)' } },
    // A subagent's own subagent, one step in per level, its rule starting there too (GitHub's sub-issues, dshfiles'
    // SubagentHeaderLineage): its glyph under its parent's name, the glyph's track and the gap.
    '&[data-depth="1"]': { $raw: { marginLeft: '26px' } },
    '&[data-depth="2"]': { $raw: { marginLeft: '52px' } },
    '&[data-depth="3"]': { $raw: { marginLeft: '78px' } },
  }),
  // Its name and what it does or came to on one line, then fixed model and clock columns, so every model starts on one x.
  row: css.class({
    display: 'grid',
    flex: 1,
    // The model takes what its name needs (right-aligned, so models still end on one x): the rest goes to the name.
    gridTemplateColumns: '14px minmax(0, 1fr) fit-content(14rem) 3.5rem 14px',
    gridTemplateAreas: '"glyph title model time chevron"',
    alignItems: 'center',
    columnGap: 1.5,
    minWidth: 0,
    minHeight: '32px',
    paddingLeft: 1.5,
    paddingRight: 0.5,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _active: { backgroundColor: 'bg-active' },
    // A keyboard's place is a tint and an ink rule on the row's edge (the accent rule means running), not a box inside the list.
    _focusVisible: { outline: 'none', backgroundColor: 'bg-active', $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-fg-muted)' } },
    // Part of the row's one target: it draws the state, it takes no press of its own.
    '& > [data-part="chevron"]': {
      gridArea: 'chevron',
      justifySelf: 'end',
      pointerEvents: 'none',
      width: '14px',
      height: '14px',
      color: 'fg-subtle',
      transitionProperty: 'transform',
      transitionDuration: 'fast',
    },
    '&[aria-expanded="true"] > [data-part="chevron"]': { transform: 'rotate(180deg)' },
    // A subagent somewhere under it failed: its own glyph keeps its state, the way in says where to look.
    '& > [data-part="chevron"][data-tone="danger"]': { color: 'danger-ink' },
    touch: { minHeight: '44px' },
    // A narrow list (a phone, a side panel) gives the name the first line, with how many subagents it started and the clock
    // at its right edge as in a wide one, and puts the model and the outcome on the second (dshfiles' narrow pane); the
    // chevron sits between both, level with the row's ↗.
    // A live row says two times where there is room; the opened row says the first one where there is none.
    '&[data-live]': { gridTemplateColumns: '14px minmax(0, 1fr) fit-content(14rem) 4.5rem 14px' },
    '@container (inline-size >= 44rem)': {
      '&[data-live]': { gridTemplateColumns: '14px minmax(0, 1fr) fit-content(14rem) 11.5rem 14px' },
    },
    '@container (inline-size < 32rem)': {
      '&[data-live]': { gridTemplateColumns: '14px auto minmax(0, 1fr) auto auto 14px' },
      gridTemplateColumns: '14px auto minmax(0, 1fr) auto auto 14px',
      gridTemplateAreas: '"glyph title title nested time chevron" ". model outcome outcome outcome chevron"',
      rowGap: 0.25,
      paddingBlock: 1,
      minHeight: '54px',
      '& > [data-part="chevron"]': { alignSelf: 'center' },
      // What it waits for needs the whole second line; its model is in its thread.
      '&[data-state="waiting"] > [data-part="model"]': { display: 'none' },
    },
  }),
  glyph: css.class({ gridArea: 'glyph', width: '14px', height: '14px' }),
  finished: css.class({ color: 'success-ink' }),
  waiting: css.class({ color: 'fg-subtle' }),
  failed: css.class({ color: 'danger-ink' }),
  redone: css.class({ color: 'fg-subtle' }),
  // A still accent dot while a subagent runs (owner 2026-12-16: no spinner anywhere).
  running: css.class({
    gridArea: 'glyph',
    justifySelf: 'center',
    width: '7px',
    height: '7px',
    borderRadius: 'full',
    backgroundColor: 'accent',
  }),
  heading: css.class({
    gridArea: 'title',
    display: 'flex',
    alignItems: 'baseline',
    gap: 1.5,
    minWidth: 0,
    '@container (inline-size < 32rem)': { display: 'contents' },
  }),
  // The name gives way before the outcome is cut below a word.
  name: css.class({
    flex: '0 1 auto',
    minWidth: 0,
    maxWidth: '60%',
    color: 'fg',
    fontWeight: 'medium',
    '@container (inline-size < 32rem)': { gridArea: 'title', maxWidth: '100%' },
  }),
  model: css.class({
    gridArea: 'model',
    justifySelf: 'end',
    '@container (inline-size < 32rem)': { justifySelf: 'start' },
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    // Wider than its column (a long model and login), it is cut here, never spilled over the outcome beside it.
    maxWidth: '100%',
    overflow: 'hidden',
    color: 'fg-muted',
    fontSize: 'xs',
    '&:empty': { visibility: 'hidden' },
  }),
  modelName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  preview: css.class({
    display: 'flex',
    alignSelf: 'center',
    alignItems: 'center',
    gap: 2,
    minWidth: 0,
    color: 'fg-muted',
    fontSize: 'xs',
    // The row's tall line would push the model's letter out of its square.
    lineHeight: 1.5,
    // A phone's row keeps to one line: its counts say it, a press lists who.
    phoneLayout: { display: 'none' },
  }),
  previewItem: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  // Its own ↗ beside the row (dshfiles' action column): the thread a delegation ran in, or the CLI's call in this thread.
  go: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    touch: { width: '44px' },
  }),
  // The whole task, first in the opened row: the line above only had room for the name.
  task: css.class({
    alignSelf: 'stretch',
    margin: 0,
    color: 'fg',
    fontSize: 'sm',
    fontWeight: 'medium',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  // The quiet label over each part of an opened row.
  partLabel: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium', '&:not(:first-child)': { marginTop: 0.5 } }),
  // What it does now or came to, after its name, muted; a failure's verdict is red.
  outcome: css.class({
    flex: '1 1 4rem',
    minWidth: '4rem',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    '&:empty': { display: 'none' },
    // What a subagent waits for is what the row is read for: it reads before the model.
    '&[data-state="waiting"]': { color: 'fg' },
    '@container (inline-size < 32rem)': {
      gridArea: 'outcome',
      fontSize: 'xs',
      minWidth: 0,
      // The end of a job's name often tells two jobs apart: it takes a second line before it is cut.
      '&[data-state="waiting"]': {
        gridColumn: 'model / outcome',
        display: '-webkit-box',
        whiteSpace: 'normal',
        overflowWrap: 'anywhere',
        $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' },
      },
    },
    '&[data-state="failed"]': { color: 'danger-ink' },
  }),
  // How many subagents it started itself, beside its name (GitHub's sub-issue count): never cut by the outcome.
  nested: css.class({
    flex: 'none',
    color: 'fg-subtle',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    '@container (inline-size < 32rem)': { gridArea: 'nested' },
  }),
  body: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 1,
    paddingBlock: 1,
    paddingRight: 1.5,
    // Under the name: the row's inset, the glyph's track and the gap.
    $raw: { paddingLeft: '38px' },
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    // The header already says how it failed in words; the raw error is a muted detail for whoever debugs it.
    // The error is why it failed: readable, in a quiet danger box, never a muted afterthought (owner 2026-12-12).
    '&[data-state="failed"] > [data-part="detail"]': {
      color: 'fg',
      fontFamily: 'mono',
      fontSize: 'xs',
      padding: 1,
      borderRadius: 'sm',
      backgroundColor: 'danger-subtle',
    },
    // In with its row.
    '&[data-depth="1"]': { $raw: { marginLeft: '26px' } },
    '&[data-depth="2"]': { $raw: { marginLeft: '52px' } },
    '&[data-depth="3"]': { $raw: { marginLeft: '78px' } },
  }),
  // The task and the closing message as written, whole: their own line breaks, wrapped, never cut or scrolled.
  text: css.class({
    alignSelf: 'stretch',
    margin: 0,
    color: 'fg',
    fontSize: 'sm',
    lineHeight: 'normal',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  open: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _active: { backgroundColor: 'bg-active' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  // The opened failed row's one primary verb (DESIGN: the inverse fill, not the accent).
  primary: css.class({
    '&:not([disabled])': { borderColor: 'fg', backgroundColor: 'fg', color: 'bg' },
    hoverable: { '&:not([disabled]):hover': { backgroundColor: 'fg', opacity: 0.9 } },
    '&[disabled]': { borderColor: 'border', backgroundColor: 'transparent', color: 'fg-subtle', cursor: 'not-allowed' },
  }),
  openIcon: css.class({ width: '12px', height: '12px', color: 'fg-subtle' }),
  time: css.class({
    gridArea: 'time',
    justifySelf: 'end',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }),
  timeLead: css.class({ display: 'none', '@container (inline-size >= 44rem)': { display: 'inline' } }),
  times: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'inherit',
    color: 'fg',
    fontVariantNumeric: 'tabular-nums',
    '@container (inline-size >= 44rem)': { display: 'none' },
  }),
  // A Retry the run cannot take: why, in the muted words under it.
  reason: css.class({ flexBasis: '100%', margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  // A CLI subagent's own steps (Claude Code's subagent transcript, folded under its Agent call): one quiet line each, its
  // newest last, a running call with the same turning ring as its row. Long ones scroll inside, newest in view.
  steps: css.class({
    alignSelf: 'stretch',
    display: 'flex',
    flexDirection: 'column-reverse',
    maxHeight: '240px',
    overflowY: 'auto',
    margin: 0,
    padding: 0,
    listStyle: 'none',
  }),
  step: css.class({
    display: 'grid',
    gridTemplateColumns: '12px minmax(0, 1fr)',
    alignItems: 'start',
    columnGap: 1,
    paddingBlock: 0.5,
    color: 'fg-muted',
    fontSize: 'xs',
    '&[data-kind="text"]': { color: 'fg' },
    '&[data-state="failed"]': { color: 'danger-ink' },
  }),
  stepGlyph: css.class({ width: '12px', height: '12px', $raw: { marginTop: '2px' } }),
  stepRunning: css.class({
    $raw: { marginTop: '2px' },
    width: '7px',
    height: '7px',
    borderRadius: 'full',
    backgroundColor: 'accent',
  }),
  stepText: css.class({ minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  stepTool: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'mono' }),
}

const Model = Schema.Struct({
  rows: Schema.Array(TurnChild),
  now: Schema.Number,
  error: Schema.String,
  trouble: Schema.Literals(['none', 'waits', 'reads']),
  threadId: Schema.String,
  /** The turn that started them: its card names it, so the composer's link can tell when the list is in view. */
  runId: Schema.String,
  /** The tab that draws the list: two tabs on one thread fold apart. */
  panel: Schema.String,
  /** The thread's one row above the composer: its fold is the thread's, a footer's is its turn's. */
  docked: Schema.Boolean,
  /** The list folded to its header, as `StripFold` remembers it: only a press on the header changes it. */
  folded: Schema.Boolean,
  /** Each state's group, as the person left it on this thread: all open until a press folds one. */
  groupFolds: Schema.Record(Schema.String, Schema.Boolean),
  /** The rows opened in place, by `childKey`, as `StripFold` keeps them for the list's next mount. */
  open: Schema.Array(Schema.String),
  /** The rows whose Stop was asked or pressed and has not answered. */
  stopping: Schema.Array(Schema.String),
  /** The rows whose Retry was pressed and has not answered. */
  retrying: Schema.Array(Schema.String),
  /** The reads the list's own buttons asked for (Stop, Retry): each one reads at once. */
  asked: Schema.Number,
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'TurnSubagents', model: Model, message: TurnSubagentsMessage, events: IslandEvents })

/** The name the list's fold is kept under: the thread's row by its thread, a footer by its turn. */
const placesOf = ({ panel, threadId: thread, runId: turn, docked }: Model): ReadonlyArray<StripPlace> =>
  docked ? [{ panel, thread }] : [{ panel, thread, turn }]

/**
 * A mounted list takes the state the person left it in, its header's and its rows', once it knows its thread. What its
 * subagents do never opens or folds it.
 */
const placed = (before: Model, model: Model): Model =>
  before.threadId === '' && model.threadId !== ''
    ? {
        ...model,
        folded: !StripFold.mount('subagents', placesOf(model)),
        open: StripFold.openRows('subagents', placesOf(model)),
        // Every group starts open, as the list always drew it; only a press on a heading folds one.
        groupFolds: Object.fromEntries(groupsOf(model.rows).map(group => [group.state, StripFold.mountGroup('subagents', placesOf(model), group.state, true)])),
      }
    : model

const glyphOf = Def.fragment((h, row: TurnChild) => {
  if (row.waitingOn !== undefined)
    return h.span
      .class(classes(iconMasks.clock, styles.glyph, styles.waiting))
      .attr('data-part', 'glyph')
      .attr('aria-hidden', 'true')
  if (row.state === 'running') return h.span.class(styles.running).attr('data-part', 'glyph').attr('aria-hidden', 'true')
  if (shownOf(row) === 'redone')
    return h.span
      .class(classes(iconMasks.refresh, styles.glyph, styles.redone))
      .attr('data-part', 'glyph')
      .attr('aria-hidden', 'true')
  return h.span
    .class(classes(row.state === 'failed' ? iconMasks.alert : iconMasks.circleCheck, styles.glyph, row.state === 'failed' ? styles.failed : styles.finished))
    .attr('data-part', 'glyph')
    .attr('aria-hidden', 'true')
})

/**
 * A running row says what is true of its run (owner 2026-12-21: "Still running after the turn" read as finished but
 * stuck): a live turn works on its latest call (`Running · Run sleep 30`), a parked one names what it waits on.
 */
const outcomeOf = (row: TurnChild): string => {
  if (row.waitingOn !== undefined) return waitingWords({ on: row.waitingOn, detail: row.waitDetail })
  if (row.state === 'running') return ['Running', row.current].filter(part => part !== null).join(' · ')
  if (shownOf(row) === 'redone') return 'Redone'
  return row.result ?? (row.state === 'failed' ? 'Failed' : 'done')
}

/** What an opened row reads: its whole closing message (a failure's error), else its one-line outcome. */
const closingOf = (row: TurnChild): string =>
  row.detail ??
  row.result ??
  (row.waitingOn !== undefined
    ? [outcomeOf(row), row.waitDetail].filter(part => part !== undefined).join('\n\n')
    : row.state === 'running'
      ? 'Its answer shows here once it reports.'
      : 'It ended without a closing message.')

/**
 * A failed row's next step, only one that works (owner 2026-12-12: a disabled Retry with a note was a dead end): Retry
 * for a subagent notrecode runs; Copy failure details for one its CLI ran, to hand back to the turn.
 */
const retryView = Def.fragment((h, model: Model, row: TurnChild) => {
  if (row.retryBlockedBy === null)
    return h.button
      .attr('type', 'button')
      .class(classes(styles.open, styles.primary))
      .attr('data-part', 'retry')
      .disabled(model.retrying.includes(row.id))
      .on('click', TurnSubagentsMessage.PressedRetry({ id: row.id }))
      .children(model.retrying.includes(row.id) ? 'Retrying…' : 'Retry')
  if (row.source === 'cli')
    return h.button
      .attr('type', 'button')
      .class(styles.open)
      .attr('data-part', 'copy-failure')
      .attr('data-tip', 'Its task, last steps and error, to paste back into the turn')
      .on('click', TurnSubagentsMessage.PressedCopy({ id: row.id }))
      .children('Copy failure details')
  // A notrecode child that cannot be retried says what to do instead, with no button that does nothing.
  return h.p.class(styles.reason).attr('data-part', 'retry-reason').children(row.retryBlockedBy)
})

/** A labelled part of an opened row (Asked, Steps, Why it failed): small and muted, so the words under it lead. */
const partLabel = (h: Html.H<typeof TurnSubagentsMessage.Type>, label: string) => h.p.class(styles.partLabel).children(label)

/** A CLI subagent's transcript in its opened row, newest step last (the list is drawn reversed so it stays scrolled there). */
const stepsView = Def.fragment((h, row: TurnChild) =>
  h.ol
    .class(styles.steps)
    .attr('data-part', 'steps')
    .attr('aria-label', `${row.name}'s steps`)
    .children(
      ...row.steps.toReversed().map((step, index) =>
        h.li
          .key(`${row.steps.length - index}`)
          .class(styles.step)
          .attr('data-kind', step.kind)
          .attr('data-state', step.state)
          .children(
            step.kind === 'text'
              ? h.span.attr('aria-hidden', 'true')
              : step.state === 'running'
                ? h.span.class(styles.stepRunning).attr('aria-hidden', 'true')
                : h.span
                    .class(
                      classes(
                        step.state === 'failed' ? iconMasks.alert : iconMasks.circleCheck,
                        styles.stepGlyph,
                        step.state === 'failed' ? styles.failed : styles.finished,
                      ),
                    )
                    .attr('aria-hidden', 'true'),
            h.span
              .class(step.kind === 'text' ? styles.stepText : styles.stepTool)
              .attr('data-tip', step.kind === 'tool' ? step.text : undefined)
              .attr('data-tip-when', step.kind === 'tool' ? 'cut' : undefined)
              .children(step.text),
          ),
      ),
    ),
)

/** The model it runs on, as the model picker names it: the maker's mark, then the name without its provider. */
const modelView = Def.fragment((h, row: TurnChild) =>
  h.span
    .class(styles.model)
    .attr('data-part', 'model')
    .children(
      ...(row.model === null
        ? []
        : [
            providerIcon(h, { agent: '', provider: row.model.split('/')[0] ?? '', model: row.model }),
            h.span.class(styles.modelName).children(row.model.split('/').at(-1) ?? row.model),
          ]),
      // The login its turn ran as, after the model (owner 2026-12-12): which subscription pays for it.
      ...(row.account === undefined ? [] : [h.span.class(styles.modelName).attr('data-part', 'account').children(`· ${row.account}`)]),
    ),
)

/** How many running subagents a folded header names before "+N". */
const previewed = 3

/** A folded header's running subagents: model mark, model and the time since its last step each, the rest counted. */
const runningPreview = Def.fragment((h, model: Model) => {
  const running = turnOwn(model.rows).filter(row => shownOf(row) === 'running')
  if (running.length === 0) return null
  const rest = running.length - previewed
  return h.span
    .class(classes(styles.preview, truncate))
    .attr('data-part', 'preview')
    .children(
      ...running.slice(0, previewed).map(row => {
        const at = SubagentLabels.lastStep(row)
        return h.span
          .key(row.id)
          .class(styles.previewItem)
          .attr('data-preview', row.id)
          .attr('data-tip', SubagentLabels.liveTimes(row, model.now).whole)
          .children(
            row.model !== null && providerIcon(h, { agent: '', provider: '', model: row.model }),
            row.model !== null && h.span.class(styles.modelName).children(SubagentLabels.shortModel(row.model)),
            at !== null && h.span.class(styles.time).children(TextKit.age({ now: model.now, at, style: 'row' })),
          )
      }),
      rest > 0 && h.span.attr('data-part', 'preview-more').children(`+${String(rest)}`),
    )
})

/** An opened row's detail: its whole task, its steps, its closing message and its actions. */
const bodyView = Def.fragment((h, model: Model, row: TurnChild, childCount: number) => {
  const goLabel = row.threadId === null ? 'Show its call' : 'Open in a tab'
  return h.div
    .attr('id', `turn-subagent-body-${row.id}`)
    .class(styles.body)
    .attr('data-part', 'body')
    .attr('data-state', shownOf(row))
    .attr('data-depth', String(row.depth))
    .children(
      // What it was asked, then how far it got, then how it ended (Temporal's input, GitHub Actions' steps, the error
      // last), each under its own quiet label, so a failure reads in order without guessing.
      partLabel(h, 'Asked'),
      h.p.class(styles.task).attr('data-part', 'task').children(row.task),
      row.finishedAt === null &&
        h.div
          .class(styles.times)
          .attr('data-part', 'times')
          .children(partLabel(h, 'Time'), h.span.children(SubagentLabels.liveTimes(row, model.now).whole)),
      // A CLI subagent has no thread to open: its steps read here, followed live while it runs.
      row.steps.length !== 0 && partLabel(h, `Steps · ${String(row.steps.length)}`),
      row.steps.length !== 0 && stepsView(h, row),
      // The whole closing message, nothing cut: the row above only had room for its first line. A one-line answer the
      // outcome line already reads whole is not said twice, and a running one whose work reads above (its steps, or its
      // own subagents' rows) needs no word that it runs.
      ...(closingOf(row) === row.result || ((row.steps.length > 0 || childCount > 0) && row.state === 'running' && row.detail === null)
        ? []
        : [
            partLabel(h, row.state === 'failed' ? 'Why it failed' : row.state === 'running' ? 'Latest' : 'Answer'),
            h.p.class(styles.text).attr('data-part', 'detail').children(closingOf(row)),
          ]),
      !(row.source === 'cli' && row.state !== 'failed') &&
        h.div.class(styles.actions).children(
          shownOf(row) === 'failed' && retryView(h, model, row),
          shownOf(row) === 'redone' &&
            h.button
              .attr('type', 'button')
              .class(classes(styles.open, styles.primary))
              .attr('data-part', 'redo')
              .on('click', TurnSubagentsMessage.PressedRedo({ id: row.id }))
              .children('Open the redo', h.span.class(classes(stackIcons.external, styles.openIcon)).attr('aria-hidden', 'true')),
          // A delegation's thread opens beside its Stop and Retry; a CLI's call is the row's own ↗ alone.
          row.source !== 'cli' &&
            h.button
              .attr('type', 'button')
              .class(styles.open)
              .attr('data-part', 'open')
              .on('click', TurnSubagentsMessage.Pressed({ id: row.id }))
              .children(goLabel, h.span.class(classes(stackIcons.external, styles.openIcon)).attr('aria-hidden', 'true')),
          // A notrecode child that still works can be stopped here; a CLI's own subagent belongs to its CLI.
          row.state === 'running' &&
            row.source === 'notrecode' &&
            h.button
              .attr('type', 'button')
              .class(styles.open)
              .attr('data-part', 'stop')
              .disabled(model.stopping.includes(row.id))
              .on('click', TurnSubagentsMessage.PressedStop({ id: row.id }))
              .children('Stop subagent'),
        ),
    )
})

/** What a group's heading adds to its word and count. A wait that ends by itself says so (the thread list's words): it is not a stuck subagent. */
const headingNote = (group: { readonly state: Shown; readonly rows: ReadonlyArray<TurnChild> }): string =>
  group.state === 'waiting' && group.rows.every(row => row.resumesItself === true)
    ? ` · ${group.rows.length === 1 ? 'resumes by itself' : 'resume by themselves'}`
    : ''

/** A row's element type, named because a row draws its own subagents with itself. */
type RowItem = Html.Element<typeof TurnSubagentsMessage.Type, never, Html.EventsOf<'li'>, HTMLLIElement, 'li'>

const rowView = Def.fragment((h, model: Model, row: TurnChild, place: 'alone' | 'under-heading'): RowItem => {
  const outcome = outcomeOf(row)
  // Its group's heading already says Waiting; a watched command keeps its "Waiting for:", its note alone reads as done.
  const words = place === 'under-heading' && row.waitDetail === undefined ? (row.waitingOn ?? outcome) : outcome
  const live = row.finishedAt === null ? SubagentLabels.liveTimes(row, model.now) : null
  const duration = live === null ? SubagentLabels.elapsed(row, model.now) : live.whole
  const key = childKey(row)
  const open = model.open.includes(key)
  const bodyId = `turn-subagent-body-${row.id}`
  const goLabel = row.threadId === null ? 'Show its call' : 'Open in a tab'
  const children = childrenOf(model.rows, row.id)
  const nested = children.length === 0 ? null : TextKit.plural({ count: children.length, one: 'subagent' })
  return h.li.key(key).children(
    h.div
      .class(styles.line)
      .attr('data-state', shownOf(row))
      .attr('data-depth', String(row.depth))
      .children(
        h.button
          .attr('type', 'button')
          .class(styles.row)
          .attr('data-turn-subagent', row.id)
          .attr('data-state', shownOf(row))
          .attr('data-source', row.source)
          .attr('data-live', live === null ? undefined : '')
          .attr('data-depth', String(row.depth))
          .attr('aria-expanded', open ? 'true' : 'false')
          .attr('aria-controls', bodyId)
          .attr('aria-label', [`${row.name}: ${row.task}`, outcome, nested, duration].filter(part => part !== null && part !== '').join(', '))
          .on('click', TurnSubagentsMessage.RowToggled({ key }))
          .children(
            glyphOf(h, row),
            h.span
              .class(styles.heading)
              .attr('data-part', 'heading')
              .children(
                h.span.class(classes(styles.name, truncate)).attr('data-part', 'name').children(row.name),
                nested !== null && h.span.class(styles.nested).attr('data-part', 'nested').children(nested),
                h.span
                  .class(styles.outcome)
                  .attr('data-part', 'outcome')
                  .attr('data-state', shownOf(row))
                  .attr('data-tip', outcome)
                  .attr('data-tip-when', 'cut')
                  .children(words),
              ),
            modelView(h, row),
            h.span
              .class(styles.time)
              .attr('data-part', 'duration')
              .children(...(live === null ? [duration] : [h.span.class(styles.timeLead).children(live.lead), live.last])),
            h.span
              .class(iconMasks.chevronDown)
              .attr('data-part', 'chevron')
              .attr('data-tone', nestedFailed(model.rows, row.id) ? 'danger' : undefined)
              .attr('aria-hidden', 'true'),
          ),
        h.button
          .attr('type', 'button')
          .class(styles.go)
          .attr('data-part', 'go')
          .attr('data-turn-subagent-go', row.id)
          .attr('aria-label', `${goLabel}: ${row.name}`)
          .attr('data-tip', goLabel)
          .on('click', TurnSubagentsMessage.Pressed({ id: row.id }))
          .children(h.span.class(classes(row.threadId === null ? iconMasks.target : stackIcons.external, styles.openIcon)).attr('aria-hidden', 'true')),
        // The delegation that redid it: an arrow on to it, beside its own ↗.
        row.redoneBy !== undefined &&
          shownOf(row) === 'redone' &&
          h.button
            .attr('type', 'button')
            .class(styles.go)
            .attr('data-part', 'redo')
            .attr('data-turn-subagent-redo', row.id)
            .attr('aria-label', `Open the redo: ${row.name}`)
            .attr('data-tip', 'Open the redo')
            .on('click', TurnSubagentsMessage.PressedRedo({ id: row.id }))
            .children(h.span.class(classes(iconMasks.arrowRight, styles.openIcon)).attr('aria-hidden', 'true')),
        // The call that started it, in this thread (the ↗ opens its own thread instead): a target, not a second arrow.
        row.threadId !== null &&
          row.callId !== null &&
          h.button
            .attr('type', 'button')
            .class(styles.go)
            .attr('data-part', 'call')
            .attr('data-turn-subagent-call', row.id)
            .attr('aria-label', `Show the call that started it: ${row.name}`)
            .attr('data-tip', 'Show the call that started it')
            .on('click', TurnSubagentsMessage.PressedCall({ id: row.id }))
            .children(h.span.class(classes(iconMasks.target, styles.openIcon)).attr('aria-hidden', 'true')),
      ),
    // Its own subagents right under it, one level in (GitHub's sub-issues), then its own detail, both on one guide.
    !open
      ? h.div.attr('id', bodyId).attr('hidden', '')
      : children.length === 0
        ? bodyView(h, model, row, 0)
        : h.div
            .class(styles.nest)
            .attr('data-part', 'nest')
            .attr('data-depth', String(row.depth))
            .children(
              h.ul
                .class(styles.list)
                .attr('data-part', 'children')
                .attr('aria-label', `${row.name}'s subagents`)
                .children(...children.map(child => rowView(h, model, child, 'alone'))),
              bodyView(h, model, row, children.length),
            ),
  )
})

/** The thread's row above the composer: the fold, the word and the parts every row of the stack draws, on one line. */
const dockedHead = Def.fragment((h, model: Model, listId: string) =>
  h.div
    .class(stackRow.line)
    .attr('data-row-fold', '')
    .children(
      h.button
        .attr('type', 'button')
        .class(classes(stackRow.toggle, styles.dockedToggle))
        .attr('data-part', 'summary')
        .attr('aria-expanded', model.folded ? 'false' : 'true')
        .attr('aria-controls', listId)
        .attr('aria-label', TurnSubagentRows.summary(model.rows))
        .on('click', TurnSubagentsMessage.Toggled())
        .children(h.span.class(stackIcons.chevron).attr('data-part', 'chevron').attr('aria-hidden', 'true')),
      h.span.class(stackRow.word).attr('data-banner-title', '').children('Subagents'),
      h.span
        .class(classes(styles.dockedCounts, truncate))
        .attr('data-part', 'count')
        .children(
          countsOf(model.rows)
            .map(count => count.text)
            .join(' · '),
        ),
      model.folded && runningPreview(h, model),
    ),
)

/** One state is already named by the header's counts: the rows alone. Several: a heading over each group. */
const listView = Def.fragment((h, model: Model, listId: string) => {
  const groups = groupsOf(model.rows)
  const list = model.docked ? styles.list : classes(styles.list, styles.scroller)
  if (groups.length < 2)
    return h.ul
      .attr('id', listId)
      .class(list)
      .children(...turnOwn(model.rows).map(row => rowView(h, model, row, 'alone')))
  return h.ul
    .attr('id', listId)
    .class(classes(list, styles.groups))
    .children(
      ...groups.map(group => {
        const open = model.groupFolds[group.state] ?? true
        // A folded group holding a failure says so in its count, and stays folded: a read never moves its rows.
        const failed = !open && group.rows.some(row => shownOf(row) === 'failed' || nestedFailed(model.rows, row.id))
        return h.li
          .key(group.state)
          .attr('data-part', 'group')
          .attr('data-state', group.state)
          .children(
            h.h3
              .class(classes(groupHeading.head, groupHeading.padded, styles.groupHeading))
              .attr('data-state', group.state)
              .children(
                groupHeadingToggle(h, {
                  listId,
                  group: group.state,
                  label: groupWord[group.state],
                  count: group.rows.length,
                  open,
                  failed,
                  note: headingNote(group),
                  onToggle: TurnSubagentsMessage.ToggledGroup({ state: group.state }),
                }),
              ),
            open &&
              h.ul
                .class(classes(styles.list, styles.groupRows, groupHeading.rows))
                .attr('aria-labelledby', `${listId}-${group.state}`)
                .children(...group.rows.map(row => rowView(h, model, row, 'under-heading'))),
          )
      }),
    )
})

export const TurnSubagentsNoDeps = Def.make({
  init: $ =>
    $.set({
      rows: [],
      now: 0,
      error: '',
      trouble: 'none',
      threadId: '',
      runId: '',
      panel: '',
      docked: false,
      folded: true,
      groupFolds: {},
      open: [],
      stopping: [],
      retrying: [],
      asked: 0,
    }).run(RecallTurnSubagents.make()),
  update: {
    Loaded: ($, { threadId, runId, rows, now, docked, panel }) =>
      $.set(placed($.model, { ...$.model, threadId, runId, rows, docked, panel, now: Math.max($.model.now, now), error: '' })),
    // A read that answered first is newer than anything recalled.
    Recalled: ($, { threadId, runId, rows, now, docked, panel }) =>
      $.model.threadId === '' ? $.set(placed($.model, { ...$.model, threadId, runId, rows, now, docked, panel })) : $,
    Missed: $ => $,
    TroubleChanged: ($, { state }) => (state === 'none' ? $.evolve({ trouble: state }) : $.evolve({ trouble: state, docked: true })),
    AskedAgain: $ => ($.model.trouble === 'waits' ? $.run(ReadSubagentsAgain.make()) : $),
    Ticked: ($, { now }) => $.evolve({ now }),
    Toggled: $ => {
      const folded = !$.model.folded
      StripFold.press('subagents', placesOf($.model), !folded)
      return $.evolve({ folded })
    },
    Opened: $ => ($.model.folded ? $.evolve({ folded: false }) : $),
    ToggledGroup: ($, { state }) => {
      const open = !($.model.groupFolds[state] ?? true)
      StripFold.pressGroup('subagents', placesOf($.model), state, open)
      return $.evolve({ groupFolds: { ...$.model.groupFolds, [state]: open } })
    },
    RowToggled: ($, { key }) => {
      const open = $.model.open.includes(key) ? $.model.open.filter(each => each !== key) : [...$.model.open, key]
      StripFold.keepRows('subagents', placesOf($.model), open)
      return $.evolve({ open })
    },
    PressedStop: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined || $.model.stopping.includes(id)) return $
      return $.evolve({ stopping: [...$.model.stopping, id], error: '' }).run(AskStopTurnSubagent.make({ id, name: row.name }))
    },
    ConfirmedStop: ($, { id }) => $.run(StopTurnSubagent.make({ id })),
    Kept: ($, { id }) => $.evolve({ stopping: $.model.stopping.filter(each => each !== id) }),
    Stopped: $ => $.evolve({ asked: $.model.asked + 1 }),
    StopFailed: ($, { id, message }) => $.evolve({ error: message, stopping: $.model.stopping.filter(each => each !== id) }),
    PressedRetry: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined || row.state !== 'failed' || row.retryBlockedBy !== null || $.model.retrying.includes(id)) return $
      return $.evolve({ retrying: [...$.model.retrying, id], error: '' }).run(RetryTurnSubagent.make({ id }))
    },
    Retried: ($, { id }) => $.evolve({ asked: $.model.asked + 1, retrying: $.model.retrying.filter(each => each !== id) }),
    RetryFailed: ($, { id, message }) => $.evolve({ error: message, retrying: $.model.retrying.filter(each => each !== id) }),
    PressedCopy: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      return row === undefined ? $ : $.run(CopyFailure.make({ text: failureDetails(row) }))
    },
    Copied: ($, { ok }) => {
      toasts.show({ message: ok ? 'Copied the failure details.' : 'The failure details could not be copied.' })
      return $
    },
    Pressed: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined) return $
      // Its thread in a tab, or the one already open on it (owner 2026-12-14): as any other thread opens.
      const panel = SubagentLabels.panelOf(row)
      if (panel !== null) return $.emit(IslandEvents.OpenPanel(panel))
      // A row with no thread of its own: the thread opens the call, and the closed fold that holds it, then scrolls to it.
      if (row.callId === null) return $
      return $.emit(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: row.callId } }))
    },
    PressedRedo: ($, { id }) => {
      const redo = $.model.rows.find(each => each.id === id)?.redoneBy
      return redo === undefined ? $ : $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: redo.threadId } }))
    },
    PressedCall: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined || row.callId === null) return $
      return $.emit(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: row.callId } }))
    },
  },
  subscriptions: ({ model }) => [
    Subscription.make('rows', [model.asked] as const, () => liveRows),
    // Only the row above the composer tells a trouble; an instance that knows it is a footer stops listening.
    model.threadId === '' || model.docked ? Subscription.make('trouble', troubles) : false,
    model.docked && model.threadId !== ''
      ? Subscription.make('asked', [model.panel, model.threadId] as const, () =>
          StripFold.asked('subagents').pipe(
            Stream.filter(place => place.panel === model.panel && place.thread === model.threadId),
            Stream.map(() => TurnSubagentsMessage.Opened()),
          ),
        )
      : false,
    isRunning(model.rows) ? Subscription.make('tick', ticks) : false,
  ],
  view: (h, model) => {
    if (model.rows.length === 0 && model.error === '' && model.trouble === 'none')
      return h.div.attr('data-turn-subagents', String(model.rows.length)).attr('hidden', '')
    const folded = model.folded
    const listId = `turn-subagents-${model.rows[0]?.id ?? 'none'}`
    return h.div
      .class(model.docked ? classes(stackCard, stackBanner.card) : styles.card)
      .attr('data-turn-subagents', String(model.rows.length))
      .attr('data-turn-subagents-run', model.runId === '' ? undefined : model.runId)
      .children(
        model.rows.length !== 0 && model.docked && dockedHead(h, model, listId),
        model.rows.length !== 0 &&
          !model.docked &&
          h.button
            .attr('type', 'button')
            .class(styles.head)
            .attr('data-part', 'summary')
            .attr('aria-expanded', folded ? 'false' : 'true')
            .attr('aria-controls', listId)
            .attr('aria-label', TurnSubagentRows.summary(model.rows))
            .on('click', TurnSubagentsMessage.Toggled())
            .children(
              h.span.class(stackIcons.chevron).attr('data-part', 'chevron').attr('aria-hidden', 'true'),
              h.span
                .class(styles.total)
                .attr('data-part', 'count')
                .children(TextKit.plural({ count: turnOwn(model.rows).length, one: 'subagent' })),
              h.span
                .class(classes(styles.counts, truncate))
                .children(...countsOf(model.rows).map(count => h.span.key(count.state).attr('data-state', count.state).children(count.text))),
              // Folded, the running ones still read (owner 2026-12-13): the first few, each with its model and the time since its last step, then +N.
              folded && runningPreview(h, model),
              // One row shows its own time: the header says it only for several.
              !folded &&
                !(turnOwn(model.rows).length < 2) &&
                h.span.class(styles.elapsed).attr('data-part', 'elapsed').children(TurnSubagentRows.total(model.rows, model.now)),
            ),
        folded ? h.ul.attr('id', listId).attr('hidden', '') : listView(h, model, listId),
        model.trouble !== 'none' &&
          h.div.class(stackBanner.row).children(staleLine(h, { what: 'Subagents', state: model.trouble, onRetry: TurnSubagentsMessage.AskedAgain() })),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

/** Each footer reads its own turn from its slot's params (`local`): a shared layer would read the first footer's. */
export const TurnSubagents = TurnSubagentsNoDeps.pipe(
  Component.provide(
    [
      RecallTurnSubagents.layer,
      StopTurnSubagent.layer,
      RetryTurnSubagent.layer,
      ReadSubagentsAgain.layer,
      CopyFailure.layer,
      AskStopTurnSubagent.layer.pipe(Layer.provide(PageDialog.layer)),
    ],
    { local: true },
  ),
)

export default { component: TurnSubagents, events: IslandEvents } satisfies IslandModule
