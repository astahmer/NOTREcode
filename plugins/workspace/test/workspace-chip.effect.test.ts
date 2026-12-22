// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { OperationDenied } from '@notrecode/kernel/errors'
import { Effect, Stream } from 'effect'
import { AskConfirm, enqueueThread, Land, Load, Message, TurnLandNoDeps, WorkspaceChipNoDeps } from '../src/ui/workspace-chip.ts'

/**
 * Owner rounds 38 and 44: the header keeps only Land, while there are revisions to land, behind the same confirmation the
 * Workspaces panel asks (its body lists what lands, names the workspace and says nothing is pushed); where the thread
 * works is the context column's to say.
 */

const revisions = [
  { changeId: 'k1', description: 'feat: the app is ready' },
  { changeId: 'k2', description: 'fix: the flaky test\nsecond line, not in the confirmation' },
]

const where = (
  over: Partial<{
    name: string
    base: string
    ahead: number
    vcs: string
    revisions: ReadonlyArray<{ changeId: string; description: string; stats?: { files: number; additions: number; deletions: number } }>
  }> = {},
) => ({
  name: 'thread-t1',
  base: 'main',
  ahead: 2,
  vcs: 'jj',
  revisions,
  ...over,
})

const loaded = (over: Parameters<typeof where>[0] = {}) => Message.Loaded({ thread: 't1', where: where(over) })

const land = Locator.attr('data-land', '2')

/**
 * A page whose `landing.enqueue` answers `denial` and nothing else: what a server too busy, a member without access or an
 * install without the queue each send back.
 */
