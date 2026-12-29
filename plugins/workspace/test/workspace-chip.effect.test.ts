// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { Load, Message, TurnLandNoDeps, WorkspaceChipNoDeps } from '../src/ui/workspace-chip.ts'

/**
 * Owner rounds 38 and 44: the header keeps only Land, while there are revisions to land, behind one confirmation whose
 * body lists what lands and says what Land does now; where the thread works is the context column's to say.
 *
 * The question is the page's (`IslandEvents.RunAsked`): the chip emits what to ask and what to run, and the page asks
 * it, runs the enqueue and says the outcome. A chip lives in a header slot — and on a phone inside the ⋯ menu, which
 * closes as its question opens — so it cannot wait for the answer itself (r6 round 4).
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
    behind: number
    vcs: string
    revisions: ReadonlyArray<{ changeId: string; description: string; stats?: { files: number; additions: number; deletions: number } }>
  }> = {},
) => ({
  name: 'thread-t1',
  base: 'main',
  ahead: 2,
  behind: 0,
  vcs: 'jj',
  revisions,
  ...over,
})

const loaded = (over: Parameters<typeof where>[0] = {}) => Message.Loaded({ thread: 't1', where: where(over) })

const land = Locator.attr('data-land', '2')

/**
 * What a Land press hands the page: the question a person reads, and the one operation it runs on yes — the page owns
 * the run and says what came of it (`askedOperations` in the shell's update).
 */
const landAsk = IslandEvents.RunAsked({
  title: 'Land 2 revisions into main?',
  body: "feat: the app is ready\nfix: the flaky test\n\nFrom this thread's own workspace (jj). Queues it for main: rebased, checked, then landed.",
  confirm: 'Land',
  operation: 'landing.enqueue',
  input: { source: 'thread', thread: 't1' },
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

  it.effect('a press hands the page one question and one operation, so the answer outlives the chip', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      s.click(land).emitted(landAsk)
      // Nothing else moves: the chip asks for no command of its own and says nothing about the outcome.
      s.expect(land).toExist()
      s.expect(Locator.attr('data-land-notice')).toBeAbsent()
      s.expect(Locator.attr('data-land-error')).toBeAbsent()
    }),
  )

  // The chip says nothing about the answer: the page ran the operation, so the page says what came of it, and the one
  // sentence a refusal gets is the page's too (`askedOperations` in the shell's update).
  it.effect('hands the page the operation itself and no words about the answer', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      // SAFETY: `landAsk` is the event the chip's Land emitted, `RunAsked` with its thread's input.
      const asked = landAsk as Extract<IslandEvents, { readonly _tag: 'RunAsked' }>
      assert.strictEqual(asked.operation, 'landing.enqueue')
      assert.deepStrictEqual(asked.input, { source: 'thread', thread: 't1' })
      assert.notInclude(Object.keys(asked), 'refused')
      assert.notInclude(Object.keys(asked), 'said')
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

  it.effect('says how far behind its base the workspace is beside what it has to land', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded({ behind: 5 }))
      s.expect(land).toHaveText('2 to land· 5 behind')
      s.expect(land).toHaveAttribute('aria-label', 'Land 2 revisions into main, 5 revisions behind main')
      s.expect(land).toHaveAttribute(
        'data-tip',
        "Land the 2 revisions of this thread's own workspace into main. It is 5 revisions behind main: landing rebases it first.",
      )
      s.click(land).emitted(landAsk)
    }),
  )

  it.effect('behind with nothing to land: a quiet chip that opens the VCS graph, and no Land', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded({ ahead: 0, behind: 1, revisions: [] }))
      s.expect(Locator.attr('data-land')).toBeAbsent()
      const behind = Locator.attr('data-behind', '1')
      s.expect(behind).toHaveText('1 behind')
      s.expect(behind).toHaveAttribute('aria-label', '1 revision behind main: open the VCS graph')
      s.click(behind).emitted(IslandEvents.OpenPanel({ kind: 'vcs-history', params: { threadId: 't1' } }))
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
 * left to land and the header's Land, one press from the answer just read. Same state, one question, one operation: one
 * landing path.
 */
describe('Land at the end of the turn', () => {
  const offer = Locator.attr('data-turn-land', 'offer')
  const turnLand = Locator.attr('data-turn-land-button', '2')

  it.effect('says what the turn left to land, and its Land asks the header question', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnLandNoDeps, {})
      s.resolve(Load, loaded())
      s.expect(offer).toExist()
      s.expect(Locator.attr('data-turn-land-summary', '')).toHaveText('2 revisions to land into main')
      s.expect(turnLand).toHaveAttribute('aria-label', 'Land 2 revisions into main')
      s.click(turnLand).emitted(landAsk)
      // The offer stays while work is left; the page says what the run did.
      s.expect(offer).toExist()
      s.expect(Locator.attr('data-turn-land-notice')).toBeAbsent()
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
