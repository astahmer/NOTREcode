import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Effect } from 'effect'
import type { ThreadDiff } from '../src/thread-diff.ts'
import Island, {
  Comment,
  discussionsOf,
  HighlightDiff,
  Review,
  ReviewNoDeps,
  ReviewMessage,
  LoadContext,
  LoadImage,
  LoadThreadDiff,
  MarkViewed,
  RevealHunk,
  reviewUrl,
} from '../src/ui/review.ts'

/** The highlighter's answer when it coloured nothing: the scenes below are about the diff, not its colours. */
const plain = ReviewMessage.Toned({ tones: {} })
import { reviewPanel } from '../src/ui-metadata.ts'

/**
 * Review is the reviews plugin's own panel kind (audit finding 3): one per thread, read from the panel's `threadId`, contributed
 * from its `./ui/review` island under the id layouts and links already name, so the page carries none of it.
 */

describe('Review is the reviews plugin’s panel', () => {
  it('is a per-thread panel kind drawn by the plugin’s island', () => {
    assert.deepInclude(reviewPanel, { plugin: 'reviews', id: 'review', multiple: true })
    assert.deepStrictEqual(reviewPanel.params, ['threadId', 'revision'])
    assert.deepStrictEqual(reviewPanel.source, { _tag: 'Island', module: '@notrecode/reviews/ui/review' })
    assert.strictEqual(Island.component, Review)
  })

  // Writing-plugins rule 7: two panels of the kind (two threads) keep their own read and their own failure.
  it.effect('two panels keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      const second = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      first.resolve(LoadThreadDiff, ReviewMessage.Failed({ message: 'boom' }))
      second
        .resolve(
          LoadThreadDiff,
          ReviewMessage.Loaded({
            comments: [],
            diff: {
              threadId: 't2',
              base: '',
              source: 'none',
              files: [],
              stats: { files: 0, additions: 0, deletions: 0, binary: 0 },
              repos: [],
              truncated: false,
              note: '',
            },
          }),
        )
        .resolve(HighlightDiff, plain)
      first.expect(HtmlLocator.role('alert')).toExist()
      second.expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})

const fileOf = (path: string, fingerprint: string, viewed: boolean): ThreadDiff['files'][number] => ({
  path,
  oldPath: null,
  status: 'modified',
  additions: 1,
  deletions: 0,
  binary: false,
  fingerprint,
  viewed,
  hunks: [
    {
      header: '@@ -1 +1,2 @@',
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 2,
      lines: [
        { kind: 'context', text: 'base', oldLine: 1, newLine: 1 },
        { kind: 'add', text: 'more', oldLine: null, newLine: 2 },
      ],
    },
  ],
})

const twoFiles = (viewed: { readonly a: boolean; readonly b: boolean }): ThreadDiff => ({
  threadId: 't1',
  base: 'abc',
  source: 'jj',
  files: [fileOf('a.ts', 'fa', viewed.a), fileOf('b.ts', 'fb', viewed.b)],
  stats: { files: 2, additions: 2, deletions: 0, binary: 0 },
  repos: [],
  truncated: false,
  note: null,
})

// Blind council 2026-12-06: in the split layout an added line was the row's only cell, so the grid put it in the old
// (left) column. GitHub's split view keeps the old cell empty beside an added line.
describe('The split layout', () => {
  it.effect('an added line sits in the new column, beside an empty old cell', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: { ...twoFiles({ a: false, b: false }), files: [fileOf('a.ts', 'fa', false)] } }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .click(Locator.attr('data-review-layout', 'split'))
        .expect(Locator.attr('data-kind', 'add'))
        .toHaveAttribute('data-side', 'new')
        .expect(Locator.attr('data-aside-empty', 'old'))
        .toExist()
        .expect(Locator.attr('data-aside', 'old'))
        .toHaveText('1 base')
    }),
  )
})

