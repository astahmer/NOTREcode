import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { threadsList } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Layer, Schema } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import {
  BestOfBatch,
  BestOfComparison,
  BestOfDiscard,
  type BestOfEvidence,
  bestofCancel,
  bestofCompare,
  bestofDiscard,
  bestofGet,
  bestofList,
} from '../contracts.ts'
import { RunStates } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The Best-of panel (work order N2): one task fanned out to N attempts, side by side, so a person can pick one. The
 * batch list comes from `bestof.list`, opening one reads the batch (`bestof.get`) and its evidence
 * (`bestof.compare`): every candidate's run state, diffstat, check verdict and cost, then the deterministic ranking with
 * the reason behind each step.
 *
 * Nothing here decides: the ranking is evidence, and the actions that remove a workspace (keep one, discard the rest;
 * cancel a running fan-out) ask first and name what goes. Keeping hands the workspace to `landing.enqueue` — the
 * op the comparison note names — and never merges on its own.
 *
 * An Effect UI island (`effect-ui/island.ts`): it reads through the page's own connection, and the shell gives it a
 * palette row and a panel kind (`ui-metadata.ts`, loaded only when the panel first opens).
 */

/** How many recent threads the batch list looks in: `bestof.list` is per coordinator thread, so the panel asks each. */
const threadWindow = 12

export const BestOfMessage = UiSchema.TaggedEnum({
  Loaded: { batches: Schema.Array(BestOfBatch) },
  ClickedOpen: { batch: Schema.String },
  Opened: { batch: BestOfBatch, comparison: BestOfComparison },
  Closed: {},
  /** A person picked the attempt to keep: the confirm that names what goes opens, and nothing is removed yet. */
  ClickedKeep: { index: Schema.Int },
  /** The confirm was dismissed: nothing is removed. */
  ClickedAbort: {},
  ClickedDiscard: { batch: Schema.String, keep: Schema.Int },
  Discarded: { batch: Schema.String, discarded: Schema.Array(BestOfDiscard), kept: Schema.Array(Schema.Int) },
  ClickedCancel: {},
  ClickedRunOn: {},
  ClickedStop: { batch: Schema.String },
  Cancelled: { batch: BestOfBatch, cancelled: Schema.Array(Schema.String) },
  Failed: { message: Schema.String },
})

