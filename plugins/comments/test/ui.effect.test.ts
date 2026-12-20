// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { Comment } from '@notrecode/comments/contracts'
import { IslandEvents } from '@notrecode/web-plugin'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Effect } from 'effect'
import { CommentsMessage, Configure, commentsComponent, facePeopleOf, Popover, quoteOf, WriteComment } from '../src/ui/message.ts'
import { messageComments, pageCommands, toolComments } from '../src/ui-metadata.ts'

/**
 * The Comment island drawn from data: what each person sees beside a message (nothing, Comment, a count of open
 * discussions), the popover's discussions, and every write as a typed command whose answer returns through the watch.
 */

const author = (id: string, name: string) => ({ id, kind: 'human' as const, installation: null, name })

const comment = (id: string, over: Partial<Comment> = {}): Comment => ({
  id,
  thread: 't1',
  anchor: { kind: 'message', id: 'm1', excerpt: 'Use a queue for the retries', rev: '' },
  anchorState: 'current',
  parent: null,
  author: author('guest:inv:1', 'Lee'),
  text: `comment ${id}`,
  createdAt: 1_000,
  editedAt: null,
  resolvedAt: null,
  resolvedBy: null,
  ...over,
})

const watched = (comments: ReadonlyArray<Comment>, canComment: boolean, may: { readonly editable?: ReadonlyArray<string>; readonly canSend?: boolean } = {}) =>
  CommentsMessage.Watched({ answer: { thread: 't1', comments, canComment, editable: may.editable ?? [], canSend: may.canSend ?? false }, now: 61_000 })

const trigger = Locator.attr('data-comments', 'open')
const popover = Locator.attr('data-comments', 'popover')
const field = Locator.attr('data-comments', 'field')

const scene = Effect.gen(function* () {
  const s = yield* HtmlScene.make(commentsComponent, {})

  s.expectHas(Configure.make())
  s.resolve(Configure, CommentsMessage.Configured({ threadId: 't1', anchorKind: 'message', anchorId: 'm1', excerpt: 'Use a queue for the retries' }))
  return s
})