// A line comment is an annotation draft (plans/09-decisions.md): the line's words travel as its quote, the side with it,
// and the drafts already on a line draw under it; without the annotations plugin no input opens.
describe('line comments in the Review panel', () => {
  it.effect('writes a comment as an annotation draft quoting the line, and draws the drafts already on it', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(
        LoadThreadDiff,
        ReviewMessage.Loaded({
          comments: [{ id: 'd1', path: 'a.ts', startLine: 1, side: 'new', comment: 'keep the base' }],
          diff: twoFiles({ a: false, b: false }),
        }),
      )
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-comment', 'd1'))
        .toHaveText(/keep the base/u)
        .click(Locator.attr('aria-label', 'Comment on new line 2 of a.ts'))
        .type(Locator.attr('aria-label', 'Comment on this line'), 'why more?')
        .submit(Locator.attr('data-review-editor', ''))
        .expectHas(Comment.make({ threadId: 't1', file: 'a.ts', line: 2, side: 'new', text: 'more', body: 'why more?' }))
        .resolve(Comment, ReviewMessage.Commented())
        .resolve(
          LoadThreadDiff,
          ReviewMessage.Loaded({
            comments: [
              { id: 'd1', path: 'a.ts', startLine: 1, side: 'new', comment: 'keep the base' },
              { id: 'd2', path: 'a.ts', startLine: 2, side: 'new', comment: 'why more?' },
            ],
            diff: twoFiles({ a: false, b: false }),
          }),
        )
        .resolve(HighlightDiff, plain)
        .expect(Locator.attr('data-comment', 'd2'))
        .toHaveText(/why more\?/u)
    }),
  )

  it.effect('draws no comment hook without the annotations plugin: the lines are text, not buttons', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: null, diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-line', '2'))
        .toExist()
        .expect(Locator.attr('aria-label', 'Comment on new line 2 of a.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-comment-hook'))
        .toBeAbsent()
    }),
  )

  // Multiplayer M14 (D53): who comments is read from `threads.access`. A commenter (and a member, an owner) holds
  // `comment` and draws the hook; a viewer holds only `read` and draws none, and its drafts are never listed.
  it.effect('a commenter draws Comment on each changed line', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], rights: ['read', 'comment'], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .click(Locator.attr('aria-label', 'Comment on new line 2 of a.ts'))
        .expect(Locator.attr('data-review-editor', ''))
        .toExist()
    }),
  )

  it.effect('a viewer draws no Comment: its rights name no comment, so no line is a comment hook', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], rights: ['read'], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-line', '2'))
        .toExist()
        .expect(Locator.attr('aria-label', 'Comment on new line 2 of a.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-comment-hook'))
        .toBeAbsent()
    }),
  )
})

// Multiplayer M15: the people's discussions on lines (comments, M13's `path:line` anchor) read under the line they are
// on, for anyone who reads the thread, a viewer too; one whose line left the change reads under its file.
describe('people’s discussions in the Review panel', () => {
  it.effect('a discussion on a line reads under it with its author, Outdated once the line changed; one off the change under its file', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(
        LoadThreadDiff,
        ReviewMessage.Loaded({
          comments: null,
          rights: ['read'],
          discussions: [
            { id: 'c1', path: 'a.ts', line: 2, author: 'Lee', outdated: false, reply: false, text: 'Why more?' },
            { id: 'c2', path: 'a.ts', line: 2, author: 'Sam', outdated: false, reply: true, text: 'For the tests.' },
            { id: 'c3', path: 'a.ts', line: 1, author: 'Lee', outdated: true, reply: false, text: 'Keep the base' },
            { id: 'c4', path: 'a.ts', line: 40, author: 'Lee', outdated: false, reply: false, text: 'Far away' },
          ],
          diff: twoFiles({ a: false, b: false }),
        }),
      )
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-discussion', 'c1'))
        .toHaveText(/Lee.*Why more\?/u)
        .expect(Locator.attr('data-discussion', 'c2'))
        .toHaveText(/Sam.*For the tests\./u)
        .expect(Locator.attr('data-discussion', 'c3'))
        .toHaveText(/Lee.*Outdated.*Keep the base/u)
        .expect(Locator.attr('data-discussion', 'c4'))
        .toHaveText(/Line 40.*Far away/u)
        .expect(Locator.attr('data-comment-hook'))
        .toBeAbsent()
    }),
  )
})