const refusesEnqueue = (denial: OperationDenied): KernelClient['Service'] => ({
  participant: { id: 'alice', kind: 'human' },
  invoke: () => Effect.die('Land calls landing.enqueue by id'),
  invokeById: () => Effect.fail(denial),
  stream: () => Stream.empty,
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

/** The question the Land button asks: what the person reads before anything moves. */
const landAsk = AskConfirm.make({
  title: 'Land 2 revisions into main?',
  body: "feat: the app is ready\nfix: the flaky test\n\nFrom this thread's own workspace (jj). Queues it for main: rebased, checked, then landed.",
  confirmLabel: 'Land',
})

describe('the header Land', () => {
  it.effect('the header draws only Land, with the revisions to land', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      s.expect(land).toHaveText('2 to land')
      s.expect(land).toHaveAttribute('aria-label', 'Land 2 revisions into main')
    }),
  )

  it.effect('pressing Land asks, a Confirm queues, shows the queued entry, and the chip reads again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      s.click(land).expectExact(landAsk)
      s.resolve(AskConfirm, Message.Confirmed()).expectExact(Land.make({ thread: 't1' }))
      // The write in flight is the button's state: it says so and cannot be pressed again.
      s.expect(land).toHaveAttribute('aria-busy', 'true')
      s.expect(land).toHaveAttribute('disabled', '')
      s.resolve(Land, Message.Queued({ status: 'queued' })).expectExact(Load.make())
      s.resolve(Load, loaded({ ahead: 0, revisions: [] }))
      s.expect(Locator.attr('data-land', '0')).toBeAbsent()
      s.expect(land).toBeAbsent()
    }),
  )

  it.effect('shows what landing.enqueue answered: the queued entry, with no helper text', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      s.click(land).expectExact(landAsk)
      s.resolve(AskConfirm, Message.Confirmed()).expectExact(Land.make({ thread: 't1' }))
      s.resolve(Land, Message.Queued({ status: 'queued' })).expectExact(Load.make())
      s.resolve(Load, loaded())
      s.expect(Locator.attr('data-land-notice', '')).toHaveText('Queued')
      s.expect(Locator.attr('data-land-error', '')).toBeAbsent()
      s.expect(land).toHaveAttribute('data-tip', 'Queued')
      s.expect(land).toHaveAttribute('aria-busy', 'false')
    }),
  )

  it.effect('a Cancel lands nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      s.click(land).expectExact(landAsk)
      s.resolve(AskConfirm, Message.Cancelled()).expectNone()
      s.expect(land).toHaveAttribute('aria-busy', 'false')
    }),
  )

  it.effect('shows the refusal enqueue answered and keeps the button, so the person can fix it and Land again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      s.click(land).expectExact(landAsk)
      s.resolve(AskConfirm, Message.Confirmed()).expectExact(Land.make({ thread: 't1' }))
      s.resolve(Land, Message.Failed({ message: 'The landing queue is not configured.' })).expectNone()
      s.expect(Locator.attr('data-land-error', '')).toHaveText('The landing queue is not configured.')
      s.expect(land).toExist()
      s.expect(land).toHaveAttribute('aria-busy', 'false')
    }),
  )

  it.effect('Land queues the thread through landing.enqueue', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
      const client: KernelClient['Service'] = {
        participant: { id: 'alice', kind: 'human' },
        invoke: () => Effect.die('Land calls landing.enqueue by id'),
        invokeById: (operation, input) =>
          Effect.sync(() => {
            calls.push({ operation, input })
            return { integration: { id: 'e1234567-0000-0000-0000-000000000000', status: 'queued' } }
          }),
        stream: () => Stream.empty,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      }
      const answer = yield* enqueueThread({ client, thread: 't1' })
      assert.deepStrictEqual(calls, [{ operation: 'landing.enqueue', input: { source: 'thread', thread: 't1' } }])
      assert.deepStrictEqual(answer, Message.Queued({ status: 'queued' }))
    }),
  )

  it.effect('Land with no landing queue says how to turn it on, not that the server refused', () =>
    Effect.gen(function* () {
      const client: KernelClient['Service'] = {
        participant: { id: 'alice', kind: 'human' },
        invoke: () => Effect.die('Land calls landing.enqueue by id'),
        // What the server answers once the queue's plugin is off: no such operation, refused like an unexposed one.
        invokeById: () =>
          Effect.fail(
            new OperationDenied({
              operationId: 'landing.enqueue',
              by: 'transport',
              reason: 'landing.enqueue is not exposed by this server',
              hint: 'Add landing.enqueue to server.expose with `notre config set server.expose …`, or call it in-process.',
            }),
          ),
        stream: () => Stream.empty,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      }
      const answer = yield* enqueueThread({ client, thread: 't1' })
      assert.deepStrictEqual(answer, Message.Failed({ message: 'The landing queue is off. Turn on integration-queue in Settings to land.' }))
    }),
  )

  /**
   * Only a missing queue means the queue is off. A member the project does not admit and a connection already at its
   * in-flight limit are denials of their own: they keep the server's reason and hint (`describeError`), never the
   * Settings sentence, which would send the person to fix the one thing that is not wrong.
   */
  it.effect('a member without access says the members’ refusal, not that the queue is off', () =>
    Effect.gen(function* () {
      const denial = new OperationDenied({
        operationId: 'landing.enqueue',
        by: 'members/access',
        reason: 'you are not a member of this project',
        hint: 'Ask an owner or admin of the organization for access (notre members add / notre threads share), then retry.',
      })
      // The fixture proves the point: the page has words of its own for this denial, none of them about the queue.
      assert.notInclude(describeError(denial), 'landing queue is off')
      const answer = yield* enqueueThread({ client: refusesEnqueue(denial), thread: 't1' })
      assert.deepStrictEqual(answer, Message.Failed({ message: describeError(denial) }))
      assert.include(describeError(denial), 'you are not a member of this project')
    }),
  )

  it.effect('a connection at its in-flight limit says so, not that the queue is off', () =>
    Effect.gen(function* () {
      const denial = new OperationDenied({
        operationId: 'landing.enqueue',
        by: 'transport/limits',
        reason: 'this connection already runs 4 requests, its limit',
        hint: 'Wait for a running call or stream to finish (or cancel one), then retry; or raise server.maxInFlight on the server.',
      })
      assert.notInclude(describeError(denial), 'landing queue is off')
      const answer = yield* enqueueThread({ client: refusesEnqueue(denial), thread: 't1' })
      assert.deepStrictEqual(answer, Message.Failed({ message: describeError(denial) }))
      assert.include(describeError(denial), 'this connection already runs 4 requests, its limit')
    }),
  )

  it.effect('says nothing to land when the workspace sits on its base: the header draws nothing at all', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded({ ahead: 0, revisions: [] }))
      s.expect(Locator.attr('data-land')).toBeAbsent()
      s.expect(Locator.attr('data-workspace-chip', 'landed')).toExist()
    }),
  )

  it.effect('draws nothing for a thread that works in the project', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', where: null }))
      s.expect(Locator.attr('data-workspace-chip', 'none')).toExist()
    }),
  )
})

