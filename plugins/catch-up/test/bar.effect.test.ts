// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { Recap } from '@notrecode/catch-up/contracts'
import { BarMessage, CatchUpBarNoDeps, ReadRecap, Recaps, recapFacts, stillRunning } from '@notrecode/catch-up/ui/bar'
import { Landing } from '../src/ui/landing.ts'
import { sinceYouLeftRow } from '../src/ui-metadata.ts'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'

/**
 * The "Since you left" row of Status: it keeps what it read while the server is away, says nothing when nothing worth
 * reading came, and goes back to the line in the messages.
 */

const recap = (overrides: Partial<Recap> = {}): Recap => ({
  threadId: 't1',
  after: 3,
  messages: 4,
  turns: 2,
  toolCalls: 1,
  changedFiles: [],
  status: 'done',
  runId: 'r2',
  subagentsRunning: 0,
  lastAnswer: 'All done.',
  since: 1_000,
  complete: true,
  ...overrides,
})

const landed = (after: number) => BarMessage.Reported({ report: { _tag: 'Landed', seq: after } })

describe('the catch-up row', () => {
  it.effect('a recap that cannot be read again (the server restarting) keeps the row it drew', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CatchUpBarNoDeps, {})
      s.send(landed(3)).expectExact(ReadRecap.make({ after: 3 }))
      s.resolve(ReadRecap, BarMessage.GotRecap({ recap: recap() }))
      s.send(BarMessage.Reported({ report: { _tag: 'Grew' } })).expectExact(ReadRecap.make({ after: 3 }))
      s.resolve(ReadRecap, BarMessage.RecapFailed({ message: 'TransportError: socket closed' }))
      assert.strictEqual(s.model.recap?.lastAnswer, 'All done.')
    }),
  )

  it.effect('is a row of Status that says what happened, and Show goes back to the line as Status closes', () =>
    Effect.gen(function* () {
      assert.strictEqual(sinceYouLeftRow.slot, 'thread.composer.dock')
      assert.isTrue(sinceYouLeftRow.folds, 'out of sight until Status is opened')
      const s = yield* HtmlScene.make(CatchUpBarNoDeps, {})
      const show = HtmlLocator.role('button', { name: 'Show the first new message' })
      s.mounted(Landing, { _tag: 'Landed', seq: 3 })
        .expectHas(ReadRecap.make({ after: 3 }))
        .resolve(ReadRecap, BarMessage.GotRecap({ recap: recap() }))
      s.expect(Locator.attr('data-catch-up', 'recap')).toHaveText('Since you left · 2 turns · 1 tool call · done — All done.')
      s.expect(show).toBeAbsent()
      s.mounted(Landing, { _tag: 'Scrolled', dividerAbove: true })
      s.click(show).emitted(IslandEvents.RunCommand({ command: 'thread.status', input: { open: false } }))
    }),
  )

  // Owner 2026-12-14: "Since you left · 1 turn" over nothing while only a background subagent ran.
  it.effect('a recap with nothing to read draws no row', () =>
    Effect.sync(() => {
      assert.isFalse(Recaps.hasNews(recap({ messages: 3, turns: 1, toolCalls: 0, changedFiles: [], lastAnswer: '' })), 'step stamps only')
      assert.isTrue(Recaps.hasNews(recap()), 'an answer is news')
      assert.isTrue(Recaps.hasNews(recap({ turns: 0, messages: 1, toolCalls: 0, changedFiles: [], lastAnswer: '' })), "a person's message is news")
    }),
  )

  it.effect('a done turn whose subagents still run says so after its done, so the row never reads as all done', () =>
    Effect.sync(() => {
      assert.strictEqual(stillRunning(recap()), '')
      assert.strictEqual(stillRunning(recap({ subagentsRunning: 2 })), '2 subagents still running')
      assert.strictEqual(stillRunning(recap({ status: 'failed', subagentsRunning: 1 })), '', 'a failed turn says failed, nothing more')
    }),
  )

  it('counts past the pages read are a floor', () => {
    assert.deepStrictEqual(recapFacts(recap({ complete: false, turns: 1 })), ['1+ turns', '1+ tool calls'])
  })
})
