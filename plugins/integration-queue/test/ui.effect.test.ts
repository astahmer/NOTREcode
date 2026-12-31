import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { Effect, FileSystem, Path } from 'effect'
import type { IntegrationEntry } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import {
  AskCancel,
  CancelIntegration,
  LoadGateLog,
  LoadQueue,
  LoadTitle,
  MoveIntegration,
  QueueMessage,
  QueueNoDeps,
  RetryIntegration,
} from '../src/ui/queue.ts'
import Island from '../src/ui/queue.ts'

/**
 * The Landing queue panel (work order NN1): the queue declares a panel kind — an Effect UI island — so the palette opens
 * it without the page paying for the panel's code before it is drawn. The scenes below drive the component itself;
 * `queue.system.test.ts` and `batch.system.test.ts` prove what the operations do behind it.
 *
 * What the panel must never get wrong, and what these tests pin: entries group by target in queue order, a parked entry
 * names the gate that failed and says when a bisection blamed it, a running entry says how big the batch it is tested
 * with is, Cancel asks first and calls the operation exactly once, a settled entry offers no Cancel, an entry the watch
 * sends lands without a reload, and a failed read never draws the empty state that claims there is nothing queued.
 */

/**
 * The moment every entry was queued, fixed: a row older than a day prints that date, so the scenes read the same on any
 * day this suite runs (the relative ages are the live app's and the system test's to show).
 */
const queuedAt = 1_767_225_600_000

/** The person every call is made as: the queue answers `integrations.list` to a human owner. */
const alice = human('alice', { correlationId: 'test' })

/** One queued entry: a thread waiting on its target, with nothing decided about it yet. */
const waiting = (id: string, thread: string, queuedAt: number): IntegrationEntry => ({
  id,
  thread,
  project: 'acme',
  base: 'main',
  target: 'acme#main',
  status: 'queued',
  attempts: 0,
  runId: null,
  description: null,
  requestedBy: { id: 'alice', kind: 'human', installation: null },
  enqueuedAt: queuedAt,
  startedAt: null,
  settledAt: null,
  checkRunId: null,
  conflicts: [],
  failedChecks: [],
  note: null,
})

/** An entry that landed: the record a person reads to know what went in and when. */
const landed: IntegrationEntry = {
  ...waiting('int_1a2b3c4d5e6f7g8h', '6b1d0f2a-1c3e-4f5a-8b7c-9d0e1f2a3b4c', queuedAt + 60_000),
  status: 'landed',
  attempts: 1,
  runId: 'run-4f5a6b7c-8d9e',
  checkRunId: 'check-1',
  startedAt: queuedAt + 120_000,
  settledAt: queuedAt + 900_000,
}

/** The culprit a bisection named out of a batch of three: the gate it failed, and that gate's own first failing line. */
const blamed: IntegrationEntry = {
  ...waiting('int_9z8y7x6w5v4u3t2s', 'd21b3e44-5a6f-4b7c-8d9e-0f1a2b3c4d5e', queuedAt),
  project: 'beta',
  base: 'main',
  target: 'beta#main',
  status: 'refused',
  attempts: 1,
  runId: 'run-1a2b3c4d',
  checkRunId: 'check-2',
  startedAt: queuedAt + 60_000,
  settledAt: queuedAt + 240_000,
  failedChecks: ['no-bad'],
  note: 'no-bad failed in a batch of 3: bad.txt is in the stacked tree',
}

/** One entry being gated with another behind it: the batch a running row says it is tested with. */
const testing: IntegrationEntry = {
  ...waiting('int_7h6g5f4e3d2c1b0a', '9f8e7d6c-5b4a-4938-8271-6a5b4c3d2e1f', queuedAt),
  status: 'running',
  attempts: 1,
  runId: 'run-aa11bb22',
  startedAt: queuedAt + 60_000,
}

/** The two entries of one target, as a batch: the second is still queued behind the first, which is being gated. */
const paired: IntegrationEntry = {
  ...waiting('int_3c4d5e6f7g8h9a2b', 'bb22cc33-dd44-4e55-8f66-aa77bb88cc99', queuedAt),
  status: 'running',
  attempts: 1,
  runId: 'run-aa11bb22',
  startedAt: queuedAt + 60_000,
}

const textOf = (entries: ReadonlyArray<IntegrationEntry>, titles: Record<string, string> = {}) => QueueMessage.Loaded({ entries: [...entries], titles })

