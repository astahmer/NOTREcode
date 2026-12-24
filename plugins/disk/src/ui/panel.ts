import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Array, Effect, Layer, Option, Schema } from 'effect'
import { FolderCheck } from '../folder-check.ts'
import { safeCopiesOf } from '../safe-copies.ts'
import { diskActionEvent } from '../ui-metadata.ts'
import { type DiskReceipt, type DiskThread, diskPreview, diskReclaim, diskScan, diskUsage } from '../contracts.ts'
import { LeftoverPreview, leftoversList, leftoversPreview, leftoversRemove } from '@notrecode/leftovers/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The Storage panel, summary first: macOS Storage's one bar split by category with free space last, Docker Desktop's
 * reclaimable total beside it, then the cleanups (records that point nowhere, folders the walk could not read), each
 * thread's workspace ranked by what reclaiming it would free, the shared caches, and the preview receipt a person
 * confirms before anything is removed (DaisyDisk's gather, review, commit). Nothing is preselected; a blocked row names
 * the action that would unblock it. `plugins/disk/README.md`, `research/storage-leftovers-responsive-2026-12-17.md`.
 */

/** Bytes as one short line in the reader's units, tabular in the table because every number is compared down a column. */
const bytes = (value: number): string => {
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(1)} TB`
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`
  return `${String(value)} B`
}

const Breakdown = Schema.Literals(['hidden', 'shown'])

/** Sort and the breakdown toggle are this panel's own: two Storage panels sort and open breakdowns independently. */
export const diskUrl = PanelUrl.make({
  plugin: 'disk',
  fields: { sort: Schema.String, breakdown: Breakdown },
  defaults: { sort: 'reclaimable', breakdown: 'hidden' },
})

const sortOrders = ['reclaimable', 'size', 'name'] as const
type SortOrder = (typeof sortOrders)[number]
const sortLabels = { reclaimable: 'Reclaimable', size: 'Size', name: 'Name' } satisfies Record<SortOrder, string>
const isSortOrder = (value: string): value is SortOrder => sortOrders.some(order => order === value)

const sortedThreads = (threads: ReadonlyArray<DiskThread>, sort: string): ReadonlyArray<DiskThread> => {
  const order = isSortOrder(sort) ? sort : 'reclaimable'
  if (order === 'name') return [...threads].toSorted((left, right) => left.title.localeCompare(right.title))
  if (order === 'size') return [...threads].toSorted((left, right) => right.sizeBytes - left.sizeBytes)
  return [...threads].toSorted((left, right) => right.uniqueBytes - left.uniqueBytes)
}

const staleWords = (count: number): string => (count === 1 ? '1 stale record' : `${String(count)} stale records`)

const namedTitles = 3
const someTitles = (titles: ReadonlyArray<string>, separator: string): string =>
  titles.length <= namedTitles ? titles.join(separator) : `${titles.slice(0, namedTitles).join(separator)} and ${String(titles.length - namedTitles)} more`

const copyWords = (count: number): string => (count === 1 ? '1 thread copy' : `${String(count)} thread copies`)

/** A thread copy Leftovers lists as safe to remove: the one definition both panels read (`Reasons.isSafe`). */
const SafeCopy = Schema.Struct({ id: Schema.String, path: Schema.String })

/** What Leftovers found in one folder, in the row's words. */
const FolderHolds = Schema.Struct({ path: Schema.String, words: Schema.String })

/** `leftovers.preview` and `leftovers.remove` take at most 200 ids, so "Reclaim all" walks the safe copies in batches. */
const batchesOf = (ids: ReadonlyArray<string>) => Array.chunksOf(ids, 200)

const emptyWords = (count: number): string => (count === 1 ? '1 empty workspace' : `${String(count)} empty workspaces`)

const minutesAgo = (at: number | null): string => (at === null ? 'never' : TextKit.age({ now: WallClock.currentTimeMillis(), at, style: 'detail' }))

/** What a Storage action asks of the panel `panel` names (`page.disk.rescan`, `page.disk.reclaimall`). */
const DiskAction = Schema.Struct({ panel: Schema.String, action: Schema.Literals(['rescan', 'reclaim-all']) })
const decodeAction = Schema.decodeUnknownOption(DiskAction)

export const DiskMessage = UiSchema.TaggedEnum({
  Placed: { panel: Schema.String },
  HeardAction: DiskAction.fields,
  Loaded: { usage: diskUsage.output, focus: Schema.String },
  Failed: { message: Schema.String },
  ClickedScan: {},
  Scanned: { state: Schema.String },
  ClickedPreview: { ids: Schema.Array(Schema.String) },
  ClickedReclaimAll: {},
  LoadedSafe: { copies: Schema.Array(SafeCopy), holds: Schema.Array(FolderHolds) },
  PreviewedAll: { receipt: Schema.NullOr(diskPreview.output), copies: Schema.Array(LeftoverPreview) },
  RemovedCopies: { removed: Schema.Int, refused: Schema.Array(Schema.String), freedBytes: Schema.NullOr(Schema.Int) },
  ClickedReview: { path: Schema.String },
  ToggledCaveat: {},
  Previewed: { receipt: diskPreview.output },
  ReadUrl: { sort: Schema.String, breakdown: Breakdown },
  ClickedSort: { sort: Schema.String },
  ToggledBreakdown: {},
  ClickedReclaim: {},
  Cancelled: {},
  Confirmed: {},
  Reclaimed: { result: diskReclaim.output },
  ClickedForget: {},
  ConfirmedForget: {},
  Forgot: { forgotten: Schema.Int, refused: Schema.Array(Schema.String) },
  ToggledEmpty: {},
  ToggledErrors: {},
})

