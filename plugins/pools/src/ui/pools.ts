import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { Effect, Schema } from 'effect'
import {
  type Capacity,
  Lease,
  LedgerRow,
  Member,
  Offer,
  Pool,
  poolsLeases,
  poolsLedger,
  poolsList,
  poolsOffers,
  poolsReceipts,
  poolsRelease,
  Receipt,
  Reciprocity,
  poolsWithdraw,
} from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The Pools panel: the pools this installation coordinates or has joined, the capacity it offers (Withdraw, after a
 * question), the leases it holds (Release) and the ledger of who gave and took what, with the receipts behind the
 * numbers.
 *
 * An Effect UI island (`effect-ui/island.ts`): it reads and writes through the page's own connection, and the shell
 * gives it a palette row and a panel kind (`ui-metadata.ts`, loaded only when the panel first opens).
 *
 * What this view never does, because a pool holds other people's accounts and machine time:
 *
 * 1. **No secret and no token reaches the page.** An offer's model capacity may name the owner's account; that stays on
 *    the owner's installation, so a row says the provider and the model and nothing more. Neither a `secret:` reference
 *    nor a signature is drawn.
 * 2. **The ledger's numbers are the pool's, not the panel's.** Given, taken and balance are drawn as `pools.ledger`
 *    recorded them, so a reader sees the same figure here as in `notre pools ledger`.
 * 3. **Withdraw asks first.** `pools.withdraw` takes `confirm: true`, so the first press states what leaves the pool
 *    (its offer, its price) and runs nothing; only the second press invokes it, once. Joining, inviting and creating stay
 *    commands, and the empty state names them.
 */

/** What `pools.list` answers for one pool: its members, and whether another installation coordinates it. */
export const PoolEntry = Schema.Struct({ pool: Pool, members: Schema.Array(Member), remote: Schema.Boolean })
export type PoolEntry = typeof PoolEntry.Type

export const PoolsMessage = UiSchema.TaggedEnum({
  LoadedPools: { entries: Schema.Array(PoolEntry) },
  ClickedPool: { pool: Schema.String },
  LoadedPool: {
    offers: Schema.Array(Offer),
    leases: Schema.Array(Lease),
    rows: Schema.Array(LedgerRow),
    reciprocity: Schema.NullOr(Reciprocity),
    receipts: Schema.Array(Receipt),
  },
  /** The offer whose Withdraw waits for a second press. */
  ClickedWithdraw: { offer: Schema.String },
  CancelledWithdraw: {},
  ConfirmWithdraw: {},
  Withdrawn: { offer: Schema.String },
  ClickedRelease: { lease: Schema.String },
  Released: { lease: Schema.String },
  Failed: { message: Schema.String },
})

/** A pool as every operation takes it: its resource id when it has one, else its local id. */
export const refOf = (pool: Pool): string => pool.resource ?? pool.id

