// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { SceneKernel } from '@notrecode/web-testing/scene'
import { Effect, Schema } from 'effect'
import { diskPreview, diskUsage, type DiskUsage } from '../src/contracts.ts'
import { type LeftoverPreview, leftoversPreview, leftoversRemove } from '@notrecode/leftovers/contracts'
import {
  AskReclaim,
  DiskMessage,
  DiskNoDeps,
  diskUrl,
  ForgetGone,
  LoadSafeCopies,
  LoadUsage,
  PressAction,
  PreviewAll,
  previewCopies,
  ReadPanel,
  Reclaim,
  removeBatches,
  RemoveCopies,
} from '../src/ui/panel.ts'
import { diskActionEvent } from '../src/ui-metadata.ts'

/**
 * The Storage panel on Effect UI: two instances keep their own sort and their own breakdown toggle (writing plugins rule 7),
 * and both post their state to their own URL field.
 */

const gib = 1024 ** 3

const thread = (id: string, title: string, unique: number, total: number) => ({
  thread: id,
  title,
  rootId: `workspace:${id}`,
  path: `/workspaces/${id}`,
  state: 'quiet' as const,
  checked: 'no file written for 12 days',
  blocked: null,
  sizeBytes: total,
  allocatedBytes: total,
  uniqueBytes: unique,
  sharedBytes: total - unique,
  roles: { checkout: total / 4, dependencies: total / 2, scratch: total / 8, artifacts: total / 8 },
  lastWriteAt: 1_700_000_000_000,
  complete: true,
})

const usageFixture = (): DiskUsage =>
  Schema.decodeUnknownSync(diskUsage.output)({
    volume: { path: '/volume', totalBytes: 460 * gib, availableBytes: 40 * gib, floorBytes: 23 * gib },
    threads: [
      thread('t1', 'Fix the disk', 1 * gib, 8 * gib),
      thread('t2', 'Ship the panel', 4 * gib, 4 * gib),
      thread('t3', 'Land the batch', 16 * gib, 16 * gib),
    ],
    stores: [
      {
        id: 'cache:pnpm-store',
        label: 'pnpm store',
        path: '/store',
        kind: 'package-store',
        sizeBytes: 22 * gib,
        reclaimableBytes: null,
        owner: 'pnpm store prune',
        hint: 'Removes packages no project uses.',
      },
    ],
    unattributed: [],
    gone: [],
    scan: {
      state: 'done',
      mode: 'cached',
      at: 1_700_000_000_000,
      startedAt: null,
      elapsedMs: 1_200,
      files: 100,
      dirs: 10,
      roots: [],
      errors: [],
      truncated: false,
      accuracy: 'estimated',
      uncertainty: 'this volume can share bytes between copies',
    },
    ledger: [],
    roots: [],
  })

/** Leftovers calls only t3's copy safe: t1 and t2 are live threads, however long ago they were written. */
const safeCopies = [{ id: 'workspace:t3', path: '/workspaces/t3' }]

/** What Leftovers read: t1 holds commits, t3 nothing; t2 is a live thread it does not list. */
const holds = [
  { path: '/workspaces/t1', words: '2 unlanded changes' },
  { path: '/workspaces/t3', words: 'no unlanded change, no uncommitted file' },
]

/** A panel opened on the URL defaults, then answered with one snapshot and the copies Leftovers calls safe. */
const fresh = () =>
  Effect.map(HtmlScene.make(DiskNoDeps, {}), scene => {
    scene
      .resolve(diskUrl.reading, diskUrl.defaults)
      .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
      .resolve(LoadUsage, DiskMessage.Loaded({ usage: usageFixture(), focus: '' }))
      .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: safeCopies, holds }))
    return scene
  })

/** The page event `page.disk.reclaimall` and `page.disk.rescan` send, as the panel's subscription keys it. */
const actionKey = `@effect/ui/html/document:${JSON.stringify(diskActionEvent)}`

