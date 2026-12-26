// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { FollowAnswer, Ask, LoadSideChat, Promote, SideChatMessage, SideChatNoDeps } from '../src/ui/side-chat.ts'

/**
 * The side-chat panel (VISION 3.24): it opens the thread's side chat, asks a question in it, follows the answer, and copies
 * one chosen answer into the thread. What it never does is post into the thread on its own — every scene here reads or
 * asks the side thread only, and Promote is a separate button on one message.
 */

const button = (name: string) => HtmlLocator.role('button', { name })

const composer = () => HtmlLocator.placeholder('Ask about this thread')

const inMessage = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-side-message', id), locator)

const loaded = (messages: ReadonlyArray<{ id: string; authorId: string; authorKind: string; text: string }>) =>
  SideChatMessage.Loaded({ sideThreadId: 'side-1', messages: [...messages], threadId: 't1' })

const answer = { id: 'm2', authorId: 'agent:default', authorKind: 'agent', text: 'Read line buffering, not the parser.' }

/** What the person asked. */
const question = { id: 'm1', authorId: 'alice', authorKind: 'human', text: 'where should I look?' }

describe('Side chat on Effect UI', () => {
  it.effect('scene: a fresh side chat says what asking does and where the answer stays', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SideChatNoDeps, {})
      s.resolve(LoadSideChat, loaded([]))
        .expect(Locator.text('Ask anything about this thread: the answer stays here.'))
        .toExist()
        .expect(Locator.text('Knows this thread up to where it was opened, and only reads · side-1'))
        .toExist()
    }),
  )

  it.effect('scene: an answer is drawn with its author and a Promote button; a question has none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SideChatNoDeps, {})
      s.resolve(LoadSideChat, loaded([question, answer]))
        .expect(inMessage('m2', Locator.text('Read line buffering, not the parser.')))
        .toExist()
        .expect(inMessage('m2', Locator.text('agent:default')))
        .toExist()
        .expect(inMessage('m2', button('Promote')))
        .toExist()
        .expect(Locator.attr('data-promote'))
        .toHaveCount(1)
        .expect(inMessage('m1', button('Promote')))
        .toBeAbsent()
        .expect(inMessage('m1', Locator.text('where should I look?', { exact: true })))
        .toExist()
    }),
  )

  it.effect('scene: typing a question asks the side chat, follows the run, then reads the transcript', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SideChatNoDeps, {})
      s.resolve(LoadSideChat, loaded([]))
      s.type(composer(), 'where should I look?')
        .click(button('Ask'))
        .expectExact(Ask.make({ text: 'where should I look?' }))
        .resolve(Ask, SideChatMessage.Asked({ runId: 'run-1' }))
        .expectExact(FollowAnswer.make({ runId: 'run-1' }))
        .resolve(FollowAnswer, SideChatMessage.Settled())
        .expectExact(LoadSideChat)
        .resolve(LoadSideChat, loaded([answer]))
        .expect(Locator.text('Read line buffering, not the parser.'))
        .toExist()
    }),
  )

  it.effect('scene: Promote copies the chosen answer into the thread and says which note it made', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SideChatNoDeps, {})
      s.resolve(LoadSideChat, loaded([answer]))
        .click(inMessage('m2', button('Promote')))
        .expectExact(Promote.make({ messageId: 'm2' }))
        .resolve(Promote, SideChatMessage.Promoted({ noteId: 'note-9' }))
        .expect(Locator.text('Copied into the thread as note note-9.'))
        .toExist()
        .expectExact(LoadSideChat)
        .resolve(LoadSideChat, loaded([answer]))
    }),
  )

  it.effect('scene: a refused question shows the refusal as an alert and keeps the transcript', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SideChatNoDeps, {})
      s.resolve(LoadSideChat, loaded([answer]))
        .type(composer(), 'and then?')
        .click(button('Ask'))
        .resolve(Ask, SideChatMessage.Failed({ message: 'no model is configured for the side chat' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('no model is configured for the side chat')
        .expect(Locator.text('Read line buffering, not the parser.'))
        .toExist()
    }),
  )

  it.effect('story: the composer text and the busy state are the Model, and an empty question runs nothing', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SideChatNoDeps, {})
      s.resolve(LoadSideChat, loaded([]))
      // An empty box starts no question: submit is a no-op until something is typed.
      s.send(SideChatMessage.Submitted())
      assert.strictEqual(s.model.busy, false)
      s.send(SideChatMessage.Typed({ value: 'hello' }))
      assert.strictEqual(s.model.text, 'hello')
      s.send(SideChatMessage.Submitted())
      assert.strictEqual(s.model.busy, true)
      // Asking clears the box; the answer's run is followed, never polled.
      s.resolve(Ask, SideChatMessage.Asked({ runId: 'run-1' }))
      assert.strictEqual(s.model.text, '')
      s.resolve(FollowAnswer, SideChatMessage.Settled())
      s.resolve(LoadSideChat, loaded([answer]))
      assert.strictEqual(s.model.busy, false)
    }),
  )
})