/** Every pool this installation coordinates or has joined (`pools.list`). */
export class LoadPools extends Command.Service<LoadPools>()('pools-island/LoadPools', {
  args: {},
  success: PoolsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(poolsList, {}).pipe(
          Effect.match({
            onSuccess: entries => PoolsMessage.LoadedPools({ entries: [...entries] }),
            onFailure: error => PoolsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * One pool's offers, leases, ledger and receipts, read together: `pools.offers`, `pools.leases`, `pools.ledger` and
 * `pools.receipts`. A peer's pool answers through the coordinator, so the panel takes the pool's resource id.
 */
export class LoadPool extends Command.Service<LoadPool>()('pools-island/LoadPool', {
  args: { pool: Schema.String },
  success: PoolsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pool }: { readonly pool: string }) =>
        Effect.all(
          [
            client.invoke(poolsOffers, { pool }),
            client.invoke(poolsLeases, { pool }),
            client.invoke(poolsLedger, { pool }),
            client.invoke(poolsReceipts, { pool }),
          ],
          { concurrency: 'unbounded' },
        ).pipe(
          Effect.match({
            onSuccess: ([offers, leases, ledger, receipts]) =>
              PoolsMessage.LoadedPool({
                offers: [...offers],
                leases: [...leases],
                rows: [...ledger.rows],
                reciprocity: ledger.reciprocity,
                receipts: [...receipts],
              }),
            onFailure: error => PoolsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Withdraws the offer the question named: `pools.withdraw`, with the confirm the operation requires. */
export class WithdrawOffer extends Command.Service<WithdrawOffer>()('pools-island/WithdrawOffer', {
  args: { pool: Schema.String, offer: Schema.String },
  success: PoolsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pool, offer }: { readonly pool: string; readonly offer: string }) =>
        client.invoke(poolsWithdraw, { pool, offer, confirm: true }).pipe(
          Effect.match({
            onSuccess: withdrawn => PoolsMessage.Withdrawn({ offer: withdrawn.id }),
            onFailure: error => PoolsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Ends a lease the person holds: `pools.release`, which frees the offer for the next lease. */
export class ReleaseLease extends Command.Service<ReleaseLease>()('pools-island/ReleaseLease', {
  args: { pool: Schema.String, lease: Schema.String },
  success: PoolsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pool, lease }: { readonly pool: string; readonly lease: string }) =>
        client.invoke(poolsRelease, { pool, lease }).pipe(
          Effect.match({
            onSuccess: released => PoolsMessage.Released({ lease: released.id }),
            onFailure: error => PoolsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  pools: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  pool: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 0.25,
    paddingBlock: 0.75,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontFamily: 'sans',
    textAlign: 'left',
    cursor: 'pointer',
    '&[aria-pressed="true"]': { borderColor: 'fg', backgroundColor: 'bg-hover' },
  }),
  poolName: css.class({ fontWeight: 'medium', fontSize: 'sm', overflowWrap: 'anywhere' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium' }),
  row: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1.5,
    paddingBlock: 1,
    paddingInline: 1.75,
    flexWrap: 'wrap',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  /** The line's own facts and the state they end in, kept together so the action sits at the far edge alone. */
  head: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 0.25 }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  confirm: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    color: 'fg',
    fontSize: 'sm',
  }),
}

const PoolsModel = Schema.Struct({
  entries: Schema.Array(PoolEntry),
  /** The pool the sections below belong to: its resource id when it has one, else its local id; `''` when none. */
  selected: Schema.String,
  offers: Schema.Array(Offer),
  leases: Schema.Array(Lease),
  rows: Schema.Array(LedgerRow),
  reciprocity: Schema.NullOr(Reciprocity),
  receipts: Schema.Array(Receipt),
  /** The offer whose Withdraw waits for a second press, or null while none does. */
  confirmOffer: Schema.NullOr(Schema.String),
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
})

type PoolsModel = typeof PoolsModel.Type

const PoolsDef = Html.component({ name: 'Pools', model: PoolsModel, message: PoolsMessage, events: IslandEvents })

/** `2026-11-29 09:04` in UTC: the same moment in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** What a capacity gives, as a person reads it. A model's account stays on its owner, so it is never drawn here. */
const capacityOf = (capacity: Capacity): string =>
  capacity._tag === 'Model' ? `${capacity.provider}/${capacity.model}` : `compute [${capacity.labels.join(', ')}]`

/** The empty selection: every read below belongs to the pool the panel is on. */
const cleared: Pick<PoolsModel, 'selected' | 'offers' | 'leases' | 'rows' | 'reciprocity' | 'receipts' | 'confirmOffer'> = {
  selected: '',
  offers: [],
  leases: [],
  rows: [],
  reciprocity: null,
  receipts: [],
  confirmOffer: null,
}

/** One pool button: its name, its policy and members, and whether a peer coordinates it. */
const poolButton = PoolsDef.fragment((h, model: PoolsModel, entry: PoolEntry) =>
  Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PoolsMessage.ClickedPool({ pool: refOf(entry.pool) }) })
    .attr('data-pools-pool', entry.pool.id)
    .attr('aria-pressed', String(refOf(entry.pool) === model.selected))
    .class(styles.pool)
    .children(
      h.span.class(styles.poolName).children(entry.pool.name),
      h.span
        .class(styles.facts)
        .children(
          `${entry.pool.policy} · ${TextKit.plural({ count: entry.members.length, one: 'member' })}${entry.remote ? ' · another installation coordinates it' : ''}`,
        ),
    ),
)

/** The offer's question: what leaves the pool, and the two presses that decide it. */
const withdrawQuestion = PoolsDef.fragment((h, model: PoolsModel, row: Offer) =>
  h.div
    .attr('data-withdraw-confirm', row.id)
    .class(styles.confirm)
    .children(
      h.p
        .class(styles.note)
        .children(
          `Withdraw offer ${row.id}? No new lease picks it; the leases already holding it run until they end. ${capacityOf(row.capacity)} at price ${row.price} leaves pool ${row.pool}.`,
        ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PoolsMessage.ConfirmWithdraw() })
          .attr('data-withdraw-confirm-yes', row.id)
          .class(buttonClasses.danger)
          .children('Withdraw it'),
        Button(h, { props: { type: 'button' }, onPress: PoolsMessage.CancelledWithdraw() })
          .attr('data-withdraw-cancel', '')
          .class(buttonClasses.secondarySm)
          .children('Keep it'),
      ),
    ),
)

/** One offer: what it gives, how much of it is held, its price and its state, and the press that withdraws it. */
const offerRow = PoolsDef.fragment((h, model: PoolsModel, row: Offer) =>
  h.li
    .key(row.id)
    .attr('data-offer', row.id)
    .class(styles.row)
    .children(
      h.div
        .class(styles.head)
        .children(
          h.span.class(styles.facts).children(`${capacityOf(row.capacity)} · ${row.active}/${row.concurrency} in use · price ${row.price} · `),
          h.span.attr('data-offer-state', row.state).class(styles.facts).children(row.state),
        ),
      // Only an open offer is withdrawn again: a withdrawn one is the record that it left the pool.
      row.state === 'open'
        ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PoolsMessage.ClickedWithdraw({ offer: row.id }) })
            .attr('data-offer-withdraw', row.id)
            .class(buttonClasses.secondarySm)
            .children('Withdraw')
        : [],
    ),
)

/** The offers section: the capacity members give to this pool. */
const offersSection = PoolsDef.fragment((h, model: PoolsModel) =>
  h.section
    .attr('data-pools-section', 'offers')
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Offers'),
      model.offers.length === 0
        ? h.p.attr('data-offers-empty', '').class(styles.note).children('No offer yet: a machine contributes capacity from a terminal with notre pools offer.')
        : h.ul
            .attr('data-offers-list', '')
            .class(panelClasses.list)
            .children(...model.offers.map(row => offerRow(h, model, row))),
      // The question sits under the list it belongs to, and only while an offer is waiting for its second press.
      model.confirmOffer === null ? [] : model.offers.filter(row => row.id === model.confirmOffer).map(row => withdrawQuestion(h, model, row)),
    ),
)

/** One lease: who holds it, what the grant allows and what of it is spent, and the press that ends it. */
const leaseRow = PoolsDef.fragment((h, model: PoolsModel, row: Lease) => {
  const limit = (value: number | undefined): string => (value === undefined ? '' : `/${value}`)
  return h.li
    .key(row.id)
    .attr('data-lease', row.id)
    .class(styles.row)
    .children(
      h.div
        .class(styles.head)
        .children(
          h.span
            .class(styles.facts)
            .children(
              `${row.holder} · ${row.used.units}${limit(row.limits.units)} units · ${row.used.calls}${limit(row.limits.calls)} calls · until ${moment(row.expiresAt)} · `,
            ),
          h.span.attr('data-lease-state', row.state).class(styles.facts).children(row.state),
        ),
      row.state === 'active'
        ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PoolsMessage.ClickedRelease({ lease: row.id }) })
            .attr('data-lease-release', row.id)
            .class(buttonClasses.secondarySm)
            .children('Release')
        : [],
    )
})

/** The leases section: the capacity this pool handed out, and what each lease used. */
const leasesSection = PoolsDef.fragment((h, model: PoolsModel) =>
  h.section
    .attr('data-pools-section', 'leases')
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Leases'),
      model.leases.length === 0
        ? h.p.attr('data-leases-empty', '').class(styles.note).children('No lease yet: take one from a terminal with notre pools lease.')
        : h.ul
            .attr('data-leases-list', '')
            .class(panelClasses.list)
            .children(...model.leases.map(row => leaseRow(h, model, row))),
    ),
)

