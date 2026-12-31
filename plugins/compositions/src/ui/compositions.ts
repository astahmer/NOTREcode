import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import {
  compositionsApprove,
  compositionsDiff,
  compositionsHistory,
  compositionsProposals,
  compositionsReject,
  compositionsRollback,
  DiffEntry,
  Proposal,
} from '../contracts.ts'

/**
 * The Compositions panel (`plans/work/plugin-ui.md` §7): COMPARISON's "operations are configurable by data" is
 * invisible in the web without it. It lists the proposals agents made (`compositions.proposals`), shows one with its
 * field diff and the operations it re-plans, lists the stored versions (`compositions.history`) with what restoring one
 * would change (`compositions.diff`), and lets a person approve a proposal (`compositions.approve`), reject one
 * (`compositions.reject`) or roll a version back (`compositions.rollback`, behind a confirmation).
 *
 * Approve, reject and rollback are a person's decisions (golden rule 12), so they are bound to a press and nothing else:
 * the island registers no page action for them, and `canDecide` is the participant this page's connection was
 * authenticated as — an agent's session sees the proposals and the diff and is told the one command that decides.
 *
 * An Effect UI island (`effect-ui/island.ts`): the shell gives it a palette row and a panel kind (`ui-metadata.ts`) and
 * loads this module only when the panel is first opened.
 */

/** Versions one read lists: the panel shows a working history, not every version an installation ever saved. */
const historyLimit = 50

/**
 * A stored version as `compositions.history` lists it. The operation's output schema stays the contract; this panel
 * needs the shape as a model schema, and the plugin's contracts do not export the row.
 */
const VersionRow = Schema.Struct({ version: Schema.Int, author: Schema.String, message: Schema.String, createdAt: Schema.Number, rules: Schema.Int })
type VersionRow = typeof VersionRow.Type

export const CompositionsMessage = UiSchema.TaggedEnum({
  Loaded: { proposals: Schema.Array(Proposal), canDecide: Schema.Boolean },
  LoadedHistory: { active: Schema.NullOr(Schema.Int), versions: Schema.Array(VersionRow) },
  LoadedDiff: { from: Schema.Int, to: Schema.Int, changes: Schema.Array(DiffEntry) },
  ClickedProposal: { id: Schema.String },
  ClickedApprove: { id: Schema.String },
  ClickedReject: { id: Schema.String },
  Approved: { id: Schema.String, version: Schema.Int },
  Rejected: { id: Schema.String },
  ClickedDiff: { version: Schema.Int },
  ClickedRollback: { version: Schema.Int },
  ClickedConfirmRollback: { version: Schema.Int },
  CancelledRollback: {},
  RolledBack: { version: Schema.Int, restored: Schema.Int },
  Failed: { message: Schema.String },
})

/**
 * `compositions.proposals`: every proposal, newest first, with the field diff it was reviewed with. The same read says
 * whether this session may decide one: the page's connection knows the participant its token was issued to.
 */