/** The batches of the recent threads, newest first: `bestof.list` names one coordinator thread, the panel lists them all. */
export class LoadBatches extends Command.Service<LoadBatches>()('best-of-island/LoadBatches', {
  args: {},
  success: BestOfMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const page = yield* client.invoke(threadsList, { limit: threadWindow })
          const perThread = yield* Effect.forEach(page.threads, thread => client.invoke(bestofList, { threadId: thread.id }), { concurrency: 4 })

          return BestOfMessage.Loaded({ batches: perThread.flat().toSorted((left, right) => right.createdAt - left.createdAt) })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => BestOfMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One batch: what it is (`bestof.get`), then every attempt's evidence side by side (`bestof.compare`). */
export class OpenBatch extends Command.Service<OpenBatch>()('best-of-island/OpenBatch', {
  args: { batch: Schema.String },
  success: BestOfMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ batch }: { readonly batch: string }) =>
        Effect.gen(function* () {
          const opened = yield* client.invoke(bestofGet, { batch })
          const comparison = yield* client.invoke(bestofCompare, { batch: opened.id })

          return BestOfMessage.Opened({ batch: opened, comparison })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => BestOfMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * Keep this one: `bestof.discard` keeps the picked attempt's workspace and removes every other, one by one, without
 * `force` — a workspace still holding an unkept change is refused with the recovery, and that refusal is drawn as it
 * came. Landing the kept attempt is `landing.enqueue`, the step the comparison's own note names: this panel does
 * not merge, so the person runs it knowing what it lands.
 */
/**
 * Discarding the other attempts and cancelling the running ones are a person's decisions, asked in the page dialog with
 * what goes: a yes is the island's own `ClickedDiscard` or `ClickedStop`, a no keeps everything.
 */
export class AskBestOf extends Command.Service<AskBestOf>()('best-of-island/AskBestOf', {
  args: {
    kind: Schema.Literals(['discard', 'cancel']),
    batch: Schema.String,
    keep: Schema.Int,
    title: Schema.String,
    body: Schema.String,
    confirmLabel: Schema.String,
  },
  success: BestOfMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return (input: {
        readonly kind: 'discard' | 'cancel'
        readonly batch: string
        readonly keep: number
        readonly title: string
        readonly body: string
        readonly confirmLabel: string
      }) =>
        askPerson<typeof BestOfMessage.Type>(dialogs, {
          plugin: 'best-of',
          title: input.title,
          body: input.body,
          confirmLabel: input.confirmLabel,
          tone: 'danger',
          yes:
            input.kind === 'discard'
              ? BestOfMessage.ClickedDiscard({ batch: input.batch, keep: input.keep })
              : BestOfMessage.ClickedStop({ batch: input.batch }),
          no: input.kind === 'discard' ? BestOfMessage.ClickedAbort() : BestOfMessage.ClickedRunOn(),
          busy: message => BestOfMessage.Failed({ message }),
        })
    }),
  )
}

export class KeepOthers extends Command.Service<KeepOthers>()('best-of-island/KeepOthers', {
  args: { batch: Schema.String, keep: Schema.Int },
  success: BestOfMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ batch, keep }: { readonly batch: string; readonly keep: number }) =>
        client.invoke(bestofDiscard, { batch, keep: [keep], confirm: true }).pipe(
          Effect.match({
            onSuccess: answer => BestOfMessage.Discarded({ batch: answer.batch, discarded: answer.discarded, kept: answer.kept }),
            onFailure: error => BestOfMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Cancel: every running attempt of the batch stops (`bestof.cancel`); the threads, runs and workspaces stay. */
export class CancelBatch extends Command.Service<CancelBatch>()('best-of-island/CancelBatch', {
  args: { batch: Schema.String },
  success: BestOfMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ batch }: { readonly batch: string }) =>
        client.invoke(bestofCancel, { batch }).pipe(
          Effect.match({
            onSuccess: answer => BestOfMessage.Cancelled({ batch: answer.batch, cancelled: answer.cancelled }),
            onFailure: error => BestOfMessage.Failed({ message: describeError(error) }),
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
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'xs', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  detail: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    padding: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
  }),
  // Side by side where the panel is wide, stacked where it is not: a phone shows one attempt under the other.
  candidates: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(14rem, 1fr))', gap: 1.25, minWidth: 0 }),
  candidate: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    padding: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    minWidth: 0,
  }),
  candidateHead: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }),
  candidateTitle: css.class({ fontWeight: 'medium', fontSize: 'sm', overflowWrap: 'anywhere' }),
  line: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  ranking: css.class({ margin: 0, paddingInline: 1.5, display: 'flex', flexDirection: 'column', gap: 0.5 }),
  losers: css.class({ margin: 0, paddingInline: 1.5, display: 'flex', flexDirection: 'column', gap: 0.5, listStyle: 'disc' }),
  warning: css.class({ color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
  workspace: css.class({ margin: 0, color: 'fg-muted', fontSize: '2xs', fontFamily: 'mono', overflowWrap: 'anywhere' }),
}

const BestOfModel = Schema.Struct({
  batches: Schema.Array(BestOfBatch),
  /** The batch whose detail is drawn; `''` when none is open. */
  openId: Schema.String,
  opened: Schema.NullOr(BestOfBatch),
  comparison: Schema.NullOr(BestOfComparison),
  /** The attempt a person picked to keep; `null` until they pick one, so no attempt is ever pre-selected. */
  pick: Schema.NullOr(Schema.Int),
  /** The discard confirm is open: the person sees what goes before anything is removed. */
  confirming: Schema.Boolean,
  /** The cancel confirm is open. */
  cancelling: Schema.Boolean,
  /** What `bestof.discard` answered per attempt: removed, or the refusal with its recovery. */
  discarded: Schema.Array(BestOfDiscard),
  busy: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
})

type BestOfModel = typeof BestOfModel.Type

/** `2026-11-29 09:04` in UTC: the same moment in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** What the list says under a batch's task: how many attempts, the revision they shared, and when it started. */
const batchFacts = (batch: BestOfBatch): string => {
  const parts: Array<string> = [
    TextKit.plural({ count: batch.candidates.length, one: 'attempt' }),
    `base ${batch.base === null ? 'shared' : batch.base.slice(0, 8)}`,
    moment(batch.createdAt),
  ]
  if (batch.cancelledAt !== null) parts.push('stopped')
  return parts.join(' · ')
}

/** One attempt's patch, as a person compares it: how many files, and the lines each side gained or lost. */
const diffstatLine = (evidence: BestOfEvidence): string => {
  const diffstat = evidence.diffstat
  if (diffstat === null) return 'no diffstat yet'
  const files = TextKit.plural({ count: diffstat.files.length, one: 'file' })
  return `${files} +${diffstat.added}/-${diffstat.removed}${diffstat.truncated ? ' (patch cut)' : ''}`
}

/** What the project's own checks said, or that nobody ran them. */
const checksLine = (evidence: BestOfEvidence): string => {
  const checks = evidence.checks
  if (checks === null) return 'checks not run'
  return checks.done ? `checks passed · ${checks.freshness}` : `checks not passing: ${checks.reason}`
}

/** What the attempt cost, or that nothing recorded it. */
const usageLine = (evidence: BestOfEvidence): string => {
  const usage = evidence.usage
  if (usage === null) return 'no usage recorded'
  const cost = `$${(usage.costMicros / 1_000_000).toFixed(2)}`
  const estimated = usage.estimatedCalls === 0 ? '' : ` (${usage.estimatedCalls} estimated)`
  return `${TextKit.plural({ count: usage.calls, one: 'call' })} · ${cost}${estimated} · ${usage.inputTokens} in / ${usage.outputTokens} out`
}

/** How the attempt's run ended, in the run's own words. */
const stateLine = (evidence: BestOfEvidence): string => (evidence.reason === null ? `run ${evidence.state}` : `run ${evidence.state}: ${evidence.reason}`)

/** The states nothing drives any more: an attempt in one of them is not what cancelling would stop. */

/** What a candidate holds, for the confirm that lists what goes: its workspace, or the reason it has none. */
const holdsWhat = (evidence: BestOfEvidence): string => evidence.workspace ?? 'shared workspace: nothing of its own to remove'

/** The attempts a discard would remove when `keep` is the pick. */
const losersOf = (comparison: BestOfComparison, keep: number): ReadonlyArray<BestOfEvidence> =>
  comparison.candidates.filter(candidate => candidate.index !== keep)

/** The attempts a cancel would stop: the ones a run still drives. */
const runningOf = (comparison: BestOfComparison): ReadonlyArray<BestOfEvidence> =>
  comparison.candidates.filter(candidate => !RunStates.isTerminal(candidate.state))

const BestOfDef = Html.component({ name: 'BestOf', model: BestOfModel, message: BestOfMessage, events: IslandEvents })

/** One batch in the list: its task, the facts that tell two batches apart, and the way into its attempts. */
const batchView = BestOfDef.fragment((h, model: BestOfModel, batch: BestOfBatch) =>
  h.li
    .attr('data-batch', batch.id)
    .class(styles.row)
    .children(
      h.div
        .class(styles.head)
        .children(
          h.span.attr('data-batch-task', '').class(styles.title).children(batch.task),
          h.span.attr('data-batch-facts', '').class(styles.facts).children(batchFacts(batch)),
        ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BestOfMessage.ClickedOpen({ batch: batch.id }) })
          .attr('data-best-of-action', 'open')
          .class(buttonClasses.primarySm)
          .children(model.openId === batch.id ? 'Reopen' : 'Compare'),
      ),
    ),
)