/** One receipt: who used whose capacity, when, how much, and whether its signer verified. */
const receiptRow = PoolsDef.fragment((h, _model: PoolsModel, row: Receipt) =>
  h.li
    .key(row.id)
    .attr('data-receipt', row.id)
    .class(styles.row)
    .children(
      h.div.class(styles.head).children(
        h.span
          .class(styles.facts)
          .children(`${row.giver} → ${row.taker} · ${row.units} units · ${row.measuredBy}${row.measured ? '' : ' (estimated)'} · ${moment(row.at)} · `),
        h.span
          .attr('data-receipt-verified', String(row.verified))
          .class(styles.facts)
          .children(row.verified ? 'verified' : 'UNVERIFIED'),
      ),
    ),
)

/** The ledger section: per member, the units given and taken as the pool recorded them, then the receipts. */
const ledgerSection = PoolsDef.fragment((h, model: PoolsModel) =>
  h.section
    .attr('data-pools-section', 'ledger')
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Balances'),
      model.reciprocity === null
        ? []
        : h.p
            .attr('data-pools-reciprocity', '')
            .class(styles.note)
            .children(`Reciprocity: a member takes at most ${model.reciprocity.k} × given + ${model.reciprocity.grace} units.`),
      model.rows.length === 0
        ? h.p.attr('data-ledger-empty', '').class(styles.note).children('Nothing given or taken yet.')
        : h.ul
            .attr('data-ledger-list', '')
            .class(panelClasses.list)
            .children(
              ...model.rows.map(row =>
                h.li
                  .key(row.member)
                  .attr('data-ledger-member', row.member)
                  .class(styles.row)
                  .children(
                    h.span.class(styles.poolName).children(row.member),
                    h.span
                      .class(styles.facts)
                      .children(`given ${row.given} · taken ${row.taken} · balance ${row.balance} · allowance ${row.allowance === null ? '-' : row.allowance}`),
                  ),
              ),
            ),
      model.receipts.length === 0
        ? h.p.attr('data-receipts-empty', '').class(styles.note).children('No receipt yet: one arrives when a lease is used.')
        : h.ul
            .attr('data-pools-receipts', '')
            .class(panelClasses.list)
            .children(...model.receipts.map(row => receiptRow(h, model, row))),
    ),
)