// Multiplayer M37: a discussion's author shows their profile picture before their name, as the comment card does (D89):
// only for the person the comment names, by id and installation, never for an agent; the panel reads the faces once
// for the discussions it shows, and a later read replaces them.
describe('people’s faces in the Review panel’s discussions', () => {
  it('a comment carries who wrote it: a person by id and installation, an agent none', () => {
    const at = (
      id: string,
      author: { readonly id: string; readonly name: string | null; readonly kind?: string; readonly installation?: string | null },
      parent: string | null = null,
    ) => ({
      id,
      anchor: { kind: 'diffLine', id: 'a.ts:2' },
      anchorState: 'current',
      parent,
      author,
      text: id,
      resolvedAt: null,
    })
    assert.deepStrictEqual(
      discussionsOf([
        at('c1', { id: 'lee', kind: 'human', installation: null, name: 'Lee' }),
        at('c2', { id: 'ada', kind: 'human', installation: 'did:key:zAda', name: 'Ada' }, 'c1'),
        at('c3', { id: 'agent:builder', kind: 'agent', installation: null, name: 'builder' }, 'c1'),
        // An older comments plugin that names no installation: who it is cannot be told, so no face.
        at('c4', { id: 'sam', name: null }, 'c1'),
      ]).map(entry => [entry.id, entry.author, entry.person]),
      [
        ['c1', 'Lee', { id: 'lee', installation: null }],
        ['c2', 'Ada', { id: 'ada', installation: 'did:key:zAda' }],
        ['c3', 'builder', undefined],
        ['c4', 'sam', undefined],
      ],
    )
  })

  it.effect('each author’s picture is drawn before their name once read; an agent and a person without one keep the name', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      assert.deepStrictEqual(s.subscriptions, ['reviewUrl'], 'nothing read yet, no face to read')
      s.resolve(
        LoadThreadDiff,
        ReviewMessage.Loaded({
          comments: null,
          rights: ['read'],
          discussions: [
            { id: 'c1', path: 'a.ts', line: 2, author: 'Lee', person: { id: 'lee', installation: null }, outdated: false, reply: false, text: 'Why more?' },
            {
              id: 'c2',
              path: 'a.ts',
              line: 2,
              author: 'Ada',
              person: { id: 'ada', installation: 'did:key:zAda' },
              outdated: false,
              reply: true,
              text: 'Tests.',
            },
            { id: 'c3', path: 'a.ts', line: 2, author: 'builder', outdated: false, reply: true, text: 'Noted.' },
            { id: 'c4', path: 'a.ts', line: 2, author: 'Lee', person: { id: 'lee', installation: null }, outdated: false, reply: true, text: 'Ok.' },
          ],
          diff: twoFiles({ a: false, b: false }),
        }),
      )
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
      const read = ProfilePictures.watch(
        [
          { id: 'lee', installation: null },
          { id: 'ada', installation: 'did:key:zAda' },
        ],
        pictures => ReviewMessage.Faces({ pictures }),
      ).key
      assert.deepStrictEqual(s.subscriptions, ['reviewUrl', read], 'one read for the people the discussions name, each once')
      const photo = (id: string) => Locator.inside(Locator.attr('data-discussion', id), Locator.attr('data-part', 'photo'))
      s.expect(photo('c1')).toBeAbsent()

      s.subscription(read, ReviewMessage.Faces({ pictures: { 'lee@': 'data:image/png;base64,AA==' } }))
      s.expect(photo('c1')).toHaveAttribute('src', 'data:image/png;base64,AA==')
      s.expect(photo('c4')).toHaveAttribute('src', 'data:image/png;base64,AA==')
      s.expect(photo('c2')).toBeAbsent()
      s.expect(photo('c3')).toBeAbsent()
      // The picture adds no words: the line still reads the name, then the text.
      s.expect(Locator.attr('data-discussion', 'c1')).toHaveText(/^Lee.*Why more\?/u)

      // A later read is the whole answer: Lee removed his picture, Ada set one.
      s.subscription(read, ReviewMessage.Faces({ pictures: { 'ada@did:key:zAda': 'data:image/png;base64,AB==' } }))
      s.expect(photo('c1')).toBeAbsent()
      s.expect(photo('c2')).toHaveAttribute('src', 'data:image/png;base64,AB==')
    }),
  )
})