/** One attempt's card: its label, how its run ended, what it changed, what the checks said and what it cost. */
const candidateView = BestOfDef.fragment((h, evidence: BestOfEvidence) =>
  h.article
    .attr('data-candidate', String(evidence.index))
    .class(styles.candidate)
    .children(
      h.div.class(styles.candidateHead).children(
        h.span
          .attr('data-candidate-label', '')
          .class(styles.candidateTitle)
          .children(`${evidence.index + 1}. ${evidence.label}`),
        h.span
          .attr('data-candidate-model', '')
          .class(styles.facts)
          .children(evidence.model ?? 'model not recorded'),
      ),
      h.p.attr('data-candidate-state', evidence.state).class(styles.line).children(stateLine(evidence)),
      h.p.attr('data-candidate-diffstat', '').class(styles.line).children(diffstatLine(evidence)),
      h.p.attr('data-candidate-checks', '').class(styles.line).children(checksLine(evidence)),
      h.p.attr('data-candidate-usage', '').class(styles.line).children(usageLine(evidence)),
      h.p
        .attr('data-candidate-workspace', '')
        .class(styles.workspace)
        .children(evidence.workspace ?? 'shared workspace: this attempt has none of its own'),
    ),
)

/** The comparison's ranking, best first, each step with the evidence that decided it. */
const rankingView = BestOfDef.fragment((h, comparison: BestOfComparison | null) => {
  if (comparison === null) return []
  return h.ol
    .attr('data-best-of-ranking', '')
    .class(styles.ranking)
    .children(
      ...comparison.ranking.map((entry, position) =>
        h.li
          .attr('data-ranking', String(entry.index))
          .class(styles.line)
          .children(`${position + 1}. candidate ${entry.index + 1}${entry.index === comparison.recommended ? ' (recommended)' : ''} — ${entry.why}`),
      ),
    )
})

