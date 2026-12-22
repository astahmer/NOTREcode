import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { BestOfBatch, BestOfCandidate, BestOfComparison, BestOfEvidence } from '@notrecode/best-of/contracts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Schema } from 'effect'
import { AskBestOf, BestOfEvents, BestOfMessage, BestOfNoDeps, CancelBatch, KeepOthers, LoadBatches, OpenBatch } from '../src/ui/best-of.ts'
import Island from '../src/ui/best-of.ts'
import { scratch, session } from './harness.ts'

/**
 * The Best-of panel (`ui-metadata.ts`): the best-of plugin declares a panel kind, an Effect UI island, so the palette
 * opens a fan-out's candidates without the page paying for the panel's code until it is drawn. From the panel a person
 * sees what `bestof.compare` ranked, keeps one attempt and discards the others, or cancels a fan-out still running.
 *
 * The first block reads the declaration through the real layout plugin (`ui.contributions`, on by default in the
 * runtime); the scenes after it drive the component itself, and `best-of.test.ts` proves what the operations do.
 */

/** Every turn says nothing: this file reads the declaration and draws fixtures, it runs no attempt. */
const turns: ReadonlyArray<never> = []

/** A contribution entry as the shell reads it: a panel kind naming the island module it draws. */
const PanelKind = Schema.Struct({
  _tag: Schema.Literal('PanelKind'),
  plugin: Schema.String,
  id: Schema.String,
  title: Schema.String,
  multiple: Schema.optionalKey(Schema.Boolean),
  source: Schema.Struct({ _tag: Schema.String, module: Schema.optionalKey(Schema.String) }),
})