export class LoadProposals extends Command.Service<LoadProposals>()('compositions-island/LoadProposals', {
  args: {},
  success: CompositionsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(compositionsProposals, {}).pipe(
          Effect.match({
            onSuccess: answer => CompositionsMessage.Loaded({ proposals: answer.proposals, canDecide: client.participant.kind === 'human' }),
            onFailure: error => CompositionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `compositions.history`: the stored versions and which one is active. */
export class LoadHistory extends Command.Service<LoadHistory>()('compositions-island/LoadHistory', {
  args: {},
  success: CompositionsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(compositionsHistory, { limit: historyLimit }).pipe(
          Effect.match({
            onSuccess: answer => CompositionsMessage.LoadedHistory({ active: answer.active, versions: answer.versions }),
            onFailure: error => CompositionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `compositions.approve`: re-validated against the live registry, saved as a new version and applied as one generation. */
export class Approve extends Command.Service<Approve>()('compositions-island/Approve', {
  args: { id: Schema.String },
  success: CompositionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(compositionsApprove, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: answer => CompositionsMessage.Approved({ id, version: answer.version }),
            onFailure: error => CompositionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `compositions.reject`: the proposal is decided and nothing applies. */
export class Reject extends Command.Service<Reject>()('compositions-island/Reject', {
  args: { id: Schema.String },
  success: CompositionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(compositionsReject, { id }).pipe(
          Effect.match({
            onSuccess: () => CompositionsMessage.Rejected({ id }),
            onFailure: error => CompositionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `compositions.diff`: what restoring a version changes, read before a person decides to. */
export class ShowDiff extends Command.Service<ShowDiff>()('compositions-island/ShowDiff', {
  args: { from: Schema.Int, to: Schema.Int },
  success: CompositionsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ from, to }: { readonly from: number; readonly to: number }) =>
        client.invoke(compositionsDiff, { from, to }).pipe(
          Effect.match({
            onSuccess: answer => CompositionsMessage.LoadedDiff({ from: answer.from, to: answer.to, changes: answer.changes }),
            onFailure: error => CompositionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `compositions.rollback`: a stored version restored as a new one, applied as one generation. */
export class Rollback extends Command.Service<Rollback>()('compositions-island/Rollback', {
  args: { version: Schema.Int },
  success: CompositionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ version }: { readonly version: number }) =>
        client.invoke(compositionsRollback, { to: version, confirm: true }).pipe(
          Effect.match({
            onSuccess: answer => CompositionsMessage.RolledBack({ version: answer.version, restored: answer.restored }),
            onFailure: error => CompositionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  block: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.5,
    paddingInline: 2,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  reason: css.class({ margin: 0, fontSize: 'sm', overflowWrap: 'anywhere' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  changes: css.class({
    margin: 0,
    padding: 1.5,
    backgroundColor: 'bg-code',
    borderRadius: 'md',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    overflowWrap: 'anywhere',
  }),
  confirm: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
}

const CompositionsModel = Schema.Struct({
  proposalsReady: Schema.Boolean,
  historyReady: Schema.Boolean,
  proposals: Schema.Array(Proposal),
  /** Whether this session may decide a proposal: the participant the page's connection was authenticated as. */
  canDecide: Schema.Boolean,
  /** The proposal whose diff is open; `''` when none is. */
  openId: Schema.String,
  history: Schema.Struct({ active: Schema.NullOr(Schema.Int), versions: Schema.Array(VersionRow) }),
  /** The version diff `compositions.diff` answered, `null` before one is asked for. */
  diff: Schema.NullOr(Schema.Struct({ from: Schema.Int, to: Schema.Int, changes: Schema.Array(DiffEntry) })),
  /** The version a person is being asked to restore; `null` when nothing is awaiting confirmation. */
  confirmRollback: Schema.NullOr(Schema.Int),
  notice: Schema.String,
  error: Schema.String,
})

type CompositionsModel = typeof CompositionsModel.Type
type ProposalRow = typeof Proposal.Type
type Change = (typeof Proposal.Type)['diff'][number]

const CompositionsDef = Html.component({ name: 'Compositions', model: CompositionsModel, message: CompositionsMessage, events: IslandEvents })

/** `2026-11-29 14:15` in UTC: when a version was saved, the same in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** A field's value as the composition file writes it. */
const shown = (value: Change['before']): string => (value === undefined ? 'nothing' : JSON.stringify(value))

/** One field a change touches: the path, and what it was before and after. */
const changeView = CompositionsDef.fragment((h, change: Change) =>
  h.li.attr('data-diff-path', change.path).children(`${change.path}: ${shown(change.before)} → ${shown(change.after)}`),
)

/** The changes one diff or proposal carries, or why there are none. */
const changesView = CompositionsDef.fragment((h, id: string, changes: ReadonlyArray<Change>, empty: string) =>
  changes.length === 0
    ? h.p.attr('data-changes-empty', id).class(styles.note).children(empty)
    : h.ul
        .attr('data-changes', id)
        .class(styles.changes)
        .children(...changes.map(change => changeView(h, change))),
)

/** The decision controls, drawn only for a person: approve applies the proposal, reject writes nothing. */
const decideView = CompositionsDef.fragment((h, model: CompositionsModel, proposal: ProposalRow) =>
  model.canDecide
    ? h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: CompositionsMessage.ClickedApprove({ id: proposal.id }) })
          .attr('data-action', 'approve')
          .class(buttonClasses.primarySm)
          .children('Approve and apply'),
        Button(h, { props: { type: 'button' }, onPress: CompositionsMessage.ClickedReject({ id: proposal.id }) })
          .attr('data-action', 'reject')
          .class(buttonClasses.secondarySm)
          .children('Reject'),
      )
    : h.p
        .attr('data-decide-note', proposal.id)
        .class(styles.note)
        .children(`Only a person may decide this: this session acts as an agent. Run \`notre compositions approve ${proposal.id} --yes\` on the machine.`),
)

/** One proposal: its status and reason, its field diff and re-planned operations, and the decision when it is open. */
const proposalView = CompositionsDef.fragment((h, model: CompositionsModel, proposal: ProposalRow) =>
  h.li
    .key(proposal.id)
    .attr('data-proposal', proposal.id)
    .attr('data-proposal-status', proposal.status)
    .class(styles.row)
    .children(
      h.div.class(styles.head).children(
        Button(h, { props: { type: 'button' }, onPress: CompositionsMessage.ClickedProposal({ id: proposal.id }) })
          .attr('data-proposal-open', proposal.id)
          .attr('data-open', String(model.openId === proposal.id))
          .class(buttonClasses.ghost)
          .children(proposal.reason),
        h.span
          .attr('data-proposal-facts', proposal.id)
          .class(styles.facts)
          .children(`${proposal.status} · ${proposal.author} · ${moment(proposal.createdAt)} · ${String(proposal.diff.length)} change(s)`),
      ),
      model.openId === proposal.id
        ? h.div
            .attr('data-proposal-diff', proposal.id)
            .class(styles.block)
            .children(
              changesView(h, proposal.id, proposal.diff, 'It changes no field: applying it would change nothing.'),
              h.p
                .attr('data-proposal-operations', proposal.id)
                .class(styles.note)
                .children(
                  proposal.preview.length === 0 ? 'It re-plans no operation.' : `It re-plans ${proposal.preview.map(preview => preview.operation).join(', ')}.`,
                ),
              proposal.status === 'pending'
                ? decideView(h, model, proposal)
                : h.p
                    .class(styles.note)
                    .children(
                      proposal.appliedVersion === undefined
                        ? `Decided by ${proposal.decidedBy ?? 'someone'}.`
                        : `Decided by ${proposal.decidedBy ?? 'someone'}: applied as composition v${String(proposal.appliedVersion)}.`,
                    ),
            )
        : [],
    ),
)

/** One stored version: what it is, and the two things a person does with it. */
const versionView = CompositionsDef.fragment((h, model: CompositionsModel, row: VersionRow) =>
  h.li
    .key(String(row.version))
    .attr('data-version', String(row.version))
    .attr('data-version-active', String(model.history.active === row.version))
    .class(styles.row)
    .children(
      h.div.class(styles.head).children(
        h.span.class(styles.title).children(`v${String(row.version)}${model.history.active === row.version ? ' · active' : ''}`),
        h.span
          .attr('data-version-facts', String(row.version))
          .class(styles.facts)
          .children(`${row.author} · ${moment(row.createdAt)} · ${String(row.rules)} rule(s)`),
      ),
      h.p.class(styles.reason).children(row.message),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: CompositionsMessage.ClickedDiff({ version: row.version }) })
          .attr('data-version-action', 'diff')
          .class(buttonClasses.secondarySm)
          .children('What restoring it changes'),
        Button(h, {
          props: { type: 'button', disabled: model.history.active === row.version },
          onPress: CompositionsMessage.ClickedRollback({ version: row.version }),
        })
          .attr('data-version-action', 'rollback')
          .class(buttonClasses.danger)
          .children('Roll back'),
      ),
      model.diff !== null && model.diff.to === row.version
        ? h.div
            .attr('data-version-diff', String(row.version))
            .class(styles.block)
            .children(
              h.p.class(styles.note).children(`From v${String(model.diff.from)} to v${String(model.diff.to)}, nothing was written to draw this:`),
              changesView(h, String(row.version), model.diff.changes, 'No difference: the two compositions set the same rules, options and blocks.'),
            )
        : [],
      model.confirmRollback === row.version
        ? h.div
            .attr('data-confirm-rollback', String(row.version))
            .class(styles.confirm)
            .children(
              h.p
                .class(styles.note)
                .children(
                  `Restore v${String(row.version)} as a new version and apply it? It changes which code runs; history keeps every version, so v${String(model.history.active ?? 0)} stays readable and rollback undoes this.`,
                ),
              h.div.class(styles.actions).children(
                Button(h, { props: { type: 'button' }, onPress: CompositionsMessage.ClickedConfirmRollback({ version: row.version }) })
                  .attr('data-action', 'confirm-rollback')
                  .attr('data-rollback-to', String(row.version))
                  .class(buttonClasses.danger)
                  .children('Roll back now'),
                Button(h, { props: { type: 'button' }, onPress: CompositionsMessage.CancelledRollback() })
                  .attr('data-action', 'cancel-rollback')
                  .class(buttonClasses.secondarySm)
                  .children('Cancel'),
              ),
            )
        : [],
    ),
)

export const CompositionsNoDeps = CompositionsDef.make({
  init: $ =>
    $.set({
      proposalsReady: false,
      historyReady: false,
      proposals: [],
      canDecide: false,
      openId: '',
      history: { active: null, versions: [] },
      diff: null,
      confirmRollback: null,
      notice: '',
      error: '',
    }).run(LoadProposals.make(), LoadHistory.make()),
  update: {
    // The newest pending proposal is what a person came for, so it opens itself; a selection they made stays.
    Loaded: ($, { proposals, canDecide }) => {
      const known = proposals.some(proposal => proposal.id === $.model.openId)
      const openId = known ? $.model.openId : (proposals.find(proposal => proposal.status === 'pending')?.id ?? '')
      return $.evolve({ proposalsReady: true, proposals, canDecide, openId })
    },
    LoadedHistory: ($, { active, versions }) => $.evolve({ historyReady: true, history: { active, versions } }),
    LoadedDiff: ($, { from, to, changes }) => $.evolve({ diff: { from, to, changes }, error: '' }),
    ClickedProposal: ($, { id }) => $.evolve({ openId: id, error: '' }),
    ClickedApprove: ($, { id }) => $.evolve({ notice: '', error: '' }).run(Approve.make({ id })),
    ClickedReject: ($, { id }) => $.evolve({ notice: '', error: '' }).run(Reject.make({ id })),
    Approved: ($, { id, version }) =>
      $.evolve({ notice: `Approved ${id}: composition v${String(version)} is active.` }).run(LoadProposals.make(), LoadHistory.make()),
    Rejected: ($, { id }) => $.evolve({ notice: `Rejected ${id}: nothing was applied.` }).run(LoadProposals.make()),
    ClickedDiff: ($, { version }) => $.evolve({ error: '' }).run(ShowDiff.make({ from: $.model.history.active ?? 0, to: version })),
    ClickedRollback: ($, { version }) => $.evolve({ confirmRollback: version, diff: null, notice: '', error: '' }),
    ClickedConfirmRollback: ($, { version }) => $.evolve({ confirmRollback: null, notice: '', error: '' }).run(Rollback.make({ version })),
    CancelledRollback: $ => $.evolve({ confirmRollback: null }),
    RolledBack: ($, { version, restored }) =>
      $.evolve({ confirmRollback: null, diff: null, notice: `Restored v${String(restored)} as v${String(version)}.` }).run(
        LoadProposals.make(),
        LoadHistory.make(),
      ),
    Failed: ($, { message }) => $.evolve({ notice: '', error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'compositions-panel')
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, { title: 'Compositions', subtitle: 'Changes an agent proposes to how operations are composed, and every saved version.' }),
        model.error === '' ? h.p.attr('id', 'compositions-error') : PanelParts.error(h, { message: model.error, id: 'compositions-error' }),
        model.notice === '' ? [] : h.p.attr('id', 'compositions-notice').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        h.div
          .attr('data-compositions-proposals', '')
          .class(panelClasses.section)
          .children(
            h.h2.class(panelClasses.sectionTitle).children('Proposals'),
            h.p
              .class(panelClasses.sectionNote)
              .children('An agent proposes a change to how the pieces are composed; a person decides it. Proposals made from a terminal show here too.'),
            !model.proposalsReady
              ? model.error === ''
                ? PanelParts.loading(h, { label: 'Reading proposals', marker: 'data-compositions-loading' })
                : []
              : model.proposals.length === 0
                ? // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
                  model.error === ''
                  ? h.div.attr('id', 'compositions-proposals-empty').children(
                      PanelParts.empty(h, {
                        icon: panelIcons.list,
                        title: 'No proposal yet',
                        text: 'Ask the agent for a change to how the pieces are composed, or propose one from a terminal with notre compositions propose.',
                      }),
                    )
                  : []
                : h.ul
                    .attr('id', 'compositions-proposals')
                    .class(panelClasses.list)
                    .children(...model.proposals.map(proposal => proposalView(h, model, proposal))),
          ),
        h.div
          .attr('data-compositions-history', '')
          .class(panelClasses.section)
          .children(
            h.h2.class(panelClasses.sectionTitle).children('History'),
            h.p.class(panelClasses.sectionNote).children('Every saved version; restoring one appends a version, so nothing is lost.'),
            !model.historyReady
              ? model.error === ''
                ? PanelParts.loading(h, { label: 'Reading history', marker: 'data-history-loading' })
                : []
              : model.history.versions.length === 0
                ? model.error === ''
                  ? h.div.attr('id', 'compositions-history-empty').children(
                      PanelParts.empty(h, {
                        icon: panelIcons.clock,
                        title: 'No stored composition yet',
                        text: 'A saved version appears here once a change is applied.',
                      }),
                    )
                  : []
                : h.ul
                    .attr('id', 'compositions-history')
                    .class(panelClasses.list)
                    .children(...model.history.versions.map(row => versionView(h, model, row))),
          ),
      ),
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const CompositionsEvents = IslandEvents

/** Compositions on Effect UI: its reads and the decisions a person makes go through the page's connection. */
export const Compositions = CompositionsNoDeps.pipe(
  Component.provide([LoadProposals.layer, LoadHistory.layer, Approve.layer, Reject.layer, ShowDiff.layer, Rollback.layer]),
)

export default { component: Compositions, events: CompositionsEvents } satisfies IslandModule