// GitHub's Viewed checkbox and dshfiles' `2/9 viewed` count: the mark names the version read, and the next file opens.
describe('Viewed files in the Review panel', () => {
  it.effect('the checkbox marks the version shown, counts the progress and moves on to the next unviewed file', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-review-progress'))
        .toHaveText('0 of 2 viewed')
        .click(Locator.attr('data-review-viewed', 'a.ts'))
        .expectExact(MarkViewed.make({ threadId: 't1', files: [{ path: 'a.ts', fingerprint: 'fa' }], viewed: true }))
        .expect(Locator.attr('data-review-progress'))
        .toHaveText('1 of 2 viewed')
        .expect(Locator.attr('data-file', 'a.ts'))
        .toHaveAttribute('data-viewed', 'true')
        // GitHub: a viewed file folds, and the next one left to read becomes the current one.
        .expect(Locator.attr('data-review-file', 'a.ts'))
        .toHaveAttribute('data-open', 'false')
        .expect(Locator.attr('data-review-panel'))
        .toHaveAttribute('data-review-current', 'b.ts')
        .expectMount(RevealHunk({ file: 'b.ts', hunk: 0, to: 'file', reveal: 1 }))
        .resolve(MarkViewed, ReviewMessage.MarkedViewed())
        // `v` is the panel's key for the same toggle, on the current file.
        .keydown(Locator.attr('data-review-hunks', 'b.ts'), 'v')
        .expectExact(MarkViewed.make({ threadId: 't1', files: [{ path: 'b.ts', fingerprint: 'fb' }], viewed: true }))
        .expect(Locator.attr('data-review-progress'))
        .toHaveText('2 of 2 viewed')
        .resolve(MarkViewed, ReviewMessage.MarkedViewed())
    }),
  )

  // Owner 2026-12-11: GitHub's "viewed" by reading, as an opt-in. A file scrolled past is marked only when the setting is on,
  // and it stays open where it is, so the lines being read never jump.
  it.effect('a file scrolled past is marked viewed only when reviews.markViewedOnScroll is on, and stays open', () =>
    Effect.gen(function* () {
      const viewedOf = (story: { readonly model: { readonly diff: ThreadDiff | null } }) =>
        story.model.diff?.files.filter(file => file.viewed).map(file => file.path)
      const off = yield* Story.make(ReviewNoDeps, {})
      off
        .resolve(reviewUrl.reading, reviewUrl.defaults)
        .resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
      off.send(ReviewMessage.ScrolledPast({ path: 'a.ts' }))
      assert.deepStrictEqual(viewedOf(off), [], 'off by default: scrolling marks nothing')
      const on = yield* Story.make(ReviewNoDeps, {})
      on.resolve(reviewUrl.reading, reviewUrl.defaults)
        .resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }), markViewedOnScroll: true }))
        .resolve(HighlightDiff, plain)
      on.send(ReviewMessage.ScrolledPast({ path: 'a.ts' })).expectExact(
        MarkViewed.make({ threadId: 't1', files: [{ path: 'a.ts', fingerprint: 'fa' }], viewed: true }),
      )
      assert.deepStrictEqual(viewedOf(on), ['a.ts'])
      assert.strictEqual(on.model.fold['a.ts'], true, 'it stays open where it is, so the lines being read never jump')
      on.resolve(MarkViewed, ReviewMessage.MarkedViewed())
      on.send(ReviewMessage.ScrolledPast({ path: 'a.ts' }))
      assert.deepStrictEqual(viewedOf(on), ['a.ts'], 'scrolling past it again marks nothing twice')
    }),
  )

  it.effect('unchecking clears the mark, and a failed write puts the mark back and says why', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: true, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'b.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-review-progress'))
        .toHaveText('1 of 2 viewed')
        .click(Locator.attr('data-review-viewed', 'a.ts'))
        .expectExact(MarkViewed.make({ threadId: 't1', files: [{ path: 'a.ts', fingerprint: 'fa' }], viewed: false }))
        .expect(Locator.attr('data-review-progress'))
        .toHaveText('0 of 2 viewed')
        .resolve(MarkViewed, ReviewMessage.ViewedFailed({ message: 'boom', paths: ['a.ts'], viewed: true }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('boom')
        .expect(Locator.attr('data-review-progress'))
        .toHaveText('1 of 2 viewed')
    }),
  )
})