/** What the discard answered, attempt by attempt: removed, or the refusal with its recovery, drawn as it came. */
const discardedView = BestOfDef.fragment((h, model: BestOfModel) =>
  model.discarded.length === 0
    ? []
    : h.ul
        .attr('data-best-of-discards', '')
        .class(styles.losers)
        .children(
          ...model.discarded.map(outcome =>
            h.li
              .attr('data-discard', String(outcome.index))
              .class(outcome.removed ? styles.line : styles.warning)
              .children(
                outcome.removed
                  ? `${outcome.index + 1}. workspace removed`
                  : `${outcome.index + 1}. kept: ${outcome.reason ?? 'the workspace could not be removed'}`,
              ),
          ),
        ),
)

/** The open batch, below the list: its task, every attempt side by side, and the way to close it again. */
const detailView = BestOfDef.fragment((h, model: BestOfModel) => {
  const opened = model.opened
  const comparison = model.comparison
  if (opened === null || comparison === null) return []
  return h.div
    .attr('data-best-of-detail', opened.id)
    .class(styles.detail)
    .children(
      h.div.class(styles.head).children(
        h.span.attr('data-detail-task', '').class(styles.title).children(opened.task),
        h.span
          .attr('data-detail-facts', '')
          .class(styles.facts)
          .children(`${opened.project} · ${batchFacts(opened)}`),
      ),
      h.div
        .attr('data-best-of-candidates', '')
        .class(styles.candidates)
        .children(...comparison.candidates.map(evidence => candidateView(h, evidence))),
      // The ranking is evidence, and the note says what it does not decide: nothing is merged here.
      rankingView(h, comparison),
      h.p.attr('data-best-of-note', '').class(panelClasses.note).children(comparison.note),
      // One button per attempt, so a person chooses; no attempt is picked for them.
      h.div
        .attr('data-best-of-keep', '')
        .class(styles.actions)
        .children(
          ...comparison.candidates.map(evidence =>
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BestOfMessage.ClickedKeep({ index: evidence.index }) })
              .attr('data-best-of-keep-one', String(evidence.index))
              .class(model.pick === evidence.index ? buttonClasses.secondarySm : buttonClasses.ghostSm)
              .children(model.pick === evidence.index ? `Keeping candidate ${evidence.index + 1}` : 'Keep this one'),
          ),
        ),
      h.p
        .attr('data-best-of-merge', '')
        .class(panelClasses.note)
        .children(
          'Keeping lands nothing by itself: it keeps that attempt’s workspace and removes the others. Land the change from that workspace, or from a terminal with notre landing enqueue <thread>.',
        ),
      discardedView(h, model),
      opened.cancelledAt !== null
        ? h.p
            .attr('data-best-of-cancelled', '')
            .class(styles.line)
            .children(`Stopped ${moment(opened.cancelledAt)}: nothing of this batch still runs.`)
        : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BestOfMessage.ClickedCancel() })
            .attr('data-best-of-action', 'cancel')
            .class(buttonClasses.ghostSm)
            .children('Stop this fan-out'),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: BestOfMessage.Closed() })
          .attr('data-best-of-action', 'close')
          .class(buttonClasses.ghostSm)
          .children('Close'),
      ),
    )
})