/** What the panel says when this installation is in no pool: the three commands, since none of them is a press here. */
const emptyView = PoolsDef.fragment(h =>
  h.div.attr('data-pools-empty', '').children(
    PanelParts.empty(h, {
      icon: panelIcons.users,
      title: 'You are in no pool',
      text:
        'Create one with `notre pools create <id>` on the installation that keeps it, invite a peer with ' +
        '`notre pools invite <pool> <did:key>`, and join there with `notre pools join <resource>`.',
    }),
  ),
)

export const PoolsNoDeps = PoolsDef.make({
  init: $ =>
    $.set({
      entries: [],
      selected: '',
      offers: [],
      leases: [],
      rows: [],
      reciprocity: null,
      receipts: [],
      confirmOffer: null,
      notice: '',
      error: '',
      busy: true,
    }).run(LoadPools.make()),
  update: {
    LoadedPools: ($, { entries }) => {
      const first = entries[0]
      if (first === undefined) return $.evolve({ entries: [], ...cleared, busy: false, error: '' })
      // The panel opens on the first pool, and reads it: a pool list with no sections under it says nothing about it.
      const ref = refOf(first.pool)
      return $.evolve({ entries: [...entries], ...cleared, selected: ref, busy: true, error: '' }).run(LoadPool.make({ pool: ref }))
    },
    ClickedPool: ($, { pool }) => $.evolve({ ...cleared, selected: pool, busy: true, notice: '', error: '' }).run(LoadPool.make({ pool })),
    LoadedPool: ($, { offers, leases, rows, reciprocity, receipts }) =>
      $.evolve({ offers: [...offers], leases: [...leases], rows: [...rows], reciprocity, receipts: [...receipts], busy: false, error: '' }),
    ClickedWithdraw: ($, { offer }) => $.evolve({ confirmOffer: offer, notice: '', error: '' }),
    CancelledWithdraw: $ => $.evolve({ confirmOffer: null }),
    ConfirmWithdraw: $ => {
      const offer = $.model.confirmOffer
      if (offer === null) return $.evolve({})
      return $.evolve({ busy: true, notice: '', error: '' }).run(WithdrawOffer.make({ pool: $.model.selected, offer }))
    },
    // The withdrawn offer is the record that it left the pool: no new read, the operation's own answer is drawn.
    Withdrawn: ($, { offer }) =>
      $.evolve({
        busy: false,
        confirmOffer: null,
        notice: `Offer ${offer} is withdrawn: no new lease picks it, and leases already holding it run until they end.`,
        offers: $.model.offers.map(row => (row.id === offer ? { ...row, state: 'withdrawn' as const } : row)),
      }),
    ClickedRelease: ($, { lease }) => $.evolve({ busy: true, notice: '', error: '' }).run(ReleaseLease.make({ pool: $.model.selected, lease })),
    Released: ($, { lease }) =>
      $.evolve({
        busy: false,
        notice: `Lease ${lease} released: its offer takes a new lease now.`,
        leases: $.model.leases.map(row => (row.id === lease ? { ...row, state: 'released' as const } : row)),
      }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'pools-panel')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Pools',
          count: model.error === '' && model.entries.length > 0 ? model.entries.length : undefined,
          subtitle: 'Accounts shared between installations: what each member offers, who leases it and what it spent.',
        }),
        model.entries.length === 0
          ? []
          : h.div
              .attr('role', 'group')
              .attr('aria-label', 'Pools')
              .class(styles.pools)
              .children(...model.entries.map(entry => poolButton(h, model, entry))),
        // A failed read knows nothing about the pool: the alert says why, and nothing claims there is none.
        model.error === '' ? h.p.attr('id', 'pools-error') : PanelParts.error(h, { message: model.error, id: 'pools-error' }),
        model.notice === '' ? [] : h.p.attr('id', 'pools-notice').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.entries.length === 0 && model.error === '' ? emptyView(h) : [],
        model.selected === '' ? [] : [offersSection(h, model), leasesSection(h, model), ledgerSection(h, model)],
      ),
})

/** Pools on Effect UI: every read and write goes through the page's own connection. */
export const Pools = PoolsNoDeps.pipe(Component.provide([LoadPools.layer, LoadPool.layer, WithdrawOffer.layer, ReleaseLease.layer]))

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const PoolsEvents = IslandEvents

export default { component: Pools, events: PoolsEvents } satisfies IslandModule