export class LoadUsage extends Command.Service<LoadUsage>()('disk-island/LoadUsage', {
  args: {},
  success: DiskMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      return () => {
        const decoded = Schema.decodeUnknownOption(IslandPathParams)(params)
        const focus = decoded._tag === 'Some' ? (decoded.value.path ?? '') : ''
        return client.invoke(diskUsage, {}).pipe(
          Effect.match({
            onSuccess: usage => DiskMessage.Loaded({ usage, focus }),
            onFailure: error => DiskMessage.Failed({ message: describeError(error) }),
          }),
        )
      }
    }),
  )
}

/** One walk in the background; the panel keeps drawing the previous numbers until the next read lands. */
export class Scan extends Command.Service<Scan>()('disk-island/Scan', {
  args: {},
  success: DiskMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(diskScan, {}).pipe(
          Effect.match({
            onSuccess: answer => DiskMessage.Scanned({ state: answer.state }),
            onFailure: error => DiskMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The receipt for the named stores: bytes that die, bytes that stay shared, rebuild cost, what is skipped. */
export class Preview extends Command.Service<Preview>()('disk-island/Preview', {
  args: { ids: Schema.Array(Schema.String) },
  success: DiskMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }: { readonly ids: ReadonlyArray<string> }) =>
        client.invoke(diskPreview, { kind: 'store-prune', ids: [...ids] }).pipe(
          Effect.match({
            onSuccess: receipt => DiskMessage.Previewed({ receipt }),
            onFailure: error => DiskMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * The thread copies Leftovers would remove with nothing to lose, and what it found in every folder it read (an idle
 * thread's unlanded commits included). Without the Leftovers plugin there are none, and each row says it was not checked.
 */
export class LoadSafeCopies extends Command.Service<LoadSafeCopies>()('disk-island/LoadSafeCopies', {
  args: {},
  success: DiskMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(leftoversList, { kinds: ['workspace', 'unlanded-thread'] }).pipe(
          Effect.map(listed =>
            DiskMessage.LoadedSafe({
              copies: safeCopiesOf(listed.items),
              holds: listed.items.flatMap(item => (typeof item.path === 'string' ? [{ path: item.path, words: FolderCheck.holds(item) }] : [])),
            }),
          ),
          Effect.catch(() => Effect.succeed(DiskMessage.LoadedSafe({ copies: [], holds: [] }))),
        )
    }),
  )
}

/** "Reclaim all safe": the store receipt and the Leftovers receipt for the safe thread copies, confirmed as one. */
export class PreviewAll extends Command.Service<PreviewAll>()('disk-island/PreviewAll', {
  args: { stores: Schema.Array(Schema.String), copies: Schema.Array(Schema.String) },
  success: DiskMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ stores, copies }: { readonly stores: ReadonlyArray<string>; readonly copies: ReadonlyArray<string> }) =>
        Effect.all(
          {
            receipt: stores.length === 0 ? Effect.succeed(null) : client.invoke(diskPreview, { kind: 'store-prune', ids: [...stores] }),
            copies: previewCopies({ client, ids: copies }),
          },
          { concurrency: 2 },
        ).pipe(
          Effect.match({
            onSuccess: answer => DiskMessage.PreviewedAll(answer),
            onFailure: error => DiskMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const RemovalBatch = Schema.Struct({ ids: Schema.Array(Schema.String), token: Schema.String })

/** The Leftovers receipts for the safe copies, one per batch of at most 200 ids. */
export const previewCopies = (input: { readonly client: KernelClient['Service']; readonly ids: ReadonlyArray<string> }) =>
  Effect.forEach(batchesOf(input.ids), ids => input.client.invoke(leftoversPreview, { action: 'remove', ids: [...ids] }))

/** Removes each batch held to its own receipt's token; a refused batch is answered in words and the next one still runs. */
export const removeBatches = (input: { readonly client: KernelClient['Service']; readonly batches: ReadonlyArray<typeof RemovalBatch.Type> }) =>
  Effect.forEach(input.batches, batch =>
    input.client.invoke(leftoversRemove, { ids: [...batch.ids], confirm: true, expectedToken: batch.token }).pipe(
      Effect.match({
        onSuccess: answer => ({
          removed: answer.outcomes.filter(outcome => outcome.removed).length,
          refused: answer.outcomes.filter(outcome => !outcome.removed).map(outcome => outcome.message),
          freedBytes: answer.freedBytes ?? null,
        }),
        onFailure: error => ({ removed: 0, refused: [describeError(error)], freedBytes: null }),
      }),
    ),
  ).pipe(
    Effect.map(answers =>
      DiskMessage.RemovedCopies({
        removed: answers.reduce((sum, answer) => sum + answer.removed, 0),
        refused: answers.flatMap(answer => answer.refused),
        freedBytes: answers.some(answer => answer.freedBytes === null) ? null : answers.reduce((sum, answer) => sum + (answer.freedBytes ?? 0), 0),
      }),
    ),
  )

/** Removes exactly the copies each Leftovers receipt said would go, batch by batch, each held to its own token. */
export class RemoveCopies extends Command.Service<RemoveCopies>()('disk-island/RemoveCopies', {
  args: { batches: Schema.Array(RemovalBatch) },
  success: DiskMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ batches }: { readonly batches: ReadonlyArray<typeof RemovalBatch.Type> }) => removeBatches({ client, batches })
    }),
  )
}

const AskIntent = Schema.Literals(['reclaim', 'forget'])

/** The confirmation is a person's: the page dialog asks, and only its answer runs the removal. */
export class AskReclaim extends Command.Service<AskReclaim>()('disk-island/AskReclaim', {
  args: { title: Schema.String, body: Schema.String, confirmLabel: Schema.String, intent: AskIntent },
  success: DiskMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({
        title,
        body,
        confirmLabel,
        intent,
      }: {
        readonly title: string
        readonly body: string
        readonly confirmLabel: string
        readonly intent: typeof AskIntent.Type
      }) =>
        askPerson<typeof DiskMessage.Type>(dialogs, {
          plugin: 'disk',
          title,
          body,
          confirmLabel,
          tone: 'danger',
          yes: intent === 'forget' ? DiskMessage.ConfirmedForget() : DiskMessage.Confirmed(),
          no: DiskMessage.Cancelled(),
          busy: message => DiskMessage.Failed({ message }),
        })
    }),
  )
}

export class Reclaim extends Command.Service<Reclaim>()('disk-island/Reclaim', {
  args: { kind: Schema.Literal('store-prune'), ids: Schema.Array(Schema.String), expectedFreeBytes: Schema.Number },
  success: DiskMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ kind, ids, expectedFreeBytes }: { readonly kind: 'store-prune'; readonly ids: ReadonlyArray<string>; readonly expectedFreeBytes: number }) =>
        client.invoke(diskReclaim, { kind, ids: [...ids], expectedFreeBytes, confirm: true }).pipe(
          Effect.match({
            onSuccess: result => DiskMessage.Reclaimed({ result }),
            onFailure: error => DiskMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const GoneLeftovers = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String, gone: Schema.optionalKey(Schema.Boolean), path: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
})
const ForgetOutcomes = Schema.Struct({ outcomes: Schema.Array(Schema.Struct({ id: Schema.String, removed: Schema.Boolean, message: Schema.String })) })

/**
 * Forgets the records whose checkout is gone through Leftovers, the one owner of removing a workspace: it lists the
 * `workspace` kind fresh, keeps the rows it marks gone among these paths, and removes those. Without the Leftovers plugin
 * the read fails and the panel says which plugin to enable.
 */
export class ForgetGone extends Command.Service<ForgetGone>()('disk-island/ForgetGone', {
  args: { paths: Schema.Array(Schema.String) },
  success: DiskMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ paths }: { readonly paths: ReadonlyArray<string> }) =>
        Effect.gen(function* () {
          const listed = yield* client.invokeById('leftovers.list', { kinds: ['workspace'], olderThanDays: 0, refresh: true })
          const wanted = new Set(paths)
          const ids = (yield* Schema.decodeUnknownEffect(GoneLeftovers)(listed)).items
            .filter(item => item.gone === true && typeof item.path === 'string' && wanted.has(item.path))
            .map(item => item.id)
          if (ids.length === 0) return DiskMessage.Forgot({ forgotten: 0, refused: [] })
          const answer = yield* client.invokeById('leftovers.remove', { ids, confirm: true, olderThanDays: 0 })
          const outcomes = (yield* Schema.decodeUnknownEffect(ForgetOutcomes)(answer)).outcomes

          return DiskMessage.Forgot({
            forgotten: outcomes.filter(outcome => outcome.removed).length,
            refused: outcomes.filter(outcome => !outcome.removed).map(outcome => outcome.message),
          })
        }).pipe(
          Effect.catch(error =>
            Effect.succeed(
              DiskMessage.Failed({ message: `Forgetting needs the Leftovers plugin (\`notre plugins enable leftovers\`): ${describeError(error)}` }),
            ),
          ),
        )
    }),
  )
}

const styles = {
  summary: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  headline: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1.5,
    margin: 0,
    fontVariantNumeric: 'tabular-nums',
  }),
  free: css.class({ fontSize: 'lg', fontWeight: 'medium', color: 'fg' }),
  track: css.class({ position: 'relative' }),
  bar: css.class({ display: 'flex', height: '10px', borderRadius: 'xs', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  segThreads: css.class({ height: '100%', backgroundColor: 'accent' }),
  segStores: css.class({ height: '100%', backgroundColor: 'border-strong' }),
  segOther: css.class({ height: '100%', backgroundColor: 'fg-muted' }),
  tick: css.class({ position: 'absolute', top: 0, height: '10px', width: '2px', backgroundColor: 'danger' }),
  swatch: css.class({ display: 'inline-block', flex: 'none', width: '8px', height: '8px', borderRadius: 'xs' }),
  swatchThreads: css.class({ backgroundColor: 'accent' }),
  swatchStores: css.class({ backgroundColor: 'border-strong' }),
  swatchOther: css.class({ backgroundColor: 'fg-muted' }),
  swatchFree: css.class({ backgroundColor: 'bg-muted', borderWidth: '1px', borderStyle: 'solid', borderColor: 'border' }),
  legendValue: css.class({ color: 'fg', fontVariantNumeric: 'tabular-nums' }),
  sectionHead: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap', minWidth: 0 }),
  errorList: css.class({ margin: 0, paddingInlineStart: '16px', color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  facts: css.class({
    display: 'flex',
    gap: 2,
    flexWrap: 'wrap',
    alignItems: 'baseline',
    color: 'fg-muted',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    phone: { gap: 1, rowGap: 0.5 },
  }),
  number: css.class({ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  foot: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  meta: css.class({ color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingBlock: 1,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  // Name first, the bytes it frees at the end of the same line: the number a person compares stays in one column.
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, minWidth: 0 }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere', minWidth: 0 }),
  splitTrack: css.class({ backgroundColor: 'bg-muted', borderRadius: 'xs', overflow: 'hidden' }),
  split: css.class({ display: 'flex', height: '6px' }),
  unique: css.class({ backgroundColor: 'accent' }),
  // Bytes we could not confirm are not the same promise as reclaimable ones: a quieter, striped fill.
  uniqueUnknown: css.class({
    backgroundColor: 'bg-muted',
    $raw: { backgroundImage: 'repeating-linear-gradient(45deg, var(--notre-color-border-strong) 0 2px, transparent 2px 5px)' },
  }),
  shared: css.class({ backgroundColor: 'border-strong' }),
  legend: css.class({ display: 'flex', columnGap: 2, rowGap: 0.5, flexWrap: 'wrap', alignItems: 'center', color: 'fg-muted', fontSize: 'xs' }),
  legendItem: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, whiteSpace: 'nowrap' }),
  roles: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  linkButton: css.class({
    display: 'inline',
    background: 'none',
    borderWidth: 0,
    padding: 0,
    color: 'fg-muted',
    fontSize: 'sm',
    cursor: 'pointer',
    textDecoration: 'none',
    _hover: { textDecoration: 'underline', color: 'fg' },
  }),
  warning: css.class({ color: 'danger-ink', fontSize: 'sm' }),
  receipt: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  receiptHead: css.class({ display: 'flex', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap', fontWeight: 'medium' }),
  never: css.class({ fontSize: 'sm', color: 'fg-muted' }),
}

const IslandPathParams = Schema.Struct({ path: Schema.optionalKey(Schema.String) })

const DiskModel = Schema.Struct({
  /** The layout panel this view is drawn in (`IslandInstance`), so an action from its own bar reaches it and no other. */
  panel: Schema.String,
  focusPath: Schema.String,
  caveatOpen: Schema.Boolean,
  sort: Schema.String,
  breakdown: Breakdown,
  usage: Schema.NullOr(diskUsage.output),
  receipt: Schema.NullOr(diskPreview.output),
  safe: Schema.Array(SafeCopy),
  holds: Schema.Array(FolderHolds),
  copies: Schema.Array(LeftoverPreview),
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  showEmpty: Schema.Boolean,
  showErrors: Schema.Boolean,
})

type DiskModel = typeof DiskModel.Type

const DiskDef = Html.component({ name: 'Storage', model: DiskModel, message: DiskMessage, events: IslandEvents })

const reclaimTips = {
  running: 'Frees after the turn',
  unknown: 'Unconfirmed: no writer recorded',
  idle: 'Frees when it goes',
  quiet: 'Frees when it goes',
} satisfies Record<DiskThread['state'], string>

const threadRow = DiskDef.fragment((h, model: DiskModel, thread: DiskThread, maxTotal: number) => {
  const reclaimable = Math.max(0, thread.uniqueBytes)
  const total = Math.max(1, thread.sizeBytes)
  // Every bar shares one scale (the largest workspace), so a short row cannot look as comparable as a full one.
  const widthShare = Math.max(2, Math.round((thread.sizeBytes / Math.max(1, maxTotal)) * 100))
  const uniqueShare = Math.round((thread.uniqueBytes / total) * 100)
  const atLeast = thread.complete ? '' : '≥ '
  const holds = model.holds.find(entry => entry.path === thread.path)?.words ?? FolderCheck.holds(undefined)
  return h.li
    .key(thread.thread)
    .class(styles.row)
    .attr('data-disk-thread', thread.thread)
    .attr('data-disk-focus', String(thread.path === model.focusPath))
    .children(
      h.div.class(styles.head).children(
        h.span.class(styles.title).children(thread.title),
        h.span
          .class(styles.number)
          .attr('data-disk-reclaimable', '')
          .attr('data-tip', thread.complete ? reclaimTips[thread.state] : 'Not fully measured')
          .children(`${atLeast}${bytes(reclaimable)}${thread.state === 'running' || thread.state === 'unknown' ? '?' : ''}`),
      ),
      h.div
        .class(styles.splitTrack)
        .attr('style', `width:${String(widthShare)}%`)
        .children(
          h.div
            .attr('role', 'img')
            .attr(
              'aria-label',
              `${bytes(thread.uniqueBytes)} frees when this workspace goes, ${bytes(thread.sharedBytes)} stays shared; bar scaled to the largest workspace`,
            )
            .class(styles.split)
            .children(
              h.div.class(thread.state === 'unknown' ? styles.uniqueUnknown : styles.unique).attr('style', `width:${String(uniqueShare)}%`),
              h.div.class(styles.shared).attr('style', `width:${String(100 - uniqueShare)}%`),
            ),
        ),
      model.breakdown === 'shown'
        ? h.div
            .class(styles.roles)
            .children(
              `checkout ${bytes(thread.roles.checkout)} · dependencies ${bytes(thread.roles.dependencies)} · scratch ${bytes(thread.roles.scratch)} · artifacts ${bytes(thread.roles.artifacts)} · unique ${bytes(thread.uniqueBytes)} · shared ${bytes(thread.sharedBytes)}`,
            )
        : h.span,
      h.div.class(styles.foot).children(
        h.span
          .class(styles.meta)
          .children(
            `${atLeast}${bytes(thread.sizeBytes)} total`,
            thread.sharedBytes === 0 ? '' : ` · ${bytes(thread.sharedBytes)} shared`,
            ` · ${thread.checked} · ${holds}`,
          ),
        h.span.class(styles.actions).children(
          h.button
            .attr('type', 'button')
            .attr('data-disk-action', 'review')
            .attr('aria-label', `Review ${thread.title} in Leftovers`)
            .attr('data-tip', 'Review in Leftovers')
            .class(styles.linkButton)
            .on('click', DiskMessage.ClickedReview({ path: thread.path }))
            .children('Leftovers'),
        ),
      ),
    )
})

const receiptView = DiskDef.fragment((h, model: DiskModel) => {
  const receipt = model.receipt
  if (receipt === null) return h.div
  return h.div
    .attr('data-disk-receipt', '')
    .class(styles.receipt)
    .children(
      h.div
        .class(styles.receiptHead)
        .children(
          h.span.children('Reclaim receipt'),
          h.span.class(styles.facts).children(`${bytes(receipt.expectedFreeBytes)} frees · ${bytes(receipt.staysSharedBytes)} stays shared`),
        ),
      receipt.items.length === 0
        ? h.p.class(panelClasses.note).children('Nothing in this selection can be reclaimed right now.')
        : h.ul.class(panelClasses.list).children(
            ...receipt.items.map(item =>
              h.li
                .key(item.id)
                .class(styles.row)
                .children(
                  h.span.class(styles.title).children(item.label),
                  h.span
                    .class(styles.facts)
                    .children(
                      `${bytes(item.uniqueBytes)} frees now · ${bytes(item.sizeBytes)} total`,
                      item.rebuild === null ? 'permanent; its work must be integrated first' : `regenerable: ${item.rebuild}`,
                    ),
                ),
            ),
          ),
      receipt.skipped.length === 0
        ? []
        : h.ul
            .attr('data-disk-skipped', '')
            .class(panelClasses.list)
            .children(
              ...receipt.skipped.map(item =>
                h.li
                  .key(item.id)
                  .class(styles.row)
                  .children(
                    h.span.class(styles.title).children(item.label),
                    h.span.class(styles.facts).children(`${item.detail} — ${item.action ?? 'cannot be reclaimed now'}`),
                  ),
              ),
            ),
      h.div.class(styles.facts).children(
        receipt.stale ? h.span.class(styles.never).children('These numbers are stale: rescan before you reclaim.') : h.span,
        receipt.items.length === 0
          ? h.span
          : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DiskMessage.ClickedReclaim() })
              .attr('data-disk-action', 'reclaim')
              .class(buttonClasses.danger)
              .children(`Reclaim ${bytes(receipt.expectedFreeBytes)}`),
        Button(h, { props: { type: 'button' }, onPress: DiskMessage.Cancelled() })
          .attr('data-disk-action', 'cancel')
          .class(buttonClasses.secondarySm)
          .children('Cancel'),
      ),
    )
})

const askReclaim = (receipt: DiskReceipt) =>
  AskReclaim.make({
    title: `Reclaim ${bytes(receipt.expectedFreeBytes)}?`,
    body: `${String(receipt.items.length)} item(s) are removed permanently, each through the operation that owns it. Every byte shown as shared stays with what still holds it.`,
    confirmLabel: 'Reclaim',
    intent: 'reclaim',
  })

const willOf = (copies: ReadonlyArray<LeftoverPreview>) => copies.reduce((sum, batch) => sum + batch.counts.will, 0)

const askReclaimAll = (receipt: DiskReceipt | null, copies: ReadonlyArray<LeftoverPreview>) => {
  const will = willOf(copies)
  const stores = receipt?.items.length ?? 0
  const parts = [will === 0 ? '' : `${copyWords(will)} holding no work`, stores === 0 ? '' : `${String(stores)} shared cache(s)`].filter(part => part !== '')
  return AskReclaim.make({
    title: `Reclaim ${bytes((receipt?.expectedFreeBytes ?? 0) + copies.reduce((sum, batch) => sum + (batch.bytes ?? 0), 0))}?`,
    body: `${parts.join(' and ')}: removed permanently, each through the operation that owns it.`,
    confirmLabel: 'Reclaim',
    intent: 'reclaim',
  })
}

/** The layout panel id this view is drawn in; `''` outside a layout, where no panel action names it. */
export const ReadPanel = Command.make('disk-island/ReadPanel', { args: {} }, () =>
  Effect.serviceOption(IslandInstance).pipe(
    Effect.map(found => DiskMessage.Placed({ panel: Option.match(found, { onNone: () => '', onSome: instance => instance.id }) })),
  ),
)

/** The click a heard action stands for, so the bar's button and the panel's own path run one update. */
export const PressAction = Command.make('disk-island/PressAction', { args: { action: DiskAction.fields.action } }, ({ action }) =>
  Effect.succeed(action === 'rescan' ? DiskMessage.ClickedScan() : DiskMessage.ClickedReclaimAll()),
)

const actionHeard = HtmlSubscription.onCustomEvent(diskActionEvent, ({ detail }) =>
  Option.getOrUndefined(Option.map(decodeAction(detail), heard => DiskMessage.HeardAction(heard))),
)

export const DiskNoDeps = DiskDef.make({
  init: $ =>
    $.set({
      panel: '',
      focusPath: '',
      caveatOpen: false,
      sort: 'reclaimable',
      breakdown: 'hidden',
      usage: null,
      receipt: null,
      safe: [],
      holds: [],
      copies: [],
      notice: '',
      error: '',
      busy: false,
      showEmpty: false,
      showErrors: false,
    }).run(
      diskUrl.load(values => DiskMessage.ReadUrl({ sort: values.sort, breakdown: values.breakdown })),
      ReadPanel.make(),
      LoadUsage.make(),
      LoadSafeCopies.make(),
    ),
  subscriptions: () => [actionHeard],
  update: {
    Placed: ($, { panel }) => $.evolve({ panel }),
    HeardAction: ($, { panel, action }) => {
      if (panel === '' || panel !== $.model.panel || $.model.busy || $.model.usage === null) return $
      if (action === 'reclaim-all' && $.model.usage.stores.length === 0 && $.model.safe.length === 0) return $
      return $.run(PressAction.make({ action }))
    },
    ReadUrl: ($, { sort, breakdown }) => $.evolve({ sort, breakdown }),
    ClickedSort: ($, { sort }) => $.evolve({ sort }).run(diskUrl.save({ sort })),
    ToggledBreakdown: $ => {
      const breakdown = $.model.breakdown === 'shown' ? 'hidden' : 'shown'
      return $.evolve({ breakdown }).run(diskUrl.save({ breakdown }))
    },
    Loaded: ($, { usage, focus }) => $.evolve({ usage, focusPath: focus, busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    ClickedScan: $ => $.evolve({ busy: true, notice: '', error: '' }).run(Scan.make()),
    Scanned: ($, { state }) =>
      $.evolve({ notice: state === 'queued' ? 'A walk started; these numbers stay until it lands.' : `The walk is ${state}.` }).run(LoadUsage.make()),
    ClickedPreview: ($, { ids }) => $.evolve({ busy: true, receipt: null, error: '' }).run(Preview.make({ ids })),
    ClickedReclaimAll: $ =>
      $.evolve({ busy: true, receipt: null, copies: [], error: '', notice: '' }).run(
        PreviewAll.make({ stores: ($.model.usage?.stores ?? []).map(store => store.id), copies: $.model.safe.map(copy => copy.id) }),
      ),
    LoadedSafe: ($, { copies, holds }) => $.evolve({ safe: copies, holds }),
    PreviewedAll: ($, { receipt, copies }) => {
      if ((receipt?.items.length ?? 0) === 0 && willOf(copies) === 0)
        return $.evolve({ receipt: null, copies: [], busy: false, notice: 'Nothing is safe to reclaim right now.' })
      return $.evolve({ receipt, copies, busy: true, error: '' }).run(askReclaimAll(receipt, copies))
    },
    RemovedCopies: ($, { removed, refused, freedBytes }) => {
      const receipt = $.model.receipt
      const notice = `Removed ${copyWords(removed)}${freedBytes === null ? '' : `, freed ${bytes(freedBytes)}`}.`
      const next = $.evolve({ copies: [], notice, error: refused[0] ?? '' })
      if (receipt === null || receipt.items.length === 0) return next.evolve({ receipt: null, busy: false }).run(LoadUsage.make(), LoadSafeCopies.make())
      return next.run(Reclaim.make({ kind: 'store-prune', ids: receipt.items.map(item => item.id), expectedFreeBytes: receipt.expectedFreeBytes }))
    },
    Previewed: ($, { receipt }) => $.evolve({ receipt, busy: false, error: '' }),
    ClickedReview: ($, { path }) => $.emit(IslandEvents.OpenPanel({ kind: 'leftovers', params: { path } })),
    ToggledCaveat: $ => $.evolve({ caveatOpen: !$.model.caveatOpen }),
    Cancelled: $ => $.evolve({ receipt: null, copies: [], busy: false }),
    ClickedReclaim: $ => {
      const receipt = $.model.receipt
      if (receipt === null) return $.evolve({})
      return $.evolve({ busy: true, error: '' }).run(askReclaim(receipt))
    },
    ClickedForget: $ => {
      const gone = $.model.usage?.gone ?? []
      if (gone.length === 0) return $.evolve({})
      return $.evolve({ busy: true, error: '' }).run(
        AskReclaim.make({
          title: `Forget ${staleWords(gone.length)}?`,
          body: `Their folders are already gone: forgetting drops the records and loses no work. ${someTitles(
            gone.map(row => row.title),
            ', ',
          )}.`,
          confirmLabel: 'Forget',
          intent: 'forget',
        }),
      )
    },
    ConfirmedForget: $ => $.evolve({ busy: true, error: '' }).run(ForgetGone.make({ paths: ($.model.usage?.gone ?? []).map(row => row.path) })),
    Forgot: ($, { forgotten, refused }) =>
      $.evolve({
        busy: false,
        notice: `Forgot ${staleWords(forgotten)}.`,
        error: refused[0] ?? '',
      }).run(LoadUsage.make()),
    ToggledEmpty: $ => $.evolve({ showEmpty: !$.model.showEmpty }),
    ToggledErrors: $ => $.evolve({ showErrors: !$.model.showErrors }),
    Confirmed: $ => {
      const batches = $.model.copies
        .map(batch => ({ ids: batch.items.filter(item => item.outcome === 'will').map(item => item.id), token: batch.token }))
        .filter(batch => batch.ids.length > 0)
      if (batches.length > 0) return $.evolve({ busy: true, error: '' }).run(RemoveCopies.make({ batches }))
      const receipt = $.model.receipt
      if (receipt === null) return $.evolve({ busy: false })
      const kind = 'store-prune' as const
      return $.evolve({ busy: true, error: '' }).run(
        Reclaim.make({ kind, ids: receipt.items.map(item => item.id), expectedFreeBytes: receipt.expectedFreeBytes }),
      )
    },
    Reclaimed: ($, { result }) =>
      $.evolve({
        receipt: null,
        busy: false,
        notice: `${$.model.notice.startsWith('Removed ') ? `${$.model.notice} ` : ''}Freed ${bytes(result.freedBytes)} of ${bytes(result.promisedBytes)} promised${result.failed.length === 0 ? '' : `; ${String(result.failed.length)} item(s) refused`}.`,
        error: result.failed[0]?.hint ?? '',
      }).run(LoadUsage.make(), LoadSafeCopies.make()),
  },
  view: (h, model) => {
    const usage = model.usage
    if (usage === null)
      return h.section
        .attr('data-disk-panel', '')
        .attr('aria-busy', String(model.busy))
        .attr('data-panel-page', '')
        .class(panelClasses.pageLane)
        .class(phoneTargets)
        .children(
          PanelParts.header(h, { title: 'Storage' }),
          model.error === ''
            ? h.p.attr('data-disk-loading', '').class(panelClasses.note).children('Reading the last walk…')
            : h.p.attr('data-disk-error', '').attr('role', 'alert').class(panelClasses.error).children(model.error),
          HintActions.buttons(h, model.error),
        )
    const total = usage.volume.totalBytes
    const used = Math.max(0, total - usage.volume.availableBytes)
    const threadBytes = usage.threads.reduce((sum, thread) => sum + Math.max(0, thread.uniqueBytes), 0)
    const storeBytes = usage.stores.reduce((sum, store) => sum + store.sizeBytes, 0)
    const otherBytes = Math.max(0, used - threadBytes - storeBytes)
    const share = (value: number) => (total === 0 ? 0 : Math.min(100, (value / total) * 100))
    const safePaths = new Set(model.safe.map(copy => copy.path))
    const reclaimable = usage.threads.filter(thread => safePaths.has(thread.path)).reduce((sum, thread) => sum + Math.max(0, thread.uniqueBytes), 0)
    const underFloor = usage.volume.availableBytes < usage.volume.floorBytes
    const measured = usage.threads.filter(thread => thread.sizeBytes > 0 || !thread.complete)
    const empty = usage.threads.filter(thread => thread.sizeBytes === 0 && thread.complete)
    const listed = model.showEmpty ? usage.threads : measured
    const maxTotal = Math.max(...usage.threads.map(row => row.sizeBytes), 1)
    const cleanups = usage.gone.length + (usage.scan.errors.length === 0 ? 0 : 1)
    return h.section
      .attr('data-disk-panel', '')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .class(phoneTargets)
      .children(
        PanelParts.header(h, { title: 'Storage' }),
        h.div
          .attr('data-disk-summary', '')
          .class(styles.summary)
          .children(
            h.p.class(styles.headline).children(
              h.span.children(
                h.span.class(styles.free).children(`${bytes(usage.volume.availableBytes)} free`),
                h.span.class(styles.never).children(` of ${bytes(total)}`),
              ),
              h.span
                .attr('data-disk-reclaimable-total', '')
                .class(styles.meta)
                .children(`${bytes(reclaimable)} reclaimable`),
            ),
            h.div
              .attr('role', 'img')
              .attr(
                'aria-label',
                `${bytes(threadBytes)} threads, ${bytes(storeBytes)} shared caches, ${bytes(otherBytes)} other, ${bytes(usage.volume.availableBytes)} free`,
              )
              .class(styles.track)
              .children(
                h.div
                  .class(styles.bar)
                  .children(
                    h.div.class(styles.segThreads).attr('style', `width:${String(share(threadBytes))}%`),
                    h.div.class(styles.segStores).attr('style', `width:${String(share(storeBytes))}%`),
                    h.div.class(styles.segOther).attr('style', `width:${String(share(otherBytes))}%`),
                  ),
                h.div.class(styles.tick).attr('style', `left:${String(Math.max(0, 100 - share(usage.volume.floorBytes)))}%`),
              ),
            h.div.class(styles.legend).children(
              ...[
                { key: 'threads', label: 'Threads', value: threadBytes, swatch: styles.swatchThreads },
                { key: 'stores', label: 'Shared caches', value: storeBytes, swatch: styles.swatchStores },
                { key: 'other', label: 'Other', value: otherBytes, swatch: styles.swatchOther },
                { key: 'free', label: 'Free', value: usage.volume.availableBytes, swatch: styles.swatchFree },
              ].map(item =>
                h.span
                  .key(item.key)
                  .class(styles.legendItem)
                  .attr('data-disk-legend', item.key)
                  .children(
                    h.span.attr('data-disk-swatch', item.key).class(styles.swatch, item.swatch),
                    `${item.label} `,
                    h.span.class(styles.legendValue).children(bytes(item.value)),
                  ),
              ),
            ),
            h.div
              .class(styles.facts)
              .children(
                h.span
                  .class(underFloor ? styles.warning : styles.never)
                  .children(underFloor ? `Under the ${bytes(usage.volume.floorBytes)} floor` : `Warns below ${bytes(usage.volume.floorBytes)}`),
                h.span.children(`walked ${minutesAgo(usage.scan.at)}`),
                usage.scan.uncertainty === null
                  ? h.span
                  : h.button
                      .attr('type', 'button')
                      .attr('data-disk-action', 'caveat')
                      .attr('aria-expanded', String(model.caveatOpen))
                      .class(styles.linkButton)
                      .on('click', DiskMessage.ToggledCaveat())
                      .children(usage.scan.accuracy),
              ),
            model.caveatOpen && usage.scan.uncertainty !== null ? h.span.class(styles.roles).children(usage.scan.uncertainty) : h.span,
          ),
        model.error === '' ? h.span : h.p.attr('data-disk-error', '').attr('role', 'alert').class(panelClasses.error).children(model.error),
        HintActions.buttons(h, model.error),
        model.notice === '' ? h.span : h.p.attr('data-disk-notice', '').attr('role', 'status').class(panelClasses.note).children(model.notice),
        cleanups === 0
          ? h.span
          : h.div.children(
              h.h2.class(panelClasses.sectionTitle).children('Clean up'),
              h.ul
                .attr('data-disk-cleanups', '')
                .class(panelClasses.list)
                .children(
                  usage.gone.length === 0
                    ? []
                    : h.li
                        .key('gone')
                        .attr('data-disk-cleanup', 'gone')
                        .class(panelClasses.row)
                        .children(
                          h.div.class(panelClasses.rowMain).children(
                            h.span.class(panelClasses.rowTitle).children(staleWords(usage.gone.length)),
                            h.span.class(panelClasses.rowMeta).children(
                              someTitles(
                                usage.gone.map(row => row.title),
                                ' · ',
                              ),
                            ),
                          ),
                          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DiskMessage.ClickedForget() })
                            .attr('data-disk-action', 'forget')
                            .class(buttonClasses.secondarySm)
                            .children('Forget…'),
                        ),
                  usage.scan.errors.length === 0
                    ? []
                    : h.li
                        .key('errors')
                        .attr('data-disk-cleanup', 'errors')
                        .class(panelClasses.row)
                        .class(panelClasses.rowStack)
                        .children(
                          h.div.class(styles.head).children(
                            h.span
                              .class(panelClasses.rowTitle)
                              .children(`${String(usage.scan.errors.length)} ${usage.scan.errors.length === 1 ? 'folder' : 'folders'} not read`),
                            h.button
                              .attr('type', 'button')
                              .attr('data-disk-action', 'errors')
                              .attr('aria-expanded', String(model.showErrors))
                              .class(styles.linkButton)
                              .on('click', DiskMessage.ToggledErrors())
                              .children(model.showErrors ? 'Hide' : 'Show'),
                          ),
                          model.showErrors
                            ? h.ul
                                .class(styles.errorList)
                                .children(...usage.scan.errors.map(error => h.li.key(error.path).children(`${error.path}: ${error.reason}`)))
                            : h.span,
                        ),
                ),
            ),
        h.div.class(styles.sectionHead).children(
          h.h2.class(panelClasses.sectionTitle).children(`Threads (${String(measured.length)})`),
          PanelParts.segmented(h, {
            label: 'Sort threads by',
            value: isSortOrder(model.sort) ? model.sort : 'reclaimable',
            options: sortOrders.map(order => ({ value: order, label: sortLabels[order] })),
            onPick: sort => DiskMessage.ClickedSort({ sort }),
            marker: 'data-disk-sort',
          }),
          Button(h, { props: { type: 'button' }, onPress: DiskMessage.ToggledBreakdown() })
            .attr('data-disk-action', 'breakdown')
            .attr('aria-pressed', String(model.breakdown === 'shown'))
            .class(buttonClasses.secondarySm)
            .children('Breakdown'),
        ),
        usage.threads.length === 0
          ? h.p
              .attr('data-disk-empty', '')
              .class(panelClasses.note)
              .children(
                usage.roots.length === 0
                  ? 'No root is measured yet. A thread workspace appears here after its first turn, or add a folder with `notre disk roots add`.'
                  : 'Every measured root belongs to something else: the shared caches are below.',
              )
          : h.ul
              .attr('data-disk-threads', '')
              .class(panelClasses.list)
              .children(
                ...sortedThreads(listed, model.sort)
                  .toSorted((left, right) => (left.path === model.focusPath ? -1 : right.path === model.focusPath ? 1 : 0))
                  .map(thread => threadRow(h, model, thread, maxTotal)),
                empty.length === 0
                  ? []
                  : h.li
                      .key('(empty)')
                      .class(styles.row)
                      .children(
                        h.button
                          .attr('type', 'button')
                          .attr('data-disk-action', 'empty')
                          .attr('aria-expanded', String(model.showEmpty))
                          .class(styles.linkButton)
                          .on('click', DiskMessage.ToggledEmpty())
                          .children(model.showEmpty ? `Hide ${emptyWords(empty.length)}` : `${emptyWords(empty.length)} not shown`),
                      ),
              ),
        h.h2.class(panelClasses.sectionTitle).children('Shared stores'),
        usage.stores.length === 0
          ? h.p.class(panelClasses.note).children('No shared cache is measured on this machine.')
          : h.ul
              .attr('data-disk-stores', '')
              .class(panelClasses.list)
              .children(
                ...usage.stores.map(store =>
                  h.li
                    .key(store.id)
                    .class(styles.row)
                    .attr('data-disk-store', store.id)
                    .children(
                      h.div
                        .class(styles.head)
                        .children(h.span.class(styles.title).children(store.label), h.span.class(styles.facts).children(bytes(store.sizeBytes))),
                      h.span.class(styles.roles).children(store.hint),
                      h.div.class(styles.facts).children(
                        Button(h, {
                          props: { type: 'button', disabled: model.busy },
                          onPress: DiskMessage.ClickedPreview({ ids: [store.id] }),
                        })
                          .attr('data-disk-action', 'preview-store')
                          .class(buttonClasses.secondarySm)
                          .children('Preview prune…'),
                      ),
                    ),
                ),
              ),
        usage.unattributed.length === 0
          ? h.span
          : h.div.children(
              h.h2.class(panelClasses.sectionTitle).children('Unattributed'),
              h.ul
                .attr('data-disk-unattributed', '')
                .class(panelClasses.list)
                .children(
                  ...usage.unattributed.map(row =>
                    h.li
                      .key(row.path)
                      .class(styles.row)
                      .children(h.span.class(styles.title).children(row.label), h.span.class(styles.facts).children(`${bytes(row.sizeBytes)} · ${row.hint}`)),
                  ),
                ),
            ),
        receiptView(h, model),
        usage.ledger.length === 0
          ? h.span
          : h.div.children(
              h.h2.class(panelClasses.sectionTitle).children('Last reclaims'),
              h.ul
                .attr('data-disk-ledger', '')
                .class(panelClasses.list)
                .children(
                  ...usage.ledger.map(row =>
                    h.li
                      .key(`${String(row.at)}-${row.kind}`)
                      .class(styles.facts)
                      .children(
                        `${minutesAgo(row.at)}: ${row.kind}, ${String(row.items)} item(s), promised ${bytes(row.promisedBytes)}, freed ${bytes(row.freedBytes)}`,
                      ),
                  ),
                ),
            ),
      )
  },
})

export const DiskEvents = IslandEvents

export const Disk = DiskNoDeps.pipe(
  Component.provide(
    [
      LoadUsage.layer,
      LoadSafeCopies.layer,
      PreviewAll.layer,
      RemoveCopies.layer,
      Scan.layer,
      Preview.layer,
      Reclaim.layer,
      ForgetGone.layer,
      AskReclaim.layer.pipe(Layer.provide(PageDialog.layer)),
    ],
    {
      local: true,
    },
  ),
)

export default { component: Disk, events: DiskEvents } satisfies IslandModule