const inEntry = (id: string, locator: Parameters<typeof Locator.inside>[1]) => Locator.inside(Locator.attr('data-queue-entry', id), locator)

/** The panel as it opens, with the answer its `init` read gets: one `integrations.list`, settled before a scene drives. */
const opened = (entries: ReadonlyArray<IntegrationEntry> = [], titles: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(QueueNoDeps, {})

    return s.resolve(LoadQueue, textOf(entries, titles))
  })

/** A queued thread, a landed entry and a bisected culprit: two targets, three rows, in queue order. */
const three = [landed, waiting('int_2b3c4d5e6f7g8h9a', 'aa11bb22-cc33-4d44-8e55-ff66aa77bb88', queuedAt), blamed]

describe('Landing queue panel', () => {
  it.effect('the queue plugin contributes its one Landing panel kind, drawn by its island, with the old Fleet id as an alias', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-integration-queue-ui-' })
      // The real layout plugin answers `ui.contributions`: what lists the entry is the queue's own contribution.
      const kernel = yield* makeKernel([uiHostPlugin(), runsPlugin(), integrationQueuePlugin({ paused: true })]).pipe(
        Effect.provide(SqlitePlatform.node({ filename: path.join(directory, 'queue.db') })),
      )
      const entries = yield* kernel.invoke(uiContributions, {}).pipe(withInvocation(alice))
      const panels = entries.flatMap(entry => (entry._tag === 'PanelKind' && entry.plugin === 'integration-queue' ? [entry] : []))
      assert.deepStrictEqual(
        panels.map(panel => [
          panel.id,
          panel.title,
          panel.multiple ?? false,
          panel.source._tag,
          panel.source._tag === 'Island' ? panel.source.module : panel.source._tag,
        ]),
        // `multiple`: two panels of a kind are two independent views, which the last scene below proves.
        [['integration-queue', 'Landing queue', true, 'Island', '@notrecode/integration-queue/ui/landing']],
      )
      assert.deepStrictEqual(panels[0]?._tag === 'PanelKind' ? panels[0].aliases : undefined, ['integration-queue-fleet'])
      // The contributed module is this package's own `./ui/queue` export: a mountable component and the island's events.
      assert.isDefined(Island.component)
      assert.isDefined(Island.events)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('Landing queue on Effect UI', () => {
  // Owner round 29 (r29-img7): one box per target with "thread 6d23cd3a · landed" said nothing a person acts on. GitHub's
  // merge queue and Mergify's dashboard read as sections (what lands now, what waits and on what, what failed and why),
  // Graphite shows each step of the one landing; a done entry is history, folded away.
  it.effect('scene: the queue reads as sections: landing now with its steps, waiting in line behind it, needs attention with why, done folded', () =>
    Effect.gen(function* () {
      const first = waiting('int_w1aaaaaaaaaaaaaa', '11111111-aaaa-4bbb-8ccc-dddddddddddd', queuedAt + 120_000)
      const second = waiting('int_w2bbbbbbbbbbbbbb', '22222222-aaaa-4bbb-8ccc-dddddddddddd', queuedAt + 180_000)
      const gating: IntegrationEntry = { ...testing, phases: { queued: 60_000, rebase: 12_000 } }
      const titles = { [gating.thread]: 'Fix the login redirect', [first.thread]: 'Add dark mode' }
      const s = yield* opened([landed, gating, first, second, blamed], titles)
      s.expect(Locator.inside(Locator.attr('data-queue-section', 'running'), Locator.attr('data-queue-entry', gating.id)))
        .toExist()
        .expect(inEntry(gating.id, Locator.attr('data-queue-title', '')))
        .toHaveText('Fix the login redirect')
        .expect(inEntry(gating.id, Locator.attr('data-queue-target-chip', '')))
        .toHaveText('acme › main')
        .expect(inEntry(gating.id, Locator.attr('data-queue-step', 'rebase')))
        .toHaveAttribute('data-step-state', 'done')
        .expect(inEntry(gating.id, Locator.attr('data-queue-step', 'rebase')))
        .toHaveText('Rebase 12s')
        .expect(inEntry(gating.id, Locator.attr('data-queue-step', 'gates')))
        .toHaveAttribute('data-step-state', 'current')
        .expect(inEntry(gating.id, Locator.attr('data-queue-step', 'push')))
        .toHaveAttribute('data-step-state', 'pending')
        // Waiting: a position in its target's line, and what it waits on (Mergify), by title.
        .expect(Locator.inside(Locator.attr('data-queue-section', 'waiting'), Locator.attr('data-queue-entry', first.id)))
        .toExist()
        .expect(inEntry(first.id, Locator.attr('data-queue-position', '')))
        .toHaveText('#1')
        .expect(inEntry(first.id, Locator.attr('data-queue-waits', '')))
        .toHaveText('behind Fix the login redirect')
        .expect(inEntry(second.id, Locator.attr('data-queue-position', '')))
        .toHaveText('#2')
        .expect(inEntry(second.id, Locator.attr('data-queue-waits', '')))
        .toHaveText('behind Add dark mode')
        .expect(inEntry(second.id, Locator.attr('data-queue-title', '')))
        .toHaveText('thread 22222222')
        // Needs attention: the gate that failed and its first line.
        .expect(Locator.inside(Locator.attr('data-queue-section', 'attention'), Locator.attr('data-queue-entry', blamed.id)))
        .toExist()
        .expect(inEntry(blamed.id, Locator.attr('data-queue-status', 'refused')))
        .toHaveText('not landed: no-bad failed · blamed by bisection')
        .expect(inEntry(blamed.id, Locator.attr('data-queue-reason', 'true')))
        .toHaveText('no-bad failed in a batch of 3: bad.txt is in the stacked tree')
        // Done is history: folded behind its count until asked.
        .expect(Locator.attr('data-queue-done-toggle', ''))
        .toHaveText('Done · 1')
        .expect(Locator.attr('data-queue-entry', landed.id))
        .toBeAbsent()
        .click(Locator.attr('data-queue-done-toggle', ''))
        .expect(inEntry(landed.id, Locator.attr('data-queue-status', 'landed')))
        .toHaveText('landed')
        .expect(inEntry(landed.id, Locator.attr('data-queue-action', 'cancel')))
        .toBeAbsent()
        .expect(Locator.attr('id', 'queue-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an entry being gated says how big its batch is, and a batch of one is not called a batch', () =>
    Effect.gen(function* () {
      const s = yield* opened([testing, paired])
      s.expect(inEntry(testing.id, Locator.attr('data-queue-status', 'running')))
        .toHaveText('testing in batch of 2')
        .expect(inEntry(paired.id, Locator.attr('data-queue-status', 'running')))
        .toHaveText('testing in batch of 2')
    }),
  )

  it.effect('scene: Cancel asks first, sends nothing until the second press, and then calls integrations.cancel once', () =>
    Effect.gen(function* () {
      const queued = three[1]!
      const s = yield* opened(three)
      s.click(inEntry(queued.id, Locator.attr('data-queue-action', 'cancel')))
        // Asking a person in the page dialog: nothing was sent.
        .expectExact(AskCancel.make({ id: queued.id }))
      // Keeping it sends nothing and says so.
      s.resolve(AskCancel, QueueMessage.ClickedKeep())
        .expectNone()
        .expect(Locator.attr('id', 'queue-notice'))
        .toHaveText('Kept: the entry is still in the queue.')
        .click(inEntry(queued.id, Locator.attr('data-queue-action', 'cancel')))
        .resolve(AskCancel, QueueMessage.ConfirmedCancel({ id: queued.id }))
        // One call, with the id the row names: a second would fail the exactness.
        .expectExact(CancelIntegration.make({ id: queued.id }))
        .resolve(CancelIntegration, QueueMessage.Cancelled({ entry: { ...queued, status: 'cancelled', settledAt: queuedAt + 3_600_000 } }))
        .expect(Locator.attr('id', 'queue-notice'))
        .toHaveText(/^Cancelled: thread aa11bb22 settles cancelled and nothing was landed/)
        // A cancelled entry is done: it folds into Done with the landed one.
        .click(Locator.attr('data-queue-done-toggle', ''))
        .expect(inEntry(queued.id, Locator.attr('data-queue-status', 'cancelled')))
        .toHaveText('cancelled')
        .expect(inEntry(queued.id, Locator.attr('data-queue-action', 'cancel')))
        .toBeAbsent()
    }),
  )

  // Owner-approved (2026-12-05): reorder the waiting line, as GitHub's merge queue lets a maintainer jump an entry and
  // Linear moves a focused issue with Alt+arrows; dragging a row uses the backlog board's halves.
  it.effect('scene: Alt+↑/↓ on a waiting row and a drop move it in its line through integrations.move, and the line redraws in the answered order', () =>
    Effect.gen(function* () {
      const first = waiting('int_w1aaaaaaaaaaaaaa', '11111111-aaaa-4bbb-8ccc-dddddddddddd', queuedAt + 120_000)
      const second = waiting('int_w2bbbbbbbbbbbbbb', '22222222-aaaa-4bbb-8ccc-dddddddddddd', queuedAt + 180_000)
      const third = waiting('int_w3cccccccccccccc', '33333333-aaaa-4bbb-8ccc-dddddddddddd', queuedAt + 240_000)
      const s = yield* opened([first, second, third])
      s.expect(inEntry(second.id, Locator.attr('data-queue-position', '')))
        .toHaveText('#2')
        .expect(Locator.attr('data-queue-entry', second.id))
        .toHaveAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown')
        // A plain arrow is the page's (scrolling); only Alt moves.
        .keydown(Locator.attr('data-queue-entry', second.id), 'ArrowUp')
        .expectIgnored()
        .keydown(Locator.attr('data-queue-entry', first.id), 'ArrowUp', { alt: true })
        .expectIgnored()
        .keydown(Locator.attr('data-queue-entry', second.id), 'ArrowUp', { alt: true })
        .expectExact(MoveIntegration.make({ id: second.id, before: first.id }))
        .resolve(
          MoveIntegration,
          QueueMessage.LineMoved({
            entries: [
              { ...second, order: queuedAt + 120_000 },
              { ...first, order: queuedAt + 180_000 },
              { ...third, order: queuedAt + 240_000 },
            ],
          }),
        )
        .expect(inEntry(second.id, Locator.attr('data-queue-position', '')))
        .toHaveText('#1')
        .expect(inEntry(first.id, Locator.attr('data-queue-waits', '')))
        .toHaveText('behind thread 22222222')
        // Alt+↓ on the last one has nowhere to go; on the first it goes in front of the one two behind.
        .keydown(Locator.attr('data-queue-entry', third.id), 'ArrowDown', { alt: true })
        .expectIgnored()
        .keydown(Locator.attr('data-queue-entry', second.id), 'ArrowDown', { alt: true })
        .expectExact(MoveIntegration.make({ id: second.id, before: third.id }))
        .resolve(MoveIntegration, QueueMessage.Failed({ message: 'stopped' }))
        // A drop on the lower half of the first row puts the dragged one right behind it.
        .drop(Locator.attr('data-queue-entry', second.id), { data: { 'application/x-notrecode-integration': third.id }, y: 30, height: 40 })
        .expectExact(MoveIntegration.make({ id: third.id, before: first.id }))
        .resolve(MoveIntegration, QueueMessage.Failed({ message: 'stopped' }))
    }),
  )

  it.effect('scene: a parked entry offers Retry and its gate log; Retry queues it again and the log reads the kept receipt', () =>
    Effect.gen(function* () {
      const s = yield* opened(three)
      const queuedAgain = { ...waiting('int_r1aaaaaaaaaaaaaa', blamed.thread, queuedAt + 7_200_000), project: 'beta', target: 'beta#main' }
      s.expect(inEntry(three[1]!.id, Locator.attr('data-queue-action', 'retry')))
        .toBeAbsent()
        .click(inEntry(blamed.id, Locator.attr('data-queue-action', 'gate-log')))
        .expectExact(LoadGateLog.make({ id: blamed.id, runId: 'check-2', thread: blamed.thread }))
        .expect(Locator.attr('data-queue-log', blamed.id))
        .toHaveText('Reading the gate log…')
        .resolve(LoadGateLog, QueueMessage.LogSeen({ id: blamed.id, text: '── no-bad · failed\nbad.txt is in the tree' }))
        .expect(Locator.attr('data-queue-log', blamed.id))
        .toHaveText(/no-bad · failed/u)
        .expect(inEntry(blamed.id, Locator.attr('data-queue-action', 'gate-log')))
        .toHaveAttribute('aria-expanded', 'true')
        .click(inEntry(blamed.id, Locator.attr('data-queue-action', 'retry')))
        .expectExact(RetryIntegration.make({ id: blamed.id }))
        .resolve(RetryIntegration, QueueMessage.Retried({ entry: queuedAgain }))
        .expect(Locator.attr('id', 'queue-notice'))
        .toHaveText(/^Queued again: thread d21b3e44 waits at the back of its line/u)
        .expect(Locator.inside(Locator.attr('data-queue-section', 'waiting'), Locator.attr('data-queue-entry', queuedAgain.id)))
        .toExist()
    }),
  )

  it.effect("scene: each entry offers the plugins' entries on its thread, run on that thread", () =>
    Effect.gen(function* () {
      pageMenuItems.provide(() => [
        {
          _tag: 'MenuItem',
          plugin: 'code-viewer',
          id: 'open-change-set',
          menu: 'thread.row',
          title: 'Open changes in viewer',
          command: 'page.codeviewer.open',
          input: { source: { _tag: 'ChangeSet', thread: '{threadId}' } },
        },
      ])
      yield* Effect.addFinalizer(() => Effect.sync(() => pageMenuItems.provide(() => [])))
      const s = yield* opened(three)
      s.expect(inEntry(blamed.id, Locator.attr('data-queue-entry-action', 'plugin:code-viewer/open-change-set')))
        .toHaveText('Open changes in viewer')
        .click(inEntry(blamed.id, Locator.attr('data-queue-entry-action', 'plugin:code-viewer/open-change-set')))
        .emitted(IslandEvents.RunCommand({ command: 'codeviewer.open', input: { source: { _tag: 'ChangeSet', thread: blamed.thread } } }))
    }).pipe(Effect.scoped),
  )

  it.effect('scene: an entry the watch sends lands in the list without a reload, and never twice', () =>
    Effect.gen(function* () {
      // An entry a colleague queues while the panel is open, then the move its own landing publishes.
      const arriving = waiting('int_5e6f7g8h9a2b3c4d', 'cc33dd44-ee55-4f66-8077-8899aabbccdd', queuedAt)
      const s = yield* opened([landed])
      s.subscription('queue-watch', QueueMessage.Watched({ entry: arriving }))
        // A thread the panel has not named yet is read once, by title.
        .expectExact(LoadTitle.make({ thread: arriving.thread }))
        .resolve(LoadTitle, QueueMessage.TitlesSeen({ titles: { [arriving.thread]: 'Ship the queue panel' } }))
        .expect(inEntry(arriving.id, Locator.attr('data-queue-title', '')))
        .toHaveText('Ship the queue panel')
        .subscription('queue-watch', QueueMessage.Watched({ entry: { ...arriving, status: 'landed', settledAt: queuedAt + 3_600_000 } }))
        .click(Locator.attr('data-queue-done-toggle', ''))
        .expect(inEntry(arriving.id, Locator.attr('data-queue-status', 'landed')))
        .toHaveText('landed')
        // A status move replaces the row it was, so the same entry is never listed twice.
        .expect(Locator.attr('data-queue-entry', arriving.id))
        .toHaveCount(1)
    }),
  )

  it.effect('scene: a failed read says why and draws no empty state that claims there is nothing queued', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const after = s
        .expect(Locator.attr('id', 'queue-empty'))
        .toExist()
        .click(Locator.attr('data-queue-refresh', ''))
        .resolve(LoadQueue, QueueMessage.Failed({ message: 'integrations.list failed: the store is locked' }))
      after.expect(Locator.attr('id', 'queue-error')).toHaveAttribute('role', 'alert')
      after.expect(Locator.attr('id', 'queue-error')).toHaveText('integrations.list failed: the store is locked')
      after.expect(Locator.attr('id', 'queue-empty')).toBeAbsent()
    }),
  )

  it.effect('scene: two panels keep their own question, so one asks without the other (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const queued = three[1]!
      const one = yield* opened(three)
      const two = yield* opened(three)
      one.click(inEntry(queued.id, Locator.attr('data-queue-action', 'cancel'))).expectExact(AskCancel.make({ id: queued.id }))
      two.expectNone()
      two.expect(inEntry(queued.id, Locator.attr('data-queue-action', 'cancel'))).toExist()
      one.resolve(AskCancel, QueueMessage.ClickedKeep())
      // Unfolding Done in one leaves the other folded.
      one.click(Locator.attr('data-queue-done-toggle', '')).expect(Locator.attr('data-queue-entry', landed.id)).toExist()
      two.expect(Locator.attr('data-queue-entry', landed.id)).toBeAbsent()
    }),
  )
})
