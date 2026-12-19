import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button, Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { Clock, Effect, Layer, Schema, Stream } from 'effect'
import { installationUpdates, UpdateApplied, UpdateStatus } from '../contracts.ts'
import { UpdateCalls } from './update-calls.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { UpdateSignal } from './update-signal.ts'
import { statusChip } from '@notrecode/web-plugin/status-chip'

/**
 * The status bar's `Update · N` (owner round 9, dshfiles' `UpdateStatusItem`): how many revisions the NOTREcode checkout
 * is behind its remote branch as last fetched (`installation.updates`), and nothing at all while it is not behind, a
 * read this page may not make, or a notrecode that runs from no checkout. A press opens a popover against the status bar
 * (owner round 18, as DSH's status items open theirs; VS Code's update notification): what is new, Check for updates
 * and Update… in place, and Open details for the Update NOTREcode panel, which keeps the facts, the impact and the
 * commands to update by hand.
 *
 * It never fetches and never polls: one read at mount, one when the popover opens, then whatever the panel or the
 * popover learns (a fetch, an update) through the page's `UpdateSignal`. Fetching is a person's press.
 */

export const UpdateChipMessage = UiSchema.TaggedEnum({
  Loaded: { behind: Schema.Int },
  Clicked: {},
  Closed: {},
  /** The popover's read: the incoming revisions, as last fetched or as the check just fetched. */
  Summary: { status: UpdateStatus, now: Schema.Int },
  Failed: { message: Schema.String },
  ClickedCheck: {},
  ClickedApply: {},
  ConfirmedApply: {},
  CancelledApply: {},
  Applied: { applied: UpdateApplied },
  ClickedDetails: {},
})

type Message = typeof UpdateChipMessage.Type

const summaryOf = (status: UpdateStatus) => Effect.map(Clock.currentTimeMillis, now => UpdateChipMessage.Summary({ status, now }))
const failed = (error: unknown) => Effect.succeed(UpdateChipMessage.Failed({ message: describeError(error) }))

/** `installation.updates`: the count the chip shows; a failure is a chip that is not there. */
export class LoadBehind extends Command.Service<LoadBehind>()('update-chip/LoadBehind', {
  args: {},
  success: UpdateChipMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(installationUpdates, {}).pipe(
          Effect.match({
            onSuccess: status => UpdateChipMessage.Loaded({ behind: status.behind }),
            onFailure: () => UpdateChipMessage.Loaded({ behind: 0 }),
          }),
        )
    }),
  )
}

/** `installation.updates` again, when the popover opens: the revisions to show, not just their count. */
export class LoadSummary extends Command.Service<LoadSummary>()('update-chip/LoadSummary', { args: {}, success: UpdateChipMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => UpdateCalls.read(client).pipe(Effect.flatMap(summaryOf), Effect.catch(failed))
    }),
  )
}

/** Check for updates, from the popover: `installation.fetchUpdates`, the person's press. */
export class CheckSummary extends Command.Service<CheckSummary>()('update-chip/CheckSummary', { args: {}, success: UpdateChipMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => UpdateCalls.check(client).pipe(Effect.flatMap(summaryOf), Effect.catch(failed))
    }),
  )
}

/** Update…, from the popover: the page dialog asks first, as the panel's does. */
export class AskApply extends Command.Service<AskApply>()('update-chip/AskApply', {
  args: { behind: Schema.Int, branch: Schema.String },
  success: UpdateChipMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ behind, branch }: { readonly behind: number; readonly branch: string }) =>
        UpdateCalls.ask<Message>(dialogs, {
          behind,
          branch,
          yes: UpdateChipMessage.ConfirmedApply(),
          no: UpdateChipMessage.CancelledApply(),
          busy: message => UpdateChipMessage.Failed({ message }),
        })
    }),
  )
}

/** `installation.update`, once the person confirmed in the page dialog. */
export class ApplyFromChip extends Command.Service<ApplyFromChip>()('update-chip/Apply', { args: {}, success: UpdateChipMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        UpdateCalls.apply(client).pipe(
          Effect.map(applied => UpdateChipMessage.Applied({ applied })),
          Effect.catch(failed),
        )
    }),
  )
}

/** How many incoming revisions the popover lists before "and N more": the panel lists them all. */
const shownRevisions = 5

const chipId = 'notrecode-update-chip'