describe('Best-of panel', () => {
  it.live(
    'the best-of plugin contributes one panel kind, drawn by its own Effect UI island',
    () =>
      Effect.gen(function* () {
        const root = yield* scratch
        yield* session(
          { home: root.home, project: root.project, turns },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const entries = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(yield* kernel.invokeEncoded('ui.contributions', {}))
            const panels = entries.flatMap(entry => {
              const decoded = Schema.decodeUnknownOption(PanelKind)(entry)
              return decoded._tag === 'Some' && decoded.value.plugin === 'best-of' ? [decoded.value] : []
            })
            assert.deepStrictEqual(
              panels.map(panel => [
                panel.id,
                panel.title,
                panel.multiple ?? false,
                panel.source._tag,
                panel.source._tag === 'Island' ? panel.source.module : panel.source._tag,
              ]),
              // `multiple`: two Best-of panels are two independent views, which the last scene below proves.
              [['best-of', 'Best of', true, 'Island', '@notrecode/best-of/ui/best-of']],
            )
            // The contributed module is this package's own `./ui/best-of` export: a mountable component and its events.
            assert.isDefined(Island.component)
            assert.strictEqual(Island.events, BestOfEvents)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime once: the layouts, threads, runs and the best-of plugin's own migration.
    30_000,
  )
})

/** One attempt as the plugin recorded it: its own thread, run and workspace. */
const candidate = (index: number, over: Partial<BestOfCandidate> = {}): BestOfCandidate => ({
  batch: 'b-0001',
  index,
  label: ['fast', 'careful', 'wide'][index] ?? `candidate ${index + 1}`,
  threadId: `t-attempt-${index}`,
  runId: `r-${index}`,
  agent: 'worker',
  model: index === 1 ? 'scripted/alt' : null,
  workspace: `/repo/.notrecode/workspaces/t-attempt-${index}`,
  base: 'abc12345e',
  createdAt: 1_767_225_600_000,
  ...over,
})

/** One batch: three attempts on one task, branched from one base. */
const batch = (over: Partial<BestOfBatch> = {}): BestOfBatch => ({
  id: 'b-0001',
  threadId: 't-coord',
  project: '/repo/notrecode',
  task: 'Fix the failing test in the parser.',
  base: 'abc12345e',
  createdAt: 1_767_225_600_000,
  cancelledAt: null,
  candidates: [candidate(0), candidate(1), candidate(2)],
  ...over,
})

/** One attempt's evidence, as `bestof.compare` answers it. */
const evidence = (index: number, over: Partial<BestOfEvidence> = {}): BestOfEvidence => ({
  ...candidate(index),
  state: 'completed',
  reason: null,
  diffstat: null,
  checks: null,
  usage: null,
  ...over,
})

/** The three attempts this file compares: one that passed its checks, one that did not, one that failed. */
const passing = evidence(0, {
  diffstat: { files: [{ path: 'src/parser.ts', added: 12, removed: 3 }], added: 12, removed: 3, truncated: false },
  checks: { done: true, freshness: 'fresh', reason: 'the project is fine' },
  usage: { calls: 3, inputTokens: 1_200, outputTokens: 340, cachedTokens: 900, costMicros: 1_240_000, estimatedCalls: 0 },
})
const notPassing = evidence(1, {
  diffstat: { files: [{ path: 'src/parser.ts', added: 40, removed: 12 }], added: 40, removed: 12, truncated: false },
  checks: { done: false, freshness: 'stale', reason: 'the parser test fails' },
  usage: { calls: 4, inputTokens: 1_600, outputTokens: 520, cachedTokens: 1_100, costMicros: 2_050_000, estimatedCalls: 0 },
})
const failed = evidence(2, { state: 'failed', reason: 'the model stopped' })

/** The comparison `bestof.compare` answers: best first, with the reason each step decided what it did. */
const comparison = (over: Partial<BestOfComparison> = {}): BestOfComparison => ({
  batch: batch(),
  candidates: [passing, notPassing, failed],
  ranking: [
    { index: 0, why: 'checks passed, run completed, 1 file +12/-3, 1240000 micros over 3 calls' },
    { index: 1, why: 'checks not passing (the parser test fails), run completed, 1 file +40/-12, 2050000 micros over 4 calls' },
    { index: 2, why: 'checks not run, run failed (the model stopped), no diffstat, no usage recorded' },
  ],
  recommended: 0,
  note: '2 of 3 attempts finished; 1 passed their checks. Candidate 0 ranks first on that evidence. Nothing is merged: land the chosen attempt with landing.enqueue, or discard the rest with best-of.discard.',
  ...over,
})

const loaded = (batches: ReadonlyArray<BestOfBatch>) => BestOfMessage.Loaded({ batches: [...batches] })

const inBatch = (id: string, locator: Parameters<typeof Locator.inside>[1]) => Locator.inside(Locator.attr('data-batch', id), locator)
const inCandidate = (index: number, locator: Parameters<typeof Locator.inside>[1]) => Locator.inside(Locator.attr('data-candidate', String(index)), locator)

/**
 * The panel as it opens, with the answer its `init` read gets. Resolving it here leaves every scene on a settled panel,
 * so each one drives only the interaction it is about.
 */
const opened = (message: typeof BestOfMessage.Type = loaded([])) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(BestOfNoDeps, {})

    return s.resolve(LoadBatches, message)
  })

/** The panel with one batch opened, as a person reaches it from the list. */
const openedBatchOf = (compared: BestOfComparison) =>
  Effect.gen(function* () {
    const s = yield* opened(loaded([batch()]))

    return s
      .click(inBatch('b-0001', Locator.attr('data-best-of-action', 'open')))
      .resolve(OpenBatch, BestOfMessage.Opened({ batch: batch(), comparison: compared }))
  })

/** The panel with the three-attempt batch open: what every scene below starts from. */
const openedBatch = () => openedBatchOf(comparison())

describe('Best-of on Effect UI', () => {
  it.effect('scene: the list names each fan-out, and opening one draws its attempts side by side', () =>
    Effect.gen(function* () {
      const s = yield* opened(loaded([batch()]))
      s.expect(Locator.attr('id', 'best-of-list'))
        .toExist()
        .expect(inBatch('b-0001', Locator.attr('data-batch-task', '')))
        .toHaveText('Fix the failing test in the parser.')
        .expect(inBatch('b-0001', Locator.attr('data-batch-facts', '')))
        .toHaveText('3 attempts · base abc12345 · 2026-01-01 00:00')
        .expect(Locator.attr('id', 'best-of-empty'))
        .toBeAbsent()
        .click(inBatch('b-0001', Locator.attr('data-best-of-action', 'open')))
        .expectExact(OpenBatch.make({ batch: 'b-0001' }))
        .resolve(OpenBatch, BestOfMessage.Opened({ batch: batch(), comparison: comparison() }))
        .expect(Locator.attr('data-best-of-detail', 'b-0001'))
        .toExist()
        // Three attempts, each with the four facts a person compares: how the run ended, what it changed, what the
        // checks said, what it cost.
        .expect(Locator.attr('data-candidate'))
        .toHaveCount(3)
        .expect(inCandidate(0, Locator.attr('data-candidate-state', 'completed')))
        .toHaveText('run completed')
        .expect(inCandidate(0, Locator.attr('data-candidate-diffstat', '')))
        .toHaveText('1 file +12/-3')
        .expect(inCandidate(0, Locator.attr('data-candidate-checks', '')))
        .toHaveText('checks passed · fresh')
        .expect(inCandidate(0, Locator.attr('data-candidate-usage', '')))
        .toHaveText('3 calls · $1.24 · 1200 in / 340 out')
        .expect(inCandidate(1, Locator.attr('data-candidate-checks', '')))
        .toHaveText('checks not passing: the parser test fails')
        .expect(inCandidate(2, Locator.attr('data-candidate-state', 'failed')))
        .toHaveText('run failed: the model stopped')
        .expect(inCandidate(2, Locator.attr('data-candidate-diffstat', '')))
        .toHaveText('no diffstat yet')
        .expect(inCandidate(2, Locator.attr('data-candidate-workspace', '')))
        .toHaveText('/repo/.notrecode/workspaces/t-attempt-2')
    }),
  )

  it.effect('scene: Close puts the detail away, and a second batch opens its own attempts', () =>
    Effect.gen(function* () {
      const other = batch({
        id: 'b-0002',
        task: 'Collect the whole 4.1 checklist.',
        candidates: [candidate(0, { batch: 'b-0002', threadId: 't-other', label: 'alone' })],
        base: null,
      })
      const s = yield* opened(loaded([batch(), other]))
      s.click(inBatch('b-0001', Locator.attr('data-best-of-action', 'open')))
        .resolve(OpenBatch, BestOfMessage.Opened({ batch: batch(), comparison: comparison() }))
        .expect(Locator.attr('data-best-of-detail', 'b-0001'))
        .toExist()
        // The other batch: one attempt, no isolated base, so its facts say `shared`.
        .expect(inBatch('b-0002', Locator.attr('data-batch-facts', '')))
        .toHaveText('1 attempt · base shared · 2026-01-01 00:00')
        .click(Locator.attr('data-best-of-action', 'close'))
        .expect(Locator.attr('data-best-of-detail', 'b-0001'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'best-of-list'))
        .toExist()
    }),
  )

  it.effect('scene: the ranking puts the attempts in order and says why each step decided what it did', () =>
    Effect.gen(function* () {
      const s = yield* openedBatch()
      s.expect(Locator.attr('data-best-of-ranking', ''))
        .toExist()
        .expect(Locator.attr('data-ranking', '0'))
        .toHaveText('1. candidate 1 (recommended) — checks passed, run completed, 1 file +12/-3, 1240000 micros over 3 calls')
        .expect(Locator.attr('data-ranking', '1'))
        .toHaveText('2. candidate 2 — checks not passing (the parser test fails), run completed, 1 file +40/-12, 2050000 micros over 4 calls')
        .expect(Locator.attr('data-ranking', '2'))
        .toHaveText('3. candidate 3 — checks not run, run failed (the model stopped), no diffstat, no usage recorded')
        .expect(Locator.attr('data-best-of-note', ''))
        .toHaveText(/Nothing is merged: land the chosen attempt with landing.enqueue, or discard the rest with best-of.discard./)
        // One control per attempt and nothing picked for the person: no attempt is pre-selected.
        .expect(Locator.attr('data-best-of-keep-one'))
        .toHaveCount(3)
        .expectNone()
    }),
  )

  it.effect('scene: Keep asks first, names the two workspaces that go, and discards only after the confirm', () =>
    Effect.gen(function* () {
      const s = yield* openedBatch()
      // The page dialog asks first, naming the two workspaces that go: nothing ran yet, and only a yes discards.
      s.click(Locator.attr('data-best-of-keep-one', '0'))
        .expectExact(
          AskBestOf.make({
            kind: 'discard',
            batch: 'b-0001',
            keep: 0,
            title: 'Keep candidate 1 and discard the others?',
            body: '2 workspaces go, and cannot be recovered here:\n2. /repo/.notrecode/workspaces/t-attempt-1\n3. /repo/.notrecode/workspaces/t-attempt-2',
            confirmLabel: 'Discard the others',
          }),
        )
        .resolve(AskBestOf, BestOfMessage.ClickedDiscard({ batch: 'b-0001', keep: 0 }))
        .expectExact(KeepOthers.make({ batch: 'b-0001', keep: 0 }))
        .resolve(
          KeepOthers,
          BestOfMessage.Discarded({
            batch: 'b-0001',
            discarded: [
              { index: 1, threadId: 't-attempt-1', workspace: '/repo/.notrecode/workspaces/t-attempt-1', removed: true, reason: null },
              { index: 2, threadId: 't-attempt-2', workspace: '/repo/.notrecode/workspaces/t-attempt-2', removed: true, reason: null },
            ],
            kept: [0],
          }),
        )
        .expect(Locator.attr('id', 'best-of-notice'))
        .toHaveText(/Kept candidate 1: 2 workspaces removed\. Land the kept attempt from a terminal with notre landing enqueue <thread>\./)
        .expect(Locator.attr('data-discard', '1'))
        .toHaveText('2. workspace removed')
        .expect(Locator.attr('data-discard', '2'))
        .toHaveText('3. workspace removed')
    }),
  )

  it.effect('scene: a refused discard shows the recovery bestof.discard gave, verbatim', () =>
    Effect.gen(function* () {
      const reason =
        'workspaces.remove refused this workspace: it still holds a change nothing else keeps. Keep this attempt with `notre best-of discard b-0001 --keep 0`, or land its change with `notre landing enqueue <thread>` first.'
      const s = yield* openedBatch()
      s.click(Locator.attr('data-best-of-keep-one', '0'))
        .resolve(AskBestOf, BestOfMessage.ClickedDiscard({ batch: 'b-0001', keep: 0 }))
        .resolve(
          KeepOthers,
          BestOfMessage.Discarded({
            batch: 'b-0001',
            discarded: [
              { index: 1, threadId: 't-attempt-1', workspace: '/repo/.notrecode/workspaces/t-attempt-1', removed: true, reason: null },
              { index: 2, threadId: 't-attempt-2', workspace: '/repo/.notrecode/workspaces/t-attempt-2', removed: false, reason },
            ],
            kept: [0],
          }),
        )
        .expect(Locator.attr('id', 'best-of-notice'))
        .toHaveText(/Kept candidate 1: 1 workspace removed, 1 refused \(see below\)\./)
      s.expect(Locator.attr('data-discard', '2')).toHaveText(`3. kept: ${reason}`)
    }),
  )

  it.effect('scene: Cancel asks first, names the attempt it would stop, and cancels once', () =>
    Effect.gen(function* () {
      const running = comparison({
        candidates: [evidence(0, { state: 'running', diffstat: null, checks: null, usage: null }), notPassing, failed],
      })
      const s = yield* openedBatchOf(running)
      s.click(Locator.attr('data-best-of-action', 'cancel'))
        .expectExact(
          AskBestOf.make({
            kind: 'cancel',
            batch: 'b-0001',
            keep: 0,
            title: 'Cancel 1 attempt?',
            body: 'They stop now; their threads, runs and workspaces stay as evidence:\n1. t-attempt-0',
            confirmLabel: 'Cancel the attempts',
          }),
        )
        .resolve(AskBestOf, BestOfMessage.ClickedStop({ batch: 'b-0001' }))
        .expectExact(CancelBatch.make({ batch: 'b-0001' }))
        .resolve(CancelBatch, BestOfMessage.Cancelled({ batch: batch({ cancelledAt: 1_767_229_200_000 }), cancelled: ['r-0'] }))
        .expect(Locator.attr('id', 'best-of-notice'))
        .toHaveText('Cancelled 1 attempt: their threads and workspaces stay as evidence.')
        .expect(Locator.attr('data-best-of-cancelled', ''))
        .toHaveText('Cancelled 2026-01-01 01:00: nothing of this batch still runs.')
        .expect(Locator.attr('data-best-of-action', 'cancel'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: two panels keep their own pick, so one chooses without the other (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const one = yield* openedBatch()
      const two = yield* openedBatch()
      // Each panel asks about its own pick: one keeps candidate 1, the other candidate 3, and neither question is the other's.
      one.click(Locator.attr('data-best-of-keep-one', '0')).expectExact(
        AskBestOf.make({
          kind: 'discard',
          batch: 'b-0001',
          keep: 0,
          title: 'Keep candidate 1 and discard the others?',
          body: '2 workspaces go, and cannot be recovered here:\n2. /repo/.notrecode/workspaces/t-attempt-1\n3. /repo/.notrecode/workspaces/t-attempt-2',
          confirmLabel: 'Discard the others',
        }),
      )
      two.expectNone()
      two.click(Locator.attr('data-best-of-keep-one', '2')).expectExact(
        AskBestOf.make({
          kind: 'discard',
          batch: 'b-0001',
          keep: 2,
          title: 'Keep candidate 3 and discard the others?',
          body: '2 workspaces go, and cannot be recovered here:\n1. /repo/.notrecode/workspaces/t-attempt-0\n2. /repo/.notrecode/workspaces/t-attempt-1',
          confirmLabel: 'Discard the others',
        }),
      )
      one.resolve(AskBestOf, BestOfMessage.ClickedAbort())
      two.resolve(AskBestOf, BestOfMessage.ClickedAbort())
    }),
  )

  it.effect('scene: a failed read says why and draws no empty state that claims there is nothing', () =>
    Effect.gen(function* () {
      // The read the panel opens with answers a failure instead of a list.
      const after = yield* opened(BestOfMessage.Failed({ message: 'bestof.list failed: the store is locked' }))
      after.expect(Locator.attr('id', 'best-of-error')).toHaveAttribute('role', 'alert')
      after.expect(Locator.attr('id', 'best-of-error')).toHaveText('bestof.list failed: the store is locked')
      after.expect(Locator.attr('id', 'best-of-empty')).toBeAbsent()
    }),
  )
})