describe('the Comment island', () => {
  it('sits beside the message time, and its writes are page commands', () => {
    assert.strictEqual(messageComments.slot, 'timeline.message.meta')
    assert.deepStrictEqual(messageComments.after, ['timestamps.message'])
    // M13: the same island sits in a tool row's meta, after the row's own summary.
    assert.strictEqual(toolComments.slot, 'timeline.tool.meta')
    assert.deepStrictEqual(toolComments.source, messageComments.source)
    assert.deepStrictEqual(
      pageCommands.map(command => command.id),
      ['page.comments.add', 'page.comments.resolve', 'page.comments.edit'],
    )
  })

  it.effect('draws Comment for a commenter, nothing for a viewer with nothing to read, and a viewer reads without a field', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.expect(trigger).toBeAbsent()
      s.subscription('comments', watched([], true))
      s.expect(trigger).toHaveAttribute('aria-label', 'Comment')
      s.click(trigger)
      s.expectMount(Popover({}))
      s.expect(Locator.attr('data-comments-excerpt', '')).toHaveText('Use a queue for the retries')
      // Notion's and Linear's empty card: the quote and a one-line field, no "No comments yet" body.
      s.expect(Locator.text('No comments yet')).toBeAbsent()
      s.expect(field).toHaveAttribute('placeholder', 'Add a comment…')
      s.expect(field).toHaveAttribute('rows', '1')
      s.expect(Locator.attr('data-comments', 'audience')).toHaveText('Only people see comments, not the agent')
      s.expect(Locator.attr('data-comments', 'send')).toHaveAttribute('aria-label', 'Send comment')
      s.expect(Locator.attr('data-comments', 'send')).toHaveAttribute('disabled', '')
      s.type(field, 'why a queue?')
      s.expect(Locator.attr('data-comments', 'send')).toHaveAttribute('disabled', false)

      const viewer = yield* scene
      viewer.subscription('comments', watched([], false))
      viewer.expect(trigger).toBeAbsent()
      viewer.subscription('comments', watched([comment('c1'), comment('c9', { anchor: { kind: 'message', id: 'm2', excerpt: '', rev: '' } })], false))
      viewer.expect(trigger).toHaveText('1')
      viewer.expect(trigger).toHaveAttribute('aria-label', '1 open comment')
      viewer.click(trigger)
      viewer.expectMount(Popover({}))
      viewer.expect(Locator.attr('data-comment', 'c1')).toExist()
      viewer.expect(Locator.attr('data-comment', 'c9')).toBeAbsent()
      viewer.expect(field).toBeAbsent()
      viewer.expect(Locator.attr('data-discussion-resolve', 'resolve')).toBeAbsent()
    }),
  )

  it.effect('opens the discussions under the message words; Enter comments, Reply replies, Resolve resolves and Reopen reopens', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription('comments', watched([comment('c1'), comment('c2', { parent: 'c1', author: author('owner', 'Sam'), text: 'a lock blocks' })], true))
      s.click(trigger)
      s.expectMount(Popover({}))
      s.expect(popover).toExist()
      s.expect(Locator.attr('data-comments-excerpt', '')).toHaveText('Use a queue for the retries')
      s.expect(Locator.attr('data-comment', 'c2')).toHaveText('Sam1m agoa lock blocks')

      s.type(field, '  @Sam why not?  ')
      s.keydown(field, 'Enter')
      s.expectHas(WriteComment.make({ threadId: 't1', write: { _tag: 'Add', anchorKind: 'message', anchorId: 'm1', text: '@Sam why not?', replyTo: null } }))
      s.resolve(WriteComment, CommentsMessage.Answered({ cleared: true }))
      s.expect(field).toHaveValue('')

      s.click(Locator.attr('data-discussion-reply', 'c1'))
      s.expect(Locator.attr('data-comments', 'replying')).toHaveText('Replying to Lee×')
      s.expect(field).toHaveAttribute('placeholder', 'Reply to Lee…')
      s.type(field, 'agreed')
      s.click(Locator.attr('data-comments', 'send'))
      s.expectHas(WriteComment.make({ threadId: 't1', write: { _tag: 'Add', anchorKind: 'message', anchorId: 'm1', text: 'agreed', replyTo: 'c1' } }))
      s.resolve(WriteComment, CommentsMessage.Answered({ cleared: true }))

      s.click(Locator.attr('data-discussion-resolve', 'resolve'))
      s.expectHas(WriteComment.make({ threadId: 't1', write: { _tag: 'Resolve', comment: 'c1', resolved: true } }))
      s.resolve(WriteComment, CommentsMessage.Answered({ cleared: false }))
      s.subscription('comments', watched([comment('c1', { resolvedAt: 2_000, resolvedBy: author('owner', 'Sam') })], true))
      s.expect(Locator.attr('data-discussion-resolved', '')).toHaveText('Resolved by Sam')
      // Folded to one line under the open discussions; a press opens its comments again.
      s.expect(Locator.attr('data-comment', 'c1')).toBeAbsent()
      s.click(Locator.attr('data-discussion-fold', 'show'))
      s.expect(Locator.attr('data-comment', 'c1')).toExist()
      s.expect(trigger).toHaveAttribute('aria-label', 'Comments, all resolved')
      s.click(Locator.attr('data-discussion-resolve', 'reopen'))
      s.expectHas(WriteComment.make({ threadId: 't1', write: { _tag: 'Resolve', comment: 'c1', resolved: false } }))
      s.resolve(WriteComment, CommentsMessage.Failed({ message: 'refused. Try again.' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText('refused. Try again.')

      s.click(Locator.attr('data-comments', 'close'))
      s.expect(popover).toBeAbsent()
    }),
  )

  it.effect('on a tool row comments on the call: its discussions only, and Enter sends the call id', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(commentsComponent, {})
      s.expectHas(Configure.make())
      s.resolve(Configure, CommentsMessage.Configured({ threadId: 't1', anchorKind: 'toolCall', anchorId: 'call-1', excerpt: 'shell.run' }))
      const onCall = comment('c3', { anchor: { kind: 'toolCall', id: 'call-1', excerpt: 'shell.run rm -rf build', rev: 'r' } })
      // A message comment that happens to share the id does not leak onto the call row.
      s.subscription('comments', watched([onCall, comment('c4', { anchor: { kind: 'message', id: 'call-1', excerpt: '', rev: '' } })], true))
      s.expect(trigger).toHaveText('1')
      s.click(trigger)
      s.expectMount(Popover({}))
      s.expect(Locator.attr('data-comment', 'c3')).toExist()
      s.expect(Locator.attr('data-comment', 'c4')).toBeAbsent()
      s.type(field, 'why rm?')
      s.keydown(field, 'Enter')
      s.expectHas(WriteComment.make({ threadId: 't1', write: { _tag: 'Add', anchorKind: 'toolCall', anchorId: 'call-1', text: 'why rm?', replyTo: null } }))
      s.resolve(WriteComment, CommentsMessage.Answered({ cleared: true }))
    }),
  )

  it.effect('marks a discussion whose anchor changed as Outdated and keeps its quote', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription('comments', watched([comment('c1', { anchorState: 'outdated' }), comment('c5', { text: 'fresh' })], true))
      s.click(trigger)
      s.expectMount(Popover({}))
      s.expect(Locator.attr('data-anchor-state', 'outdated')).toExist()
      s.expect(Locator.attr('data-discussion-outdated', '')).toHaveText('Outdated')
      s.expect(Locator.attr('data-anchor-state', 'current')).toExist()
      s.expect(Locator.attr('data-comments-excerpt', '')).toHaveText('Use a queue for the retries')
    }),
  )

  it.effect('lets the author edit her comment in place: Save sends the new words, Cancel keeps the old, and it then reads edited', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription(
        'comments',
        watched([comment('c1', { text: 'why a queue' }), comment('c2', { parent: 'c1', author: author('owner', 'Sam'), text: 'a lock blocks' })], true, {
          editable: ['c1'],
        }),
      )
      s.click(trigger)
      s.expectMount(Popover({}))
      // Only the comment the server says is hers offers Edit: never Sam's reply.
      s.expect(Locator.attr('data-comment-edit', 'c1')).toHaveText('Edit')
      s.expect(Locator.attr('data-comment-edit', 'c2')).toBeAbsent()
      s.expect(Locator.attr('data-comment-edited', '')).toBeAbsent()

      s.click(Locator.attr('data-comment-edit', 'c1'))
      const editor = Locator.attr('data-comment-editor', 'c1')
      s.expect(editor).toHaveValue('why a queue')
      s.click(Locator.attr('data-comment-edit-cancel', 'c1'))
      s.expect(editor).toBeAbsent()
      s.expect(Locator.attr('data-comment', 'c1')).toHaveText('Lee1m agoEditwhy a queue')

      s.click(Locator.attr('data-comment-edit', 'c1'))
      s.type(editor, '  why a queue?  ')
      s.keydown(editor, 'Enter')
      s.expectHas(WriteComment.make({ threadId: 't1', write: { _tag: 'Edit', comment: 'c1', text: 'why a queue?' } }))
      s.resolve(WriteComment, CommentsMessage.Edited())
      s.expect(editor).toBeAbsent()
      s.subscription('comments', watched([comment('c1', { text: 'why a queue?', editedAt: 1_000 })], true, { editable: ['c1'] }))
      s.expect(Locator.attr('data-comment-edited', '')).toHaveText('edited')
      s.expect(Locator.attr('data-comment-edited', '')).toHaveAttribute('data-tip', 'Edited 1m ago')
      s.expect(Locator.attr('data-comment-text', '')).toHaveText('why a queue?')

      // An emptied comment is no edit: Save stays off and Enter sends nothing.
      s.click(Locator.attr('data-comment-edit', 'c1'))
      s.type(editor, '   ')
      s.expect(Locator.attr('data-comment-edit-save', 'c1')).toHaveAttribute('disabled', '')
      s.keydown(editor, 'Enter')
      s.expectNone()
      // Closing the card leaves the editor.
      s.click(Locator.attr('data-comments', 'close'))
      s.click(trigger)
      s.expectMount(Popover({}))
      s.expect(editor).toBeAbsent()
    }),
  )

  it.effect('a viewer sees the edited mark but neither Edit nor Quote', () =>
    Effect.gen(function* () {
      const s = yield* scene
      s.subscription('comments', watched([comment('c1', { editedAt: 2_000 })], false))
      s.click(trigger)
      s.expectMount(Popover({}))
      s.expect(Locator.attr('data-comment-edited', '')).toExist()
      s.expect(Locator.attr('data-comment-edit', 'c1')).toBeAbsent()
      s.expect(Locator.attr('data-comment-quote', 'c1')).toBeAbsent()
    }),
  )

  it.effect('Quote puts the comment in the composer as a blockquote, for who may write there, and sends nothing', () =>
    Effect.gen(function* () {
      const commenter = yield* scene
      commenter.subscription('comments', watched([comment('c1')], true))
      commenter.click(trigger)
      commenter.expectMount(Popover({}))
      commenter.expect(Locator.attr('data-comment-quote', 'c1')).toBeAbsent()

      const s = yield* scene
      s.subscription(
        'comments',
        watched(
          [
            comment('c1', { text: 'why a queue?\n\nlocks are simpler' }),
            comment('c2', { parent: 'c1', author: author('owner', 'Sam'), text: 'a lock blocks' }),
          ],
          true,
          { canSend: true },
        ),
      )
      s.click(trigger)
      s.expectMount(Popover({}))
      s.expect(Locator.attr('data-comment-quote', 'c2')).toHaveAttribute('aria-label', 'Quote Sam in the message box')
      s.click(Locator.attr('data-comment-quote', 'c1')).emitted(
        IslandEvents.RunCommand({
          command: 'composer.type',
          input: { text: '> **Lee** commented:\n> why a queue?\n>\n> locks are simpler\n\n', append: true, paragraph: true, thread: 't1' },
        }),
      )
      // The card closes so the message box, where the quote went, is in view; no comment was written.
      s.expect(popover).toBeAbsent()
      s.expectNone()
    }),
  )

  // M31: a comment's author wears the picture their profile has, as the timeline's author line and the Share sheet do.
  it.effect(
    "shows each person's profile picture beside their name once it is read; an agent, a person without one and a picture still loading keep the name alone",
    () =>
      Effect.gen(function* () {
        const agent = { id: 'agent:builder', kind: 'agent' as const, installation: null, name: 'builder' }
        const ada = { id: 'ada', kind: 'human' as const, installation: 'did:key:zAda', name: 'Ada' }
        const comments = [
          comment('c1'),
          comment('c2', { parent: 'c1', author: author('owner', 'Sam'), text: 'a lock blocks' }),
          comment('c3', { parent: 'c1', author: agent, text: 'noted' }),
          comment('c4', { parent: 'c1', author: ada, text: 'agreed' }),
          comment('c5', { parent: 'c1', author: author('owner', 'Sam'), text: 'then a queue' }),
        ]
        const people = [
          { id: 'guest:inv:1', installation: null },
          { id: 'owner', installation: null },
          { id: 'ada', installation: 'did:key:zAda' },
        ]
        assert.deepStrictEqual(facePeopleOf(comments), people, 'each person once, an agent never')
        const read = ProfilePictures.watch(people, pictures => CommentsMessage.Faces({ pictures })).key
        const face = (id: string) => Locator.inside(Locator.attr('data-comment', id), Locator.attr('data-comment-face', ''))
        const photo = (id: string) => Locator.inside(Locator.attr('data-comment', id), Locator.attr('data-part', 'photo'))

        const s = yield* scene
        s.subscription('comments', watched(comments, true))
        assert.deepStrictEqual(s.subscriptions, ['comments'], 'a closed card reads no face')
        s.click(trigger)
        s.expectMount(Popover({}))
        assert.deepStrictEqual(s.subscriptions, ['comments', read], 'an open card reads its people’s faces once')
        // Still loading: every byline reads as before.
        s.expect(Locator.attr('data-comment-face', '')).toBeAbsent()
        s.expect(Locator.attr('data-comment', 'c2')).toHaveText('Sam1m agoa lock blocks')

        s.subscription(read, CommentsMessage.Faces({ pictures: { 'owner@': 'data:image/png;base64,AA==', 'ada@did:key:zAda': 'data:image/png;base64,AB==' } }))
        s.expect(photo('c2')).toHaveAttribute('src', 'data:image/png;base64,AA==')
        s.expect(photo('c5')).toHaveAttribute('src', 'data:image/png;base64,AA==')
        s.expect(photo('c4')).toHaveAttribute('src', 'data:image/png;base64,AB==')
        s.expect(face('c2')).toHaveAttribute('aria-hidden', 'true')
        // The picture adds no words: the byline still reads the name, the time and the text.
        s.expect(Locator.attr('data-comment', 'c2')).toHaveText('Sam1m agoa lock blocks')
        s.expect(face('c1')).toBeAbsent()
        s.expect(face('c3')).toBeAbsent()

        // Closed and opened again: the faces read stay while the reopen reads them once more, and its answer replaces them,
        // so a picture removed meanwhile (Sam's) goes and a changed one (Ada's) shows.
        s.click(Locator.attr('data-comments', 'close'))
        assert.deepStrictEqual(s.subscriptions, ['comments'])
        s.click(trigger)
        s.expectMount(Popover({}))
        s.expect(photo('c2')).toHaveAttribute('src', 'data:image/png;base64,AA==')
        s.subscription(read, CommentsMessage.Faces({ pictures: { 'ada@did:key:zAda': 'data:image/png;base64,AC==' } }))
        s.expect(face('c2')).toBeAbsent()
        s.expect(Locator.attr('data-comment', 'c2')).toHaveText('Sam1m agoa lock blocks')
        s.expect(photo('c4')).toHaveAttribute('src', 'data:image/png;base64,AC==')
      }),
  )

  it('quotes a comment as a markdown blockquote under its author', () => {
    assert.strictEqual(quoteOf(comment('c1', { text: 'one' })), '> **Lee** commented:\n> one\n\n')
    assert.strictEqual(quoteOf(comment('c1', { text: '  a\r\n\nb  ' })), '> **Lee** commented:\n> a\n>\n> b\n\n')
  })
})