const styles = {
  /**
   * The chip's root. The status bar is a flex row, so this span is a flex item and lays its own children out: an inline
   * button and the popover's anchor on the 19.2 px text baseline made a 21.2 px line and grew DSH's 25 px bar to 26
   * (r21's thread-switch test). A flex row measures the chip itself, so the bar keeps its one line.
   */
  root: css.class({ display: 'flex', alignItems: 'center' }),
  // DSH's download mark (lucide `download`), filled by the text colour.
  icon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'/%3E%3Cpath d='M7 10l5 5 5-5'/%3E%3Cpath d='M12 15V3'/%3E%3C/svg%3E")`,
  }),
  // DSH's status popover: 8 px corners, a quiet border, the page's raised surface.
  popover: css.class({
    boxSizing: 'border-box',
    width: 'min(360px, calc(100vw - 16px))',
    maxHeight: 'min(520px, 70vh)',
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  headline: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium' }),
  facts: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'baseline',
    gap: 1,
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 1,
    fontSize: 'xs',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  id: css.class({ flex: 'none', fontFamily: 'mono', color: 'fg-muted' }),
  subject: css.class({ flex: '1 1 auto', minWidth: 0 }),
  age: css.class({ flex: 'none', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', cursor: 'default' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  error: css.class({ margin: 0, color: 'danger-ink', fontSize: 'xs' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  details: css.class({ marginInlineStart: 'auto' }),
}

const UpdateChipModel = Schema.Struct({
  /** Revisions the checkout is behind: `0` draws nothing. */
  behind: Schema.Int,
  open: Schema.Boolean,
  /** The popover's read; null until the first one answers. */
  status: Schema.NullOr(UpdateStatus),
  now: Schema.Int,
  busy: Schema.Literals(['', 'read', 'check', 'apply']),
  error: Schema.String,
  applied: Schema.NullOr(UpdateApplied),
})

type UpdateChipModel = typeof UpdateChipModel.Type

const UpdateChipDef = Html.component({ name: 'UpdateChip', model: UpdateChipModel, message: UpdateChipMessage, events: IslandEvents })

export const UpdateChipNoDeps = UpdateChipDef.make({
  init: $ => $.set({ behind: 0, open: false, status: null, now: 0, busy: '', error: '', applied: null }).run(LoadBehind.make()),
  subscriptions: () => [Subscription.make('panel', UpdateSignal.changes.pipe(Stream.map(behind => UpdateChipMessage.Loaded({ behind }))))],
  update: {
    Loaded: ($, { behind }) => $.evolve({ behind }),
    Clicked: $ => ($.model.open ? $.evolve({ open: false }) : $.evolve({ open: true, busy: 'read', error: '', applied: null }).run(LoadSummary.make())),
    Closed: $ => $.evolve({ open: false }),
    Summary: ($, { status, now }) => $.evolve({ status, now, behind: status.behind, busy: '', error: '' }),
    Failed: ($, { message }) => $.evolve({ busy: '', error: message }),
    ClickedCheck: $ => $.evolve({ busy: 'check', error: '' }).run(CheckSummary.make()),
    ClickedApply: $ => {
      const status = $.model.status
      if (status === null || !status.canApply) return $.evolve({})
      const branch = status.checkout === null ? 'origin/main' : `${status.checkout.remote}/${status.checkout.branch}`
      return $.evolve({ busy: 'apply', error: '' }).run(AskApply.make({ behind: status.behind, branch }))
    },
    ConfirmedApply: $ => $.run(ApplyFromChip.make()),
    CancelledApply: $ => $.evolve({ busy: '' }),
    Applied: ($, { applied }) => $.evolve({ applied, status: applied.status, behind: applied.status.behind, busy: '' }),
    ClickedDetails: $ => $.evolve({ open: false }).emit(IslandEvents.OpenPanel({ kind: 'notrecode-update', params: {} })),
  },
  view: (h, model: UpdateChipModel) => {
    // An update made here leaves the chip at 0: the popover stays to say what to run next.
    if (model.behind === 0 && !model.open) return h.span([])
    const status = model.status
    const busy = model.busy !== ''
    const summary = () => {
      if (model.applied !== null)
        return [
          h.p
            .class(styles.headline)
            .attr('role', 'status')
            .attr('data-update-popover', 'headline')
            .children(`Updated ${model.applied.from} → ${model.applied.to}`),
          h.p.class(styles.note).children('Restart NOTREcode to run the new code; Open details has the commands.'),
        ]
      if (status === null) return [h.p.class(styles.note).children('Reading the NOTREcode checkout…')]
      const tracking = status.checkout === null ? '' : `${status.checkout.remote}/${status.checkout.branch}`
      const fetched = status.fetchedAt === null ? 'never fetched here' : `fetched ${TextKit.age({ now: model.now, at: status.fetchedAt, style: 'detail' })}`
      return [
        h.p
          .class(styles.headline)
          .attr('data-update-popover', 'headline')
          .children(status.behind === 0 ? `Up to date with ${tracking}` : TextKit.plural({ count: status.behind, one: 'new revision' })),
        h.p.class(styles.facts).children([tracking, fetched].filter(part => part !== '').join(' · ')),
        status.incoming.length === 0
          ? []
          : h.ul
              .class(styles.list)
              .attr('data-update-popover', 'incoming')
              .attr('aria-label', 'What’s new')
              .children(
                ...status.incoming.slice(0, shownRevisions).map(revision =>
                  h.li
                    .key(revision.commit)
                    .attr('data-revision', revision.short)
                    .class(styles.row)
                    .children(
                      h.span.class(styles.id).children(revision.short),
                      h.span.class(`${styles.subject} ${truncate}`).attr('data-tip', revision.subject).attr('data-tip-when', 'cut').children(revision.subject),
                      // The popover's list reads its ages against the answer's clock, the whole local stamp as the tip.
                      h.time
                        .attr('datetime', new Date(revision.at).toISOString())
                        .attr('data-part', 'revision-age')
                        .attr('data-tip', TextKit.fullDate({ at: revision.at }))
                        .attr('aria-label', TextKit.fullDate({ at: revision.at }))
                        .class(styles.age)
                        .children(TextKit.age({ now: model.now, at: revision.at, style: 'row' })),
                    ),
                ),
              ),
        status.behind > Math.min(status.incoming.length, shownRevisions)
          ? h.p.class(styles.note).children(`and ${status.behind - Math.min(status.incoming.length, shownRevisions)} more`)
          : [],
        status.blocked === null ? [] : h.p.class(styles.note).attr('role', 'status').children(status.blocked),
      ]
    }
    const popover = Popover(h, {
      key: 'notrecode-update-popover',
      props: {
        open: model.open,
        id: 'notrecode-update-popover',
        triggerId: chipId,
        anchor: chipId,
        side: 'top',
        align: 'start',
        sideOffset: 6,
        collisionPadding: 8,
      },
      onEmit: { RequestedOpen: () => undefined, RequestedClose: () => UpdateChipMessage.Closed(), Settled: () => undefined },
      view: parts => {
        const portal = parts.portal(h.dialog.class(statusChip.floating))
        return h.span.children(
          ...(portal === undefined
            ? []
            : [
                portal.children(
                  parts.positioner(h.div.class(statusChip.floating)).children(
                    parts
                      .popup(h.div.class(styles.popover))
                      .attr('aria-label', 'Update NOTREcode')
                      .attr('aria-busy', String(busy))
                      .attr('data-update-popover', 'popup')
                      .children(
                        ...summary(),
                        model.error === '' ? [] : h.p.class(styles.error).attr('role', 'alert').children(model.error),
                        h.div.class(styles.actions).children(
                          Button(h, { props: { type: 'button', disabled: busy || status?.checkout === null }, onPress: UpdateChipMessage.ClickedCheck() })
                            .attr('data-update-popover', 'check')
                            .class(buttonClasses.secondarySm)
                            .children(model.busy === 'check' ? 'Checking…' : 'Check for updates'),
                          model.applied !== null
                            ? []
                            : Button(h, {
                                props: { type: 'button', disabled: busy || status === null || !status.canApply },
                                onPress: UpdateChipMessage.ClickedApply(),
                              })
                                .attr('data-update-popover', 'apply')
                                .class(buttonClasses.primarySm)
                                .children(model.busy === 'apply' ? 'Updating…' : 'Update…'),
                          Button(h, { props: { type: 'button' }, onPress: UpdateChipMessage.ClickedDetails() })
                            .attr('data-update-popover', 'details')
                            .class(classes(buttonClasses.ghostSm, styles.details))
                            .children('Open details'),
                        ),
                      ),
                  ),
                ),
              ]),
        )
      },
    })
    return h.span.class(styles.root).children(
      model.behind === 0
        ? []
        : h.button
            .attr('type', 'button')
            .attr('id', chipId)
            .attr('data-notrecode-update', 'chip')
            .attr('aria-haspopup', 'dialog')
            .attr('aria-expanded', String(model.open))
            .attr('aria-label', `${TextKit.plural({ count: model.behind, one: 'new notrecode revision' })}: review them`)
            .class(statusChip.chip)
            .on('click', UpdateChipMessage.Clicked())
            .children(h.span.class(statusChip.icon, styles.icon).attr('aria-hidden', 'true'), `Update · ${model.behind}`),
      popover,
    )
  },
})

/** The chip on Effect UI: its reads and the update draw through the page's connection, its question through the page dialog. */
export const UpdateChip = UpdateChipNoDeps.pipe(
  Component.provide([LoadBehind.layer, LoadSummary.layer, CheckSummary.layer, ApplyFromChip.layer, AskApply.layer.pipe(Layer.provide(PageDialog.layer))]),
)

export default { component: UpdateChip, events: IslandEvents } satisfies IslandModule