const imageFile = (path: string, status: 'added' | 'deleted'): ThreadDiff['files'][number] => ({
  path,
  oldPath: null,
  status,
  additions: 0,
  deletions: 0,
  binary: true,
  fingerprint: `f-${path}`,
  viewed: false,
  hunks: [],
})

const withImages: ThreadDiff = {
  threadId: 't1',
  base: 'abc',
  source: 'jj',
  files: [imageFile('shot.png', 'added'), fileOf('a.ts', 'fa', false), imageFile('old.gif', 'deleted')],
  stats: { files: 3, additions: 1, deletions: 0, binary: 2 },
  repos: [],
  truncated: false,
  note: null,
}

// GitHub and DSH's image-preview draw a changed image where a binary placeholder would be (VISION 5.17).
describe('Changed images in the Review panel', () => {
  it.effect('an added image is read from the thread workspace and drawn; a text file reads none', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: withImages }))
        .resolve(HighlightDiff, plain)
        .expectExact(LoadImage.make({ threadId: 't1', path: 'shot.png' }))
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .resolve(LoadImage, ReviewMessage.ImageLoaded({ path: 'shot.png', src: 'data:image/png;base64,iVBO', bytes: 2048 }))
        .expect(Locator.attr('data-review-image', 'shot.png'))
        .toHaveAttribute('src', 'data:image/png;base64,iVBO')
        .expect(Locator.attr('data-review-image-size'))
        .toHaveText('2.0 KiB')
        .expect(Locator.attr('data-review-image'))
        .toHaveCount(1)
    }),
  )

  it.effect('a deleted image keeps the binary note, and a failed read says why without an alert', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: withImages }))
        .resolve(HighlightDiff, plain)
        .expectExact(LoadImage.make({ threadId: 't1', path: 'shot.png' }))
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .resolve(LoadImage, ReviewMessage.ImageFailed({ path: 'shot.png', message: 'shot.png is over the size limit' }))
        .expect(Locator.attr('data-review-image-note'))
        .toHaveText('Image not drawn: shot.png is over the size limit')
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(Locator.attr('data-review-no-hunks'))
        .toHaveText('Binary file: no line to comment on.')
        .expect(Locator.attr('data-review-image'))
        .toBeAbsent()
    }),
  )
})

// r34 sweep: a thread with no workspace drew one raw line with a backticked command; it is an empty state now.
describe('A thread with no workspace', () => {
  it.effect('draws the panel empty state with the note in plain words, never a raw backticked command', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(
        LoadThreadDiff,
        ReviewMessage.Loaded({
          comments: [],
          diff: {
            ...twoFiles({ a: false, b: false }),
            source: 'none',
            files: [],
            stats: { files: 0, additions: 0, deletions: 0, binary: 0 },
            note: 'This thread has no workspace yet: create one with `notre workspaces create --thread t1`.',
          },
        }),
      )
        .resolve(HighlightDiff, plain)
        .expect(Locator.attr('data-review-empty'))
        .toExist()
        .expect(Locator.text('No workspace yet'))
        .toExist()
        .expect(Locator.text('This thread has no workspace yet: create one with notre workspaces create --thread t1.'))
        .toExist()
    }),
  )
})