describe('Storage on Effect UI', () => {
  it.effect('scene: ranks threads by reclaimable bytes, with the four facts one click away', () =>
    Effect.gen(function* () {
      const scene = yield* fresh()
      scene.expect(Locator.attr('data-disk-thread')).toHaveCount(3).expect(Locator.attr('data-disk-reclaimable')).toHaveCount(3)
      scene.expect(Locator.attr('data-disk-sort', 'reclaimable')).toHaveAttribute('aria-pressed', 'true')
      scene.expect(Locator.attr('data-disk-action', 'expand')).toHaveCount(0)
      scene
        .expect(Locator.attr('data-disk-action', 'breakdown'))
        .toHaveCount(1)
        .expect(Locator.attr('data-disk-action', 'breakdown'))
        .toHaveAttribute('aria-pressed', 'false')
      scene.click(HtmlLocator.role('button', { name: 'Breakdown' })).resolve(diskUrl.writing, undefined)
      scene.expect(Locator.attr('data-disk-action', 'breakdown')).toHaveAttribute('aria-pressed', 'true')
      scene.expect(Locator.attr('data-disk-thread')).toHaveCount(3)
      for (const id of ['t1', 't2', 't3'])
        scene.expect(Locator.inside(Locator.attr('data-disk-thread', id), Locator.text('dependencies', { exact: false }))).toHaveCount(1)
    }),
  )

  it.effect('scene: a row says what was checked, and never that a quiet folder can go', () =>
    Effect.gen(function* () {
      const scene = yield* fresh()
      const says = (id: string, words: string) =>
        scene.expect(Locator.inside(Locator.attr('data-disk-thread', id), Locator.text(words, { exact: false }))).toHaveCount(1)
      says('t1', 'no file written for 12 days · 2 unlanded changes')
      says('t2', 'no file written for 12 days · changes and files not checked')
      says('t3', 'no file written for 12 days · no unlanded change, no uncommitted file')
    }),
  )

  it.effect('scene: the threads share of the bar is the bytes only threads hold, not every copy counted in full', () =>
    Effect.gen(function* () {
      const scene = yield* fresh()
      // t1 walks 8 GB but holds 1 GB alone: the other 7 GB are clones the store already counts.
      scene.expect(Locator.attr('aria-label', '21.0 GB threads, 22.0 GB shared caches, 377.0 GB other, 40.0 GB free')).toHaveCount(1)
    }),
  )

  it.effect('two panels keep their own sort and breakdown toggle: changing one leaves the other alone', () =>
    Effect.gen(function* () {
      const first = yield* fresh()
      const second = yield* fresh()

      first.click(Locator.attr('data-disk-sort', 'size')).resolve(diskUrl.writing, undefined)
      first.expect(Locator.attr('data-disk-sort', 'size')).toHaveAttribute('aria-pressed', 'true')
      second.expect(Locator.attr('data-disk-sort', 'size')).toHaveAttribute('aria-pressed', 'false')
      second.expect(Locator.attr('data-disk-sort', 'reclaimable')).toHaveAttribute('aria-pressed', 'true')

      first.click(Locator.attr('data-disk-action', 'breakdown')).resolve(diskUrl.writing, undefined)
      first.expect(Locator.inside(Locator.attr('data-disk-thread', 't1'), Locator.text('dependencies', { exact: false }))).toHaveCount(1)
      second.expect(Locator.text('dependencies', { exact: false })).toHaveCount(0)
      second.expect(Locator.attr('data-disk-action', 'breakdown')).toHaveAttribute('aria-pressed', 'false')
    }),
  )

  it.effect('reclaim all safe previews every shared store and every safe thread copy, confirms once, then removes only what both receipts listed', () =>
    Effect.gen(function* () {
      const scene = yield* fresh()
      const receipt = Schema.decodeUnknownSync(diskPreview.output)({
        kind: 'store-prune',
        items: [
          {
            id: 'cache:pnpm-store',
            label: 'pnpm store',
            kind: 'store-prune',
            path: '/store',
            sizeBytes: 22 * gib,
            uniqueBytes: 3 * gib,
            setBytes: 3 * gib,
            rebuild: 'pnpm install',
            permanent: true,
          },
        ],
        skipped: [],
        uniqueBytes: 3 * gib,
        setBytes: 3 * gib,
        staysSharedBytes: 0,
        expectedFreeBytes: 3 * gib,
        permanent: true,
        scannedAt: 1_700_000_000_000,
        stale: false,
      })
      const copies: LeftoverPreview = {
        action: 'remove',
        steps: ['remove'],
        items: [
          { id: 'workspace:t3', title: 'Land the batch', path: '/workspaces/t3', outcome: 'will', commits: 0, files: 0, bytes: 16 * gib, note: null },
          {
            id: 'workspace:t9',
            title: 'Holds work',
            path: '/workspaces/t9',
            outcome: 'blocked',
            commits: 2,
            files: 0,
            bytes: gib,
            note: 'It holds 2 commit(s) nothing durable keeps: land or abandon them first.',
          },
        ],
        bytes: 16 * gib,
        counts: { will: 1, blocked: 1, skipped: 0 },
        token: 'workspace:t3:token|workspace:t9:token',
        blocked: null,
      }
      scene
        .subscription(actionKey, DiskMessage.HeardAction({ panel: 'p1', action: 'reclaim-all' }))
        .resolve(PressAction.make({ action: 'reclaim-all' }), DiskMessage.ClickedReclaimAll())
      scene.resolve(PreviewAll.make({ stores: ['cache:pnpm-store'], copies: ['workspace:t3'] }), DiskMessage.PreviewedAll({ receipt, copies: [copies] }))
      scene.resolve(
        AskReclaim.make({
          title: 'Reclaim 19.0 GB?',
          body: '1 thread copy holding no work and 1 shared cache(s): removed permanently, each through the operation that owns it.',
          confirmLabel: 'Reclaim',
          intent: 'reclaim',
        }),
        DiskMessage.Confirmed(),
      )
      // The copy that holds work is not sent: only the ids the receipt said would go, held to its token.
      scene.resolve(
        RemoveCopies.make({ batches: [{ ids: ['workspace:t3'], token: 'workspace:t3:token|workspace:t9:token' }] }),
        DiskMessage.RemovedCopies({ removed: 1, refused: [], freedBytes: 14 * gib }),
      )
      scene.resolve(
        Reclaim.make({ kind: 'store-prune', ids: ['cache:pnpm-store'], expectedFreeBytes: 3 * gib }),
        DiskMessage.Reclaimed({
          result: {
            kind: 'store-prune',
            removed: [{ id: 'cache:pnpm-store', label: 'pnpm store', bytes: 3 * gib }],
            failed: [],
            promisedBytes: 3 * gib,
            freedBytes: 3 * gib,
          },
        }),
      )
      scene
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: usageFixture(), focus: '' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      scene.expect(Locator.text('Removed 1 thread copy, freed 14.0 GB. Freed 3.0 GB of 3.0 GB promised.')).toHaveCount(1)
      scene.expect(Locator.text('0 B reclaimable')).toHaveCount(1)
    }),
  )

  it.effect('reclaim all walks every safe copy in batches of 200, each removal held to its own receipt', () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 250 }, (_, at) => `workspace:c${String(at)}`)
      const batches = [
        { ids: ids.slice(0, 200), token: 'receipt-of-200' },
        { ids: ids.slice(200), token: 'receipt-of-50' },
      ]
      // The scene answers only these exact calls: a preview or removal of any other id set fails the command.
      const kernel = yield* SceneKernel.make({
        scene: 'disk-reclaim-batches',
        fixtures: batches.flatMap(batch => [
          {
            operation: leftoversPreview.id,
            input: { action: 'remove', ids: batch.ids },
            reply: {
              ok: true,
              output: {
                action: 'remove',
                steps: ['remove'],
                items: batch.ids.map(id => ({ id, title: id, path: null, outcome: 'will', commits: 0, files: 0, bytes: gib, note: null })),
                bytes: batch.ids.length * gib,
                counts: { will: batch.ids.length, blocked: 0, skipped: 0 },
                token: batch.token,
                blocked: null,
              },
            },
          },
          {
            operation: leftoversRemove.id,
            input: { ids: batch.ids, confirm: true, expectedToken: batch.token },
            reply: { ok: true, output: { outcomes: batch.ids.map(id => ({ id, removed: true, message: '' })) } },
          },
        ]),
      })
      const scene = yield* HtmlScene.make(DiskNoDeps, {})
      scene
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: { ...usageFixture(), stores: [] }, focus: '' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: ids.map(id => ({ id, path: `/workspaces/${id}` })), holds: [] }))
      scene
        .subscription(actionKey, DiskMessage.HeardAction({ panel: 'p1', action: 'reclaim-all' }))
        .resolve(PressAction.make({ action: 'reclaim-all' }), DiskMessage.ClickedReclaimAll())
      scene.resolve(
        PreviewAll.make({ stores: [], copies: ids }),
        DiskMessage.PreviewedAll({ receipt: null, copies: yield* previewCopies({ client: kernel.client, ids }) }),
      )
      scene.resolve(
        AskReclaim.make({
          title: 'Reclaim 250.0 GB?',
          body: '250 thread copies holding no work: removed permanently, each through the operation that owns it.',
          confirmLabel: 'Reclaim',
          intent: 'reclaim',
        }),
        DiskMessage.Confirmed(),
      )
      scene.resolve(RemoveCopies.make({ batches }), yield* removeBatches({ client: kernel.client, batches }))
      scene
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: { ...usageFixture(), stores: [] }, focus: '' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      scene.expect(Locator.text('Removed 250 thread copies.')).toHaveCount(1)
    }),
  )

  it.effect('two Storage panels: Reclaim all from one bar previews and asks in that panel only', () =>
    Effect.gen(function* () {
      const placed = (panel: string) =>
        Effect.map(HtmlScene.make(DiskNoDeps, {}), scene =>
          scene
            .resolve(diskUrl.reading, diskUrl.defaults)
            .resolve(ReadPanel, DiskMessage.Placed({ panel }))
            .resolve(LoadUsage, DiskMessage.Loaded({ usage: { ...usageFixture(), stores: [] }, focus: '' }))
            .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: safeCopies, holds: [] })),
        )
      const left = yield* placed('p1')
      const right = yield* placed('p2')
      const fromRightBar = DiskMessage.HeardAction({ panel: 'p2', action: 'reclaim-all' })
      // Every open panel hears the page event; only the one it names starts (the end check fails on any stray command).
      left.subscription(actionKey, fromRightBar)
      right.subscription(actionKey, fromRightBar).resolve(PressAction.make({ action: 'reclaim-all' }), DiskMessage.ClickedReclaimAll())
      const preview: LeftoverPreview = {
        action: 'remove',
        steps: ['remove'],
        items: [{ id: 'workspace:t3', title: 'Land the batch', path: '/workspaces/t3', outcome: 'will', commits: 0, files: 0, bytes: 16 * gib, note: null }],
        bytes: 16 * gib,
        counts: { will: 1, blocked: 0, skipped: 0 },
        token: 'workspace:t3:token',
        blocked: null,
      }
      // The docked path keeps the confirm: nothing is removed until the person answers it.
      right.resolve(PreviewAll.make({ stores: [], copies: ['workspace:t3'] }), DiskMessage.PreviewedAll({ receipt: null, copies: [preview] })).resolve(
        AskReclaim.make({
          title: 'Reclaim 16.0 GB?',
          body: '1 thread copy holding no work: removed permanently, each through the operation that owns it.',
          confirmLabel: 'Reclaim',
          intent: 'reclaim',
        }),
        DiskMessage.Cancelled(),
      )
    }),
  )

  it.effect('reclaimable counts only the thread copies Leftovers calls safe, never every quiet one', () =>
    Effect.gen(function* () {
      const scene = yield* fresh()
      // Three quiet threads (21 GB unique), one safe copy (16 GB): the total is the one Leftovers would remove.
      scene.expect(Locator.text('16.0 GB reclaimable')).toHaveCount(1)
      const none = yield* HtmlScene.make(DiskNoDeps, {})
      none
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: { ...usageFixture(), stores: [] }, focus: '' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      none.expect(Locator.text('0 B reclaimable')).toHaveCount(1)
      // Nothing to reclaim: the action is heard and starts nothing (the scene's end check fails on any command it issued).
      none.subscription(actionKey, DiskMessage.HeardAction({ panel: 'p1', action: 'reclaim-all' }))
    }),
  )

  it.effect('scene: an empty installation says where a root comes from, and an error names its failure', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(DiskNoDeps, {})
      scene
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: { ...usageFixture(), threads: [], stores: [], roots: [] }, focus: '' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      scene.expect(Locator.attr('data-disk-empty')).toHaveCount(1)
      const failed = yield* HtmlScene.make(DiskNoDeps, {})
      failed
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Failed({ message: 'the free space of this machine could not be read' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      failed.expect(Locator.attr('data-disk-error')).toHaveCount(1)
    }),
  )

  it.effect('scene: the summary leads with free space, what the disk holds and what reclaiming frees', () =>
    Effect.gen(function* () {
      const scene = yield* fresh()
      scene.expect(Locator.inside(Locator.attr('data-disk-summary'), Locator.text('40.0 GB free'))).toHaveCount(1)
      scene.expect(Locator.attr('data-disk-legend')).toHaveCount(4)
      for (const key of ['threads', 'stores', 'other', 'free'])
        scene.expect(Locator.attr('data-disk-swatch', key)).toHaveAttribute('class', /^\S+(?:\s+\S+){4,}$/u)
      scene.expect(Locator.attr('data-disk-reclaimable-total')).toHaveCount(1)
      scene.expect(Locator.text('16.0 GB reclaimable')).toHaveCount(1)
      scene.expect(Locator.attr('data-disk-cleanups')).toHaveCount(0)
    }),
  )

  it.effect('scene: stale records fold into one row that forgets them all after a confirm', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(DiskNoDeps, {})
      const gone = [
        { thread: 'g1', title: 'Old spike', path: '/workspaces/g1' },
        { thread: 'g2', title: 'Older spike', path: '/workspaces/g2' },
      ]
      scene
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: { ...usageFixture(), gone }, focus: '' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      scene.expect(Locator.attr('data-disk-cleanup', 'gone')).toHaveCount(1)
      scene.expect(Locator.inside(Locator.attr('data-disk-cleanup', 'gone'), Locator.text('2 stale records'))).toHaveCount(1)
      scene.click(Locator.attr('data-disk-action', 'forget')).resolve(AskReclaim, DiskMessage.ConfirmedForget())
      scene.resolve(ForgetGone, DiskMessage.Forgot({ forgotten: 2, refused: [] }))
      scene.resolve(LoadUsage, DiskMessage.Loaded({ usage: usageFixture(), focus: '' }))
      scene.expect(Locator.attr('data-disk-cleanup', 'gone')).toHaveCount(0)
      scene.expect(Locator.attr('data-disk-notice')).toHaveCount(1)
      scene.expect(Locator.text('Forgot 2 stale records.')).toHaveCount(1)
    }),
  )

  it.effect('scene: a thread kept from reclaim says why in its meta line, with no second note beside its actions', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(DiskNoDeps, {})
      const busy = { ...thread('t9', 'Still writing', 2 * gib, 2 * gib), state: 'idle' as const, blocked: 'written 2 min ago' }
      scene
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: { ...usageFixture(), threads: [busy] }, focus: '' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      scene.expect(Locator.attr('data-disk-thread', 't9')).toHaveCount(1)
      scene.expect(Locator.text('settles 10 min after its last write')).toBeAbsent()
    }),
  )

  it.effect('scene: a long run of stale records names the first few and counts the rest', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(DiskNoDeps, {})
      const gone = ['1', '2', '3', '4', '5'].map(n => ({ thread: `g${n}`, title: `Spike ${n}`, path: `/workspaces/g${n}` }))
      scene
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: { ...usageFixture(), gone }, focus: '' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      scene.expect(Locator.text('Spike 1 · Spike 2 · Spike 3 and 2 more')).toHaveCount(1)
    }),
  )

  it.effect('scene: empty workspaces and unread folders stay folded until asked for', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(DiskNoDeps, {})
      const usage = usageFixture()
      const withEmpty = {
        ...usage,
        threads: [...usage.threads, thread('t4', 'Never ran', 0, 0), thread('t5', 'Never ran either', 0, 0)],
        scan: { ...usage.scan, errors: [{ path: '/workspaces/locked', reason: 'permission denied' }] },
      }
      scene
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: withEmpty, focus: '' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      scene.expect(Locator.attr('data-disk-thread')).toHaveCount(3)
      scene.expect(Locator.text('2 empty workspaces not shown')).toHaveCount(1)
      scene.click(Locator.attr('data-disk-action', 'empty'))
      scene.expect(Locator.attr('data-disk-thread')).toHaveCount(5)
      scene.expect(Locator.text('permission denied', { exact: false })).toHaveCount(0)
      scene.click(Locator.attr('data-disk-action', 'errors'))
      scene.expect(Locator.text('permission denied', { exact: false })).toHaveCount(1)
    }),
  )

  it.effect('scene: the lane draws nothing for an absent error, notice or clean-up, and each line still draws when present', () =>
    Effect.gen(function* () {
      const direct = (scene: { readonly root: Parameters<typeof Locator.textOf>[0] }) => {
        const panel = Locator.query(scene.root, Locator.attr('data-disk-panel'))
        assert.isDefined(panel)
        const empty = (node: Parameters<typeof Locator.textOf>[0]): boolean => (node.text ?? '').trim() === '' && (node.children ?? []).every(empty)
        return (panel?.children ?? []).flatMap(child => (child.tag !== undefined && empty(child) ? [child.tag] : []))
      }
      const clean = yield* fresh()
      assert.deepStrictEqual(direct(clean), [], 'no direct child of the lane draws nothing')
      const withError = yield* HtmlScene.make(DiskNoDeps, {})
      withError
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Failed({ message: 'the free space of this machine could not be read' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
      withError.expect(Locator.attr('data-disk-error')).toHaveCount(1)
      const withNotice = yield* HtmlScene.make(DiskNoDeps, {})
      withNotice
        .resolve(diskUrl.reading, diskUrl.defaults)
        .resolve(ReadPanel, DiskMessage.Placed({ panel: 'p1' }))
        .resolve(LoadUsage, DiskMessage.Scanned({ state: 'queued' }))
        .resolve(LoadSafeCopies, DiskMessage.LoadedSafe({ copies: [], holds: [] }))
        .resolve(LoadUsage, DiskMessage.Loaded({ usage: usageFixture(), focus: '' }))
      withNotice.expect(Locator.attr('data-disk-notice')).toHaveCount(1)
    }),
  )
})