/**
 * VISION 5.18, dshfiles' turn-end land offer (`jj-integration` `LandPreview`): the newest finished turn ends with what it
 * left to land and the header's Land, one press from the answer just read. Same state, commands and question as the
 * header button: one landing path.
 */
describe('Land at the end of the turn', () => {
  const offer = Locator.attr('data-turn-land', 'offer')
  const turnLand = Locator.attr('data-turn-land-button', '2')

  it.effect('says what the turn left to land, and its Land asks the header question before it integrates', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnLandNoDeps, {})
      s.resolve(Load, loaded())
      s.expect(offer).toExist()
      s.expect(Locator.attr('data-turn-land-summary', '')).toHaveText('2 revisions to land into main')
      s.expect(turnLand).toHaveAttribute('aria-label', 'Land 2 revisions into main')
      s.click(turnLand).expectExact(landAsk)
      s.resolve(AskConfirm, Message.Confirmed()).expectExact(Land.make({ thread: 't1' }))
      s.expect(turnLand).toHaveAttribute('aria-busy', 'true')
      s.resolve(Land, Message.Queued({ status: 'queued' })).expectExact(Load.make())
      s.resolve(Load, loaded())
      // The offer stays while work is left and shows what enqueue answered.
      s.expect(Locator.attr('data-turn-land-notice', '')).toHaveText('Queued')
    }),
  )

  it.effect('opens the revisions it would land in place', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnLandNoDeps, {})
      s.resolve(Load, loaded())
      s.expect(Locator.attr('data-turn-land-revision')).toBeAbsent()
      s.click(Locator.attr('data-turn-land-summary', ''))
      s.expect(Locator.attr('data-turn-land-revision', 'k2')).toHaveText('k2fix: the flaky test')
    }),
  )

  it.effect('shows each revision’s diff stat and opens that revision’s diff in Review from its change id', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnLandNoDeps, {})
      s.resolve(
        Load,
        loaded({
          revisions: [{ changeId: 'k2', description: 'fix: the flaky test', stats: { files: 2, additions: 120, deletions: 5 } }, ...revisions.slice(0, 1)],
        }),
      )
      s.click(Locator.attr('data-turn-land-summary', ''))
      s.expect(Locator.inside(Locator.attr('data-turn-land-revision', 'k2'), Locator.attr('data-turn-land-stats', ''))).toHaveText('2 files · +120 −5')
      s.click(Locator.attr('data-turn-land-change', 'k2')).emitted(IslandEvents.OpenPanel({ kind: 'review', params: { threadId: 't1', revision: 'k2' } }))
    }),
  )

  it.effect('a refusal stays in sight under the offer with its next step', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnLandNoDeps, {})
      s.resolve(Load, loaded())
      s.click(turnLand).expectExact(landAsk)
      s.resolve(AskConfirm, Message.Confirmed()).expectExact(Land.make({ thread: 't1' }))
      s.resolve(Land, Message.Failed({ message: 'The landing queue is not configured.' }))
      s.expect(Locator.attr('data-turn-land-error', '')).toHaveText('The landing queue is not configured.')
    }),
  )

  it.effect('draws nothing when the turn left nothing to land, or the thread has no workspace', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnLandNoDeps, {})
      s.resolve(Load, loaded({ ahead: 0, revisions: [] }))
      s.expect(Locator.attr('data-turn-land', 'none')).toExist()
      const none = yield* HtmlScene.make(TurnLandNoDeps, {})
      none.resolve(Load, Message.Loaded({ thread: 't1', where: null }))
      none.expect(Locator.attr('data-turn-land', 'none')).toExist()
    }),
  )
})