/** A changed file's ⋯ (and its right click) lists the plugins' `file` entries, filled with its path and thread (A1). */
describe("a changed file's menu lists the plugins' entries", () => {
  it.effect('an entry draws under the file’s ⋯ and runs its page command with the path', () =>
    Effect.gen(function* () {
      pageMenuItems.provide(() => [
        {
          _tag: 'MenuItem',
          plugin: 'host-open',
          id: 'editor',
          menu: 'file',
          title: 'Open in editor',
          command: 'page.hostopen.path',
          input: { path: '{path}', threadId: '{threadId}' },
        },
      ])
      yield* Effect.addFinalizer(() => Effect.sync(() => pageMenuItems.provide(() => [])))
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .click(Locator.attr('data-file-menu', 'b.ts'))
        .expect(Locator.attr('data-file-menu-item', 'plugin:host-open/editor'))
        .toHaveText('Open in editor')
        .childEmit(Menu, 'file-menu', MenuEvents.Picked({ value: 'plugin:host-open/editor' }))
        .emitted(IslandEvents.RunCommand({ command: 'hostopen.path', input: { path: 'b.ts', threadId: 't1' } }))
        .expect(Locator.attr('data-file-menu-item', 'plugin:host-open/editor'))
        .toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('the diff head opens the file at the hunk `n` is on, through the opener a plugin declares for it', () =>
    Effect.gen(function* () {
      pagePathOpeners.provide(() => [
        {
          _tag: 'PathOpener',
          plugin: 'host-open',
          id: 'editor',
          title: 'Open in editor',
          command: 'page.hostopen.path',
          input: { thread: '{threadId}', path: '{path}', line: '{line}' },
        },
      ])
      yield* Effect.addFinalizer(() => Effect.sync(() => pagePathOpeners.provide(() => [])))
      const twoHunks: ThreadDiff = {
        ...twoFiles({ a: false, b: false }),
        files: [
          {
            ...fileOf('a.ts', 'fa', false),
            hunks: [
              ...fileOf('a.ts', 'fa', false).hunks,
              {
                header: '@@ -20,2 +21,3 @@',
                oldStart: 20,
                oldLines: 2,
                newStart: 21,
                newLines: 3,
                lines: [
                  { kind: 'context', text: 'x', oldLine: 20, newLine: 21 },
                  { kind: 'add', text: 'y', oldLine: null, newLine: 22 },
                ],
              },
            ],
          },
        ],
      }
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoHunks }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-review-open'))
        .toHaveAttribute('aria-label', 'Open in editor: a.ts:2')
        .click(Locator.attr('data-review-open'))
        .emitted(IslandEvents.RunCommand({ command: 'hostopen.path', input: { thread: 't1', path: 'a.ts', line: 2 } }))
        .keydown(Locator.attr('data-review-hunks', 'a.ts'), 'n')
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 1, to: 'hunk', reveal: 1 }))
        .click(Locator.attr('data-review-open'))
        .emitted(IslandEvents.RunCommand({ command: 'hostopen.path', input: { thread: 't1', path: 'a.ts', line: 22 } }))
    }).pipe(Effect.scoped),
  )

  it.effect('no open button while no plugin opens a path', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-review-open'))
        .toBeAbsent()
    }),
  )

  it.effect('no ⋯ while no plugin adds a file entry', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-file-menu', 'a.ts'))
        .toBeAbsent()
    }),
  )
})

const hunkAt = (newStart: number, lines: ThreadDiff['files'][number]['hunks'][number]['lines']): ThreadDiff['files'][number]['hunks'][number] => ({
  header: `@@ -${newStart},${lines.length} +${newStart},${lines.length} @@`,
  oldStart: newStart,
  oldLines: lines.filter(line => line.kind !== 'add').length,
  newStart,
  newLines: lines.filter(line => line.kind !== 'delete').length,
  lines,
})

const changed = (path: string, hunks: ThreadDiff['files'][number]['hunks']): ThreadDiff => ({
  ...twoFiles({ a: false, b: false }),
  files: [{ ...fileOf(path, `f-${path}`, false), hunks }],
})

