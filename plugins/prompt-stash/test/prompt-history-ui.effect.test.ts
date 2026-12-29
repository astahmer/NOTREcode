import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { PastPrompt } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'
import { excerptOf, HistoryMessage, PromptHistoryNoDeps, ReadAnchor, ReadHistory } from '../src/ui/history.ts'

/** The Prompt history popover: which page each step asks for, and what a pick tells the shell. The reads: `prompt-history.test.ts`; the keys and presses, which the kit's list takes: `prompt-history.system.test.ts`. */

const now = 1_800_000_000_000

const past = (index: number, text = `Prompt ${index}`): PastPrompt => ({
  id: `message-${index}`,
  thread: 'thread-1',
  title: 'Fix login',
  text,
  at: now - index * 3_600_000,
})
const many = (from: number, count: number) => Array.from({ length: count }, (_, index) => past(from + index))

const rows = Locator.attr('data-history-prompt')
const older = Locator.attr('data-history-older', '')
const empty = Locator.attr('data-history-empty', '')
const newest = ReadHistory.make({ search: '', cursor: null })
const closed = IslandEvents.RunCommand({ command: 'composer.popover', input: { item: '' } })
const page = (prompts: ReadonlyArray<PastPrompt>, next: string | null, first: boolean) => HistoryMessage.Read({ prompts, next, first, now })

const opened = Effect.fnUntraced(function* (prompts: ReadonlyArray<PastPrompt>, next: string | null) {
  const scene = yield* HtmlScene.make(PromptHistoryNoDeps, {})
  scene.expect(Locator.attr('data-history-loading', '')).toHaveCount(0)
  scene.resolve(ReadAnchor, HistoryMessage.GotAnchor({ anchor: 'card' }))
  scene.expect(Locator.attr('data-history-loading', '')).toHaveCount(1)
  scene.expectExact(newest)
  scene.resolve(ReadHistory, page(prompts, next, true))

  return scene
})

describe('Prompt history popover', () => {
  it.effect('puts the picked prompt after the draft, whole, and closes: nothing is sent', () =>
    Effect.gen(function* () {
      const text = 'Review the diff.\n\nThen say what a test would catch.'
      const story = yield* Story.make(PromptHistoryNoDeps, {})
      story.resolve(ReadAnchor, HistoryMessage.GotAnchor({ anchor: 'card' }))
      story.resolve(ReadHistory, page([past(1, text), past(2)], null, true))

      story
        .send(HistoryMessage.Picked({ id: 'message-1' }))
        .emitted(IslandEvents.RunCommand({ command: 'composer.type', input: { text, append: true, paragraph: true } }), closed)
      story.send(HistoryMessage.Dismissed()).emitted(closed)
    }),
  )

  it.effect('goes on by itself while a page is short, folds a text it holds, then offers older prompts', () =>
    Effect.gen(function* () {
      const scene = yield* opened(many(1, 5), 'cursor-1')
      scene.expectExact(ReadHistory.make({ search: '', cursor: 'cursor-1' }))
      scene.resolve(ReadHistory, page([past(90, 'Prompt 1'), ...many(6, 30)], 'cursor-2', false))
      scene.expect(rows).toHaveCount(35)

      scene.click(older)
      scene.expectExact(ReadHistory.make({ search: '', cursor: 'cursor-2' }))
      scene.resolve(ReadHistory, page(many(36, 1), null, false))
      scene.expect(rows).toHaveCount(36)
      scene.expect(older).toBeAbsent()
    }),
  )

  it.effect('stops after ten reads that found nothing, and says that older threads are left', () =>
    Effect.gen(function* () {
      const scene = yield* opened([], 'cursor-1')
      for (let read = 2; read <= 10; read += 1) scene.resolve(ReadHistory, page([], `cursor-${read}`, false))

      scene.expect(empty).toHaveText(/Older threads are not read yet\./u)
      scene.expect(older).toHaveCount(1)
    }),
  )

  it.effect('searches on the server, and leaves the rows alone for a space', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(PromptHistoryNoDeps, {})
      story.resolve(ReadAnchor, HistoryMessage.GotAnchor({ anchor: 'card' }))
      story.resolve(ReadHistory, page([past(1), past(2)], null, true))
      story.send(HistoryMessage.Typed({ value: 'deploy' })).expectExact(ReadHistory.make({ search: 'deploy', cursor: null }))
      story.resolve(ReadHistory, page([past(2)], null, true))
      assert.deepStrictEqual(story.model.prompts, [past(2)])

      // No read is asked for here: one left unanswered fails the story.
      story.send(HistoryMessage.Typed({ value: 'deploy ' }))
      assert.strictEqual(story.model.query, 'deploy ')
    }),
  )

  it.effect('takes no row of the search before while a new one is read, nor after it failed', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(PromptHistoryNoDeps, {})
      story.resolve(ReadAnchor, HistoryMessage.GotAnchor({ anchor: 'card' }))
      story.resolve(ReadHistory, page([past(1), past(2)], null, true))

      // Enter right after typing: the list highlights its first row by itself, so there must be none to take.
      story.send(HistoryMessage.Typed({ value: 'orders limit' }))
      assert.deepStrictEqual(story.model.prompts, [])
      story.send(HistoryMessage.Picked({ id: 'message-1' }))
      story.resolve(ReadHistory, HistoryMessage.Failed({ message: 'the server did not answer' }))
      assert.deepStrictEqual(story.model.prompts, [])
    }),
  )

  it.effect('says why a read failed, and tries again from the newest', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(PromptHistoryNoDeps, {})
      scene.resolve(ReadAnchor, HistoryMessage.GotAnchor({ anchor: 'card' }))
      scene.resolve(ReadHistory, HistoryMessage.Failed({ message: 'the server did not answer' }))
      scene.expect(Locator.attr('role', 'alert')).toHaveText(/The server did not answer\./u)

      scene.click(Locator.text('Retry'))
      scene.expectExact(newest)
      scene.resolve(ReadHistory, page([past(1)], null, true))
      scene.expect(rows).toHaveCount(1)
    }),
  )

  it('draws a prompt from its start, or around the first word searched when that lies deep', () => {
    assert.strictEqual(excerptOf('One\n\n\n  two', ''), 'One\ntwo')
    assert.strictEqual(excerptOf('Fix the login', 'login'), 'Fix the login')
    const deep = `${'filler words '.repeat(60)}then the needle at last`
    const drawn = excerptOf(deep, 'needle')
    assert.isTrue(drawn.startsWith('…') && drawn.includes('needle'), drawn)
    assert.isAtMost(drawn.length, 241)
  })

  it('declares a scene for each state, named for the plugin and none twice', () => {
    const ids = scenes.scenes.map(scene => scene.id)
    assert.strictEqual(new Set(ids).size, ids.length)
    assert.isTrue(ids.every(id => id.startsWith('prompt-stash-')))
    assert.includeMembers(
      scenes.scenes.map(scene => scene.state),
      ['loading', 'error', 'empty', 'populated', 'phone'],
    )
  })
})