export const BestOfNoDeps = BestOfDef.make({
  init: $ =>
    $.set({
      batches: [],
      openId: '',
      opened: null,
      comparison: null,
      pick: null,
      confirming: false,
      cancelling: false,
      discarded: [],
      busy: false,
      notice: '',
      error: '',
    }).run(LoadBatches.make()),
  update: {
    Loaded: ($, { batches }) => $.evolve({ batches: [...batches], busy: false, error: '' }),
    ClickedOpen: ($, { batch }) => $.evolve({ busy: true, notice: '', error: '' }).run(OpenBatch.make({ batch })),
    Opened: ($, { batch, comparison }) =>
      $.evolve({
        busy: false,
        openId: batch.id,
        opened: batch,
        comparison,
        pick: null,
        confirming: false,
        cancelling: false,
        discarded: [],
        notice: '',
        error: '',
      }),
    Closed: $ => $.evolve({ openId: '', opened: null, comparison: null, pick: null, confirming: false, cancelling: false, discarded: [], notice: '' }),
    // Keeping one asks a person first, in the page dialog, naming every workspace that goes.
    ClickedKeep: ($, { index }) => {
      const { opened, comparison } = $.model
      if (opened === null || comparison === null) return $.evolve({})
      const losers = losersOf(comparison, index)
      return $.evolve({ pick: index, confirming: true, cancelling: false, notice: '', error: '' }).run(
        AskBestOf.make({
          kind: 'discard',
          batch: opened.id,
          keep: index,
          title: `Keep candidate ${index + 1} and remove the others?`,
          body:
            losers.length === 0
              ? 'Nothing else is removed.'
              : [
                  `${TextKit.plural({ count: losers.length, one: 'workspace' })} go, and cannot be recovered here:`,
                  ...losers.map(loser => `${loser.index + 1}. ${holdsWhat(loser)}`),
                ].join('\n'),
          confirmLabel: 'Discard the others',
        }),
      )
    },
    ClickedAbort: $ => $.evolve({ confirming: false }),
    // The confirm is the only path to the operation: nothing is discarded until the person read what goes.
    ClickedDiscard: ($, { batch, keep }) => $.evolve({ busy: true, error: '', notice: '' }).run(KeepOthers.make({ batch, keep })),
    Discarded: ($, { discarded, kept }) => {
      const removed = discarded.filter(outcome => outcome.removed).length
      const refused = discarded.length - removed
      return $.evolve({
        busy: false,
        confirming: false,
        pick: null,
        discarded: [...discarded],
        notice:
          kept.length === 0
            ? 'Nothing was kept.'
            : `Kept candidate ${kept.map(index => index + 1).join(', ')}: ${TextKit.plural({ count: removed, one: 'workspace' })} removed${refused === 0 ? '' : `, ${refused} refused (see below)`}. Land the kept attempt from a terminal with notre landing enqueue <thread>.`,
      })
    },
    ClickedCancel: $ => {
      const { opened, comparison } = $.model
      if (opened === null || comparison === null) return $.evolve({})
      const running = runningOf(comparison)
      return $.evolve({ cancelling: true, confirming: false, notice: '', error: '' }).run(
        AskBestOf.make({
          kind: 'cancel',
          batch: opened.id,
          keep: 0,
          title: `Stop ${TextKit.plural({ count: running.length, one: 'attempt' })}?`,
          body: [
            'They stop now; their threads, runs and workspaces stay as evidence:',
            ...running.map(attempt => `${attempt.index + 1}. ${attempt.threadId}`),
          ].join('\n'),
          confirmLabel: 'Stop the attempts',
        }),
      )
    },
    ClickedRunOn: $ => $.evolve({ cancelling: false }),
    ClickedStop: ($, { batch }) => $.evolve({ busy: true, error: '', notice: '' }).run(CancelBatch.make({ batch })),
    Cancelled: ($, { batch, cancelled }) =>
      $.evolve({
        busy: false,
        cancelling: false,
        notice: `Stopped ${TextKit.plural({ count: cancelled.length, one: 'attempt' })}: their threads and workspaces stay as evidence.`,
        opened: batch,
        batches: $.model.batches.map(row => (row.id === batch.id ? batch : row)),
      }),
    Failed: ($, { message }) => $.evolve({ busy: false, confirming: false, cancelling: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'best-of-panel')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Best of',
          count: model.error === '' && model.batches.length > 0 ? model.batches.length : undefined,
          subtitle: 'One task run in several workspaces at once, then compared so you keep the best.',
        }),
        model.error === '' ? h.p.attr('id', 'best-of-error') : PanelParts.error(h, { message: model.error, id: 'best-of-error' }),
        model.notice === '' ? [] : h.p.attr('id', 'best-of-notice').attr('role', 'status').class(panelClasses.note).children(model.notice),
        model.batches.length === 0
          ? // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
            model.error === ''
            ? h.div.attr('id', 'best-of-empty').children(
                PanelParts.empty(h, {
                  icon: iconMasks.columns,
                  title: 'No fan-out yet',
                  text: 'Run one task in several workspaces from a terminal with notre best-of start, or ask the agent to, and the batch lands here.',
                }),
              )
            : []
          : h.ul
              .attr('id', 'best-of-list')
              .class(panelClasses.list)
              .children(...model.batches.map(batch => batchView(h, model, batch))),
        detailView(h, model),
      ),
})

/** Best of on Effect UI: every read goes through the page's own connection. */
export const BestOf = BestOfNoDeps.pipe(
  Component.provide([LoadBatches.layer, OpenBatch.layer, KeepOthers.layer, CancelBatch.layer, AskBestOf.layer.pipe(Layer.provide(PageDialog.layer))]),
)

export const BestOfEvents = IslandEvents

export default { component: BestOf, events: BestOfEvents } satisfies IslandModule