// r54 (owner: "replicate the best"): GitHub's Files changed, Graphite and VS Code's SCM view.
describe('the Review panel reads like GitHub’s Files changed', () => {
  // Writing-plugins rule 7: two Review panels keep their own filter, folds and layout.
  it.effect('two panels keep their own presentation: a filter, a fold and Split in one leave the other as it was', () =>
    Effect.gen(function* () {
      const first = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      const second = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      first
        .resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
      second
        .resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
      first
        .type(Locator.attr('data-review-filter'), 'b.ts')
        .resolve(reviewUrl.writing, undefined)
        .expect(Locator.attr('data-review-file'))
        .toHaveCount(1)
        .click(Locator.attr('data-review-fold', 'b.ts'))
        .expect(Locator.attr('data-review-file', 'b.ts'))
        .toHaveAttribute('data-open', 'false')
        .click(Locator.attr('data-review-layout', 'split'))
      second
        .expect(Locator.attr('data-review-file'))
        .toHaveCount(2)
        .expect(Locator.attr('data-review-file', 'b.ts'))
        .toHaveAttribute('data-open', 'true')
        .expect(Locator.attr('data-review-layout', 'unified'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('the tree draws names under compacted folders with a status letter; each file head carries five diffstat squares', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(
        LoadThreadDiff,
        ReviewMessage.Loaded({
          comments: [],
          diff: {
            ...twoFiles({ a: false, b: false }),
            files: [fileOf('plugins/agen/src/loop.ts', 'f1', false), fileOf('plugins/agen/src/retry.ts', 'f2', false)],
          },
        }),
      )
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'plugins/agen/src/loop.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-dir', 'plugins/agen/src'))
        .toExist()
        .expect(Locator.attr('data-file', 'plugins/agen/src/loop.ts'))
        .toHaveText('loop.tsM')
        // The toolbar's and each file head's diffstat; the tree keeps one status letter per row.
        .expect(Locator.attr('data-blocks'))
        .toHaveCount(3)
        // A folder row folds its files away (GitHub's tree), and opens them again.
        .click(Locator.attr('data-dir-toggle', 'plugins/agen/src'))
        .expect(Locator.attr('data-file'))
        .toBeAbsent()
        .click(Locator.attr('data-dir-toggle', 'plugins/agen/src'))
        .expect(Locator.attr('data-file'))
        .toHaveCount(2)
    }),
  )

  it.effect('j and k walk the files, n walks the hunks on into the next file, each move revealed in the pane', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .keydown(Locator.attr('data-review-hunks', 'a.ts'), 'j')
        .expectMount(RevealHunk({ file: 'b.ts', hunk: 0, to: 'file', reveal: 1 }))
        .expect(Locator.attr('data-review-panel'))
        .toHaveAttribute('data-review-current', 'b.ts')
        .keydown(Locator.attr('data-review-hunks', 'b.ts'), 'k')
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 2 }))
        .keydown(Locator.attr('data-review-hunks', 'a.ts'), 'n')
        .expectMount(RevealHunk({ file: 'b.ts', hunk: 0, to: 'hunk', reveal: 3 }))
        .expect(Locator.attr('data-review-file', 'b.ts'))
        .toHaveAttribute('data-current', 'true')
    }),
  )

  it.effect('the filter keeps the matching files in the tree and the list, and Escape clears it', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .type(Locator.attr('data-review-filter'), 'zzz')
        .resolve(reviewUrl.writing, undefined)
        .expect(Locator.attr('data-review-note', 'no-match'))
        .toHaveText('No file matches.')
        .type(Locator.attr('data-review-filter'), 'a.')
        .resolve(reviewUrl.writing, undefined)
        .expect(Locator.attr('data-file'))
        .toHaveCount(1)
        .keydown(Locator.attr('data-review-filter'), 'Escape')
        .resolve(reviewUrl.writing, undefined)
        .expect(Locator.attr('data-file'))
        .toHaveCount(2)
    }),
  )

  it.effect('a changed line marks the words that changed against its pair, quietly tinting the rest', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(
        LoadThreadDiff,
        ReviewMessage.Loaded({
          comments: [],
          diff: changed('a.ts', [
            hunkAt(1, [
              { kind: 'delete', text: 'const limit = input.max ?? 20', oldLine: 1, newLine: null },
              { kind: 'add', text: 'const limit = input.max ?? defaultTurns', oldLine: null, newLine: 1 },
            ]),
          ]),
        }),
      )
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-word', 'delete'))
        .toHaveText('20')
        .expect(Locator.attr('data-word', 'add'))
        .toHaveText('defaultTurns')
    }),
  )

  it.effect("the lines read in the Files viewer's colours, a side at a time, with the changed words marked over them", () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      const hunk = hunkAt(1, [
        { kind: 'delete', text: 'const limit = 20', oldLine: 1, newLine: null },
        { kind: 'add', text: 'const limit = turns', oldLine: null, newLine: 1 },
        { kind: 'context', text: 'return limit', oldLine: 2, newLine: 2 },
      ])
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: changed('a.ts', [hunk]) }))
        // The old side carries the deleted line, the new side the added one; context reads on both, as in each file.
        .expectExact(
          HighlightDiff.make({
            sources: [
              { path: 'a.ts', keys: ['o1', 'o2'], text: 'const limit = 20\nreturn limit' },
              { path: 'a.ts', keys: ['n1', 'n2'], text: 'const limit = turns\nreturn limit' },
            ],
          }),
        )
        .resolve(
          HighlightDiff,
          ReviewMessage.Toned({
            tones: {
              'a.ts': {
                o1: [
                  { text: 'const', tone: 'keyword' },
                  { text: ' limit = ', tone: null },
                  { text: '20', tone: 'constant' },
                ],
                n1: [
                  { text: 'const', tone: 'keyword' },
                  { text: ' limit = turns', tone: null },
                ],
                // Tokens that no longer spell the line are dropped: it draws plain.
                n2: [{ text: 'return stale', tone: 'keyword' }],
              },
            },
          }),
        )
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.inside(Locator.attr('data-kind', 'delete'), Locator.attr('data-tone', 'keyword')))
        .toHaveText('const')
        // The changed word keeps its colour inside the quiet mark.
        .expect(Locator.inside(Locator.attr('data-word', 'delete'), Locator.attr('data-tone', 'constant')))
        .toHaveText('20')
        .expect(Locator.inside(Locator.attr('data-kind', 'add'), Locator.attr('data-tone', 'keyword')))
        .toHaveText('const')
        .expect(Locator.inside(Locator.attr('data-kind', 'context'), Locator.attr('data-tone')))
        .toBeAbsent()
    }),
  )

  it.effect('the unchanged lines before a hunk fold into an expander that reads the file once and shows them', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(
        LoadThreadDiff,
        ReviewMessage.Loaded({ comments: [], diff: changed('a.ts', [hunkAt(4, [{ kind: 'add', text: 'four', oldLine: null, newLine: 4 }])]) }),
      )
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .expect(Locator.attr('data-review-expand', '0'))
        .toHaveText('Show 3 unchanged lines')
        .click(Locator.attr('data-review-expand', '0'))
        .expectExact(LoadContext.make({ threadId: 't1', path: 'a.ts' }))
        .resolve(LoadContext, ReviewMessage.ContextLoaded({ path: 'a.ts', lines: ['one', 'two', 'three', 'four', ''] }))
        .resolve(HighlightDiff, plain)
        .expect(Locator.attr('data-review-gap-line'))
        .toHaveCount(3)
        .expect(Locator.attr('data-review-gap-line', '1'))
        .toHaveText('11 one')
    }),
  )

  it.effect('a changed line is the comment hook: pressing it opens the comment input under it', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .resolve(HighlightDiff, plain)
        .expectMount(RevealHunk({ file: 'a.ts', hunk: 0, to: 'file', reveal: 0 }))
        .click(Locator.attr('aria-label', 'Comment on new line 2 of a.ts'))
        .expect(Locator.attr('data-review-editor'))
        .toExist()
    }),
  )
})
