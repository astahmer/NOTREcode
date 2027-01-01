import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { CodeView, defaultHighlightMax } from '@notrecode/web-plugin/code-view'
import { lineHash } from '@notrecode/annotations/anchor'
import { Effect } from 'effect'
import type { ThreadDiff } from '../src/thread-diff.ts'
import Island, {
  Comment,
  discussionsOf,
  Review,
  ReviewNoDeps,
  ReviewMessage,
  LoadImage,
  LoadTexts,
  LoadThreadDiff,
  MarkViewed,
  RevealFile,
  fromHunks,
  reviewUrl,
} from '../src/ui/review.ts'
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
      second.resolve(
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
      first.expect(HtmlLocator.role('alert')).toExist()
      second.expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )

  it.effect('says it is reading from the start; a failed first read leaves only why and a Retry that reads again', () =>
    Effect.gen(function* () {
      const waiting = Locator.attr('data-panel-loading')
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.expect(waiting).toHaveAttribute('aria-label', 'Reading the changes')
      s.resolve(LoadThreadDiff, ReviewMessage.Failed({ message: 'boom' }))
      s.expect(waiting).toBeAbsent()
      s.expect(HtmlLocator.role('alert')).toHaveText(/^Couldn’t read the changes\. The thread’s files are untouched\.\s*Boom\./u)
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectExact(LoadThreadDiff.make())
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.expect(waiting).toExist()
      s.resolve(LoadThreadDiff, ReviewMessage.Failed({ message: 'boom' }))
    }),
  )
})

const fileOf = (path: string, hunkHash: string, viewed: boolean): ThreadDiff['files'][number] => ({
  path,
  oldPath: null,
  status: 'modified',
  additions: 1,
  deletions: 0,
  binary: false,
  hunkHash,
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

type CodeOver = Partial<Parameters<typeof CodeView>[0]>

/** The code renderer a file of `fileOf` mounts, drawn from its hunks: `base` over `base` and `more`. */
const codeOf = (path: string, over: CodeOver = {}) =>
  CodeView({
    path,
    base: 'base',
    head: 'base\nmore',
    layout: 'unified',
    wrap: false,
    side: 'head',
    line: 0,
    reveal: 0,
    chunk: { count: 0, delta: 1 },
    search: 0,
    collapse: true,
    marks: [],
    highlightMax: defaultHighlightMax,
    ...over,
  })

const oneFile = (): ThreadDiff => ({ ...twoFiles({ a: false, b: false }), files: [fileOf('a.ts', 'fa', false)] })

const revision = (id: string) => ({ changeId: `k${id}`, commitId: `c${id}`, label: id, author: '' })
const pinned = { root: '/w', base: revision('base'), head: revision('head') }

// Golden rule 15: the Review panel draws its code with the renderer the code viewer draws with, never its own.
describe('the Review panel draws each file with the shared code renderer', () => {
  it('without the texts, a file is drawn from its hunks: each line at its number, the unchanged ones between blank', () => {
    assert.deepStrictEqual(fromHunks(fileOf('a.ts', 'fa', false)), { base: 'base', head: 'base\nmore' })
    const gap = {
      ...fileOf('a.ts', 'fa', false),
      hunks: [
        {
          header: '@@ -3 +3,2 @@',
          oldStart: 3,
          oldLines: 1,
          newStart: 3,
          newLines: 2,
          lines: [
            { kind: 'delete' as const, text: 'old', oldLine: 3, newLine: null },
            { kind: 'add' as const, text: 'new', oldLine: null, newLine: 3 },
          ],
        },
      ],
    }
    assert.deepStrictEqual(fromHunks(gap), { base: '\n\nold', head: '\n\nnew' })
    assert.deepStrictEqual(fromHunks({ ...gap, status: 'added' }).base, null)
    assert.deepStrictEqual(fromHunks({ ...gap, status: 'deleted' }).head, null)
  })

  it.effect('the hunks take the focus, so the panel’s keys reach it with no pointer', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: oneFile() }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expect(Locator.attr('data-review-hunks', 'a.ts'))
        .toHaveAttribute('tabindex', '0')
    }),
  )

  it.effect('Split and Unified are the renderer’s layouts, with unchanged runs folded', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: oneFile() }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expect(Locator.attr('data-review-hunks', 'a.ts'))
        .toHaveAttribute('data-review-texts', 'hunks')
        .click(Locator.attr('data-review-layout', 'split'))
        .expectMount(codeOf('a.ts', { layout: 'split' }))
    }),
  )

  it.effect('with the change set pinned, each open file reads its base and head and the renderer draws them', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: oneFile(), pinned, highlightMax: 10 }))
        .expectExact(LoadTexts.make({ root: '/w', path: 'a.ts', hunkHash: 'fa', basePath: 'a.ts', baseRevision: 'cbase', headRevision: 'chead' }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts', { highlightMax: 10 }))
        .resolve(LoadTexts, ReviewMessage.TextsLoaded({ path: 'a.ts', hunkHash: 'fa', base: 'top\nbase', head: 'top\nbase\nmore' }))
        .expectMount(codeOf('a.ts', { base: 'top\nbase', head: 'top\nbase\nmore', highlightMax: 10 }))
        .expect(Locator.attr('data-review-hunks', 'a.ts'))
        .toHaveAttribute('data-review-texts', 'read')
    }),
  )

  it.effect('a failed read keeps the file drawn from its hunks', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: oneFile(), pinned }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .resolve(LoadTexts, ReviewMessage.TextsFailed({ path: 'a.ts', hunkHash: 'fa' }))
        .expect(Locator.attr('data-review-hunks', 'a.ts'))
        .toHaveAttribute('data-review-texts', 'hunks')
    }),
  )
})

// A line comment is an annotation draft (plans/09-decisions.md): the line's words travel as its quote, the side and the
// revision with it, and the drafts already on the file draw under its code, marked on their lines; without the
// annotations plugin no input opens.
describe('line comments in the Review panel', () => {
  it.effect('the renderer’s `c` writes a comment as an annotation draft quoting the line, and draws the drafts already on it', () =>
    Effect.gen(function* () {
      const kept = { id: 'd1', path: 'a.ts', startLine: 1, side: 'new' as const, comment: 'keep the base', lineHash: '' }
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [kept], diff: oneFile() }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts', { marks: [{ side: 'head', line: 1 }] }))
        .expect(Locator.attr('data-comment', 'd1'))
        .toHaveText(/keep the base/u)
        .mounted(CodeView, { _tag: 'Comment', side: 'head', line: 2 })
        .type(Locator.attr('aria-label', 'Comment on line 2'), 'why more?')
        .submit(Locator.attr('data-review-editor', 'new:2'))
        .expectHas(Comment.make({ threadId: 't1', file: 'a.ts', line: 2, side: 'new', text: 'more', body: 'why more?', revision: '' }))
        .resolve(Comment, ReviewMessage.Commented())
        .resolve(
          LoadThreadDiff,
          ReviewMessage.Loaded({
            comments: [kept, { id: 'd2', path: 'a.ts', startLine: 2, side: 'new', comment: 'why more?', lineHash: lineHash('more') }],
            diff: oneFile(),
          }),
        )
        .expect(Locator.attr('data-comment', 'd2'))
        .toHaveText(/why more\?/u)
    }),
  )

  it.effect('`c` comments on the line last clicked, a base line on the base side', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: oneFile() }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .mounted(CodeView, { _tag: 'Placed', side: 'base', line: 1, col: 0 })
        .keydown(Locator.attr('data-review-hunks', 'a.ts'), 'c')
        .expect(Locator.attr('data-review-editor', 'old:1'))
        .toExist()
        .keydown(Locator.attr('aria-label', 'Comment on base line 1'), 'Escape')
        .expect(Locator.attr('data-review-editor'))
        .toBeAbsent()
        // The file head's Comment opens it on the same place; with no click it is the file's first change.
        .click(Locator.attr('data-review-comment', 'a.ts'))
        .expect(Locator.attr('data-review-editor', 'old:1'))
        .toExist()
    }),
  )

  it.effect('a comment follows its line after a rewrite and shows Outdated when the line is gone', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(
        LoadThreadDiff,
        ReviewMessage.Loaded({
          comments: [
            { id: 'moved', path: 'a.ts', startLine: 2, side: 'new', comment: 'why more?', lineHash: lineHash('more') },
            { id: 'gone', path: 'a.ts', startLine: 1, side: 'old', comment: 'why base?', lineHash: lineHash('dropped') },
          ],
          diff: oneFile(),
          pinned,
        }),
      )
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(
          codeOf('a.ts', {
            marks: [
              { side: 'head', line: 2 },
              { side: 'base', line: 1 },
            ],
          }),
        )
        .resolve(LoadTexts, ReviewMessage.TextsLoaded({ path: 'a.ts', hunkHash: 'fa', base: 'base', head: 'top\nbase\nmore' }))
        // Only the comment that found its line is marked in the code.
        .expectMount(codeOf('a.ts', { base: 'base', head: 'top\nbase\nmore', marks: [{ side: 'head', line: 3 }] }))
        .expect(Locator.attr('data-comment', 'moved'))
        .toHaveAttribute('data-comment-state', 'moved')
        .expect(Locator.attr('data-comment', 'moved'))
        .toHaveText(/line 3 \(was 2\)/u)
        .expect(Locator.attr('data-comment', 'gone'))
        .toHaveAttribute('data-comment-state', 'outdated')
        .expect(Locator.attr('data-comment', 'gone'))
        .toHaveText(/Outdated/u)
        // A comment written now names the revision its line was read at.
        .mounted(CodeView, { _tag: 'Comment', side: 'head', line: 1 })
        .type(Locator.attr('aria-label', 'Comment on line 1'), 'why top?')
        .submit(Locator.attr('data-review-editor', 'new:1'))
        .expectHas(Comment.make({ threadId: 't1', file: 'a.ts', line: 1, side: 'new', text: 'top', body: 'why top?', revision: 'khead' }))
        .resolve(Comment, ReviewMessage.Failed({ message: 'stopped here' }))
    }),
  )

  it.effect('draws no comment hook without the annotations plugin: the lines are text, not buttons', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: null, diff: oneFile() }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expect(Locator.attr('data-review-comment'))
        .toBeAbsent()
        .mounted(CodeView, { _tag: 'Comment', side: 'head', line: 2 })
        .expect(Locator.attr('data-review-editor'))
        .toBeAbsent()
        .expect(Locator.attr('data-comment-hook'))
        .toBeAbsent()
    }),
  )

  // Multiplayer M14 (D53): who comments is read from `threads.access`. A commenter (and a member, an owner) holds
  // `comment` and gets the file's Comment and the renderer's `c`; a viewer holds only `read` and gets neither.
  it.effect('a commenter gets Comment on each changed file, and the renderer’s `c` opens the input', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], rights: ['read', 'comment'], diff: oneFile() }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expect(Locator.attr('data-review-comment', 'a.ts'))
        .toExist()
        .mounted(CodeView, { _tag: 'Comment', side: 'head', line: 2 })
        .expect(Locator.attr('data-review-editor', 'new:2'))
        .toExist()
    }),
  )

  it.effect('a viewer gets no Comment: its rights name no comment, so neither the file head nor `c` opens an input', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], rights: ['read'], diff: oneFile() }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expect(Locator.attr('data-review-comment'))
        .toBeAbsent()
        .mounted(CodeView, { _tag: 'Comment', side: 'head', line: 2 })
        .expect(Locator.attr('data-review-editor'))
        .toBeAbsent()
        .expect(Locator.attr('data-comment-hook'))
        .toBeAbsent()
    }),
  )
})

// Multiplayer M15: the people's discussions on lines (comments, M13's `path:line` anchor) read under their file's code
// with the line they are on, marked on it, for anyone who reads the thread, a viewer too.
describe('people’s discussions in the Review panel', () => {
  it.effect('a discussion reads under its file with its author and line, Outdated once the line changed, its line marked', () =>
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
          diff: oneFile(),
        }),
      )
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(
          codeOf('a.ts', {
            marks: [
              { side: 'head', line: 2 },
              { side: 'head', line: 40 },
            ],
          }),
        )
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
          diff: oneFile(),
        }),
      )
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts', { marks: [{ side: 'head', line: 2 }] }))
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
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
        .expect(Locator.attr('data-review-progress'))
        .toHaveText('0 of 2 viewed')
        .click(Locator.attr('data-review-viewed', 'a.ts'))
        .expectExact(MarkViewed.make({ threadId: 't1', files: [{ path: 'a.ts', hunkHash: 'fa' }], viewed: true }))
        .expect(Locator.attr('data-review-progress'))
        .toHaveText('1 of 2 viewed')
        .expect(Locator.attr('data-file', 'a.ts'))
        .toHaveAttribute('data-viewed', 'true')
        // GitHub: a viewed file folds, and the next one left to read becomes the current one.
        .expect(Locator.attr('data-review-file', 'a.ts'))
        .toHaveAttribute('data-open', 'false')
        .expect(Locator.attr('data-review-panel'))
        .toHaveAttribute('data-review-current', 'b.ts')
        .expectMount(RevealFile({ file: 'b.ts', reveal: 1 }))
        .resolve(MarkViewed, ReviewMessage.MarkedViewed())
        // `v` is the panel's key for the same toggle, on the current file.
        .keydown(Locator.attr('data-review-hunks', 'b.ts'), 'v')
        .expectExact(MarkViewed.make({ threadId: 't1', files: [{ path: 'b.ts', hunkHash: 'fb' }], viewed: true }))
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
      off.resolve(reviewUrl.reading, reviewUrl.defaults).resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
      off.send(ReviewMessage.ScrolledPast({ path: 'a.ts' }))
      assert.deepStrictEqual(viewedOf(off), [], 'off by default: scrolling marks nothing')
      const on = yield* Story.make(ReviewNoDeps, {})
      on.resolve(reviewUrl.reading, reviewUrl.defaults).resolve(
        LoadThreadDiff,
        ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }), markViewedOnScroll: true }),
      )
      on.send(ReviewMessage.ScrolledPast({ path: 'a.ts' })).expectExact(
        MarkViewed.make({ threadId: 't1', files: [{ path: 'a.ts', hunkHash: 'fa' }], viewed: true }),
      )
      assert.deepStrictEqual(viewedOf(on), ['a.ts'])
      assert.strictEqual(on.model.fold['a.ts'], true, 'it stays open where it is, so the lines being read never jump')
      on.resolve(MarkViewed, ReviewMessage.MarkedViewed())
      on.send(ReviewMessage.ScrolledPast({ path: 'a.ts' }))
      assert.deepStrictEqual(viewedOf(on), ['a.ts'], 'scrolling past it again marks nothing twice')
    }),
  )

  // t3code's diff panel lists each file folded to its head; `reviews.filesStartCollapsed` does the same, and a click opens one.
  it.effect('reviews.filesStartCollapsed draws every file folded until one is opened by hand', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }), startCollapsed: true }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expect(Locator.attr('data-review-file', 'a.ts'))
        .toHaveAttribute('data-open', 'false')
        .expect(Locator.attr('data-review-file', 'b.ts'))
        .toHaveAttribute('data-open', 'false')
    }),
  )

  // t3code's diff panel: a Diff tab over `Changes ▾ vs main` and the totals, no file count or progress.
  it.effect('reviews.toolbar source draws a Diff tab over a Changes row naming the base, and its Changes opens the file list', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }), toolbar: 'source' }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expect(Locator.attr('data-review-tabs'))
        .toHaveText('Diff')
        .expect(Locator.attr('data-review-toolbar', 'source'))
        .toExist()
        .expect(Locator.attr('data-review-progress'))
        .toBeAbsent()
        // Each file is one row of fold, status, path and counts: Viewed stays on its key.
        .expect(Locator.attr('data-review-viewed', 'a.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-review-fold', 'a.ts'))
        .toExist()
        .expect(Locator.attr('data-review-source-toggle'))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(Locator.attr('data-review-refresh'))
        .toExist()
        .expect(Locator.attr('data-review-collapse-all'))
        .toExist()
        .expect(Locator.attr('data-review-whitespace'))
        .toBeAbsent()
        .expect(Locator.attr('data-review-tab-add'))
        .toExist()
        .expect(Locator.attr('data-review-panel-toggle', 'terminal'))
        .toExist()
        .expect(Locator.attr('data-review-panel-toggle', 'details'))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-review-file', 'a.ts'), Locator.attr('data-file-status')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-review-file', 'a.ts'), Locator.attr('data-file-status')))
        .toHaveText('')
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
        .click(Locator.attr('data-review-source-toggle'))
        .expect(Locator.attr('data-review-source-toggle'))
        .toHaveAttribute('aria-expanded', 'true')
    }),
  )

  it.effect('unchecking clears the mark, and a failed write puts the mark back and says why', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: true, b: false }) }))
        .expectMount(RevealFile({ file: 'b.ts', reveal: 0 }))
        .expectMount(codeOf('b.ts'))
        .expect(Locator.attr('data-review-progress'))
        .toHaveText('1 of 2 viewed')
        .click(Locator.attr('data-review-viewed', 'a.ts'))
        .expectExact(MarkViewed.make({ threadId: 't1', files: [{ path: 'a.ts', hunkHash: 'fa' }], viewed: false }))
        .expectMount(codeOf('a.ts'))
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

const imageFile = (path: string, status: ThreadDiff['files'][number]['status'], oldPath: string | null = null): ThreadDiff['files'][number] => ({
  path,
  oldPath,
  status,
  additions: 0,
  deletions: 0,
  // git calls a rename that kept every byte no binary change.
  binary: status !== 'renamed',
  hunkHash: `f-${path}`,
  viewed: false,
  hunks: [],
})

const imagesDiff = (...files: ReadonlyArray<ThreadDiff['files'][number]>): ThreadDiff => ({
  threadId: 't1',
  base: 'abc',
  source: 'jj',
  files: [...files],
  stats: { files: files.length, additions: 0, deletions: 0, binary: files.length },
  repos: [],
  truncated: false,
  note: null,
})

type ImageRead = Parameters<typeof LoadImage.make>[0]
/** A read of the file as the workspace holds it. */
const now = (path: string): ImageRead => ({ threadId: 't1', path, side: 'new', from: path, revision: '' })
/** A read of the file as the base commit held it. */
const before = (path: string, from = path): ImageRead => ({ threadId: 't1', path, side: 'old', from, revision: 'cbase' })

const drawnImage = (path: string, side: 'old' | 'new', bytes: number) => ReviewMessage.ImageLoaded({ path, side, src: `data:image/png;base64,${side}`, bytes })

// GitHub and DSH's image-preview draw a changed image where a binary placeholder would be (VISION 5.17).
describe('Changed images in the Review panel', () => {
  const opened = Effect.map(HtmlScene.make(ReviewNoDeps, {}), scene => scene.resolve(reviewUrl.reading, reviewUrl.defaults))
  const beforeOf = (path: string) => Locator.attr('data-review-image-before', path)
  const afterOf = (path: string) => Locator.attr('data-review-image', path)

  it.effect('an added image is read from the thread workspace and drawn; a text file reads none', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: imagesDiff(imageFile('shot.png', 'added'), fileOf('a.ts', 'fa', false)) }))
        .expectExact(LoadImage.make(now('shot.png')))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .resolve(LoadImage, ReviewMessage.ImageLoaded({ path: 'shot.png', side: 'new', src: 'data:image/png;base64,iVBO', bytes: 2048 }))
        .expect(afterOf('shot.png'))
        .toHaveAttribute('src', 'data:image/png;base64,iVBO')
        .expect(Locator.attr('data-review-image-size'))
        .toHaveText('2.0 KiB')
        .expect(Locator.attr('data-review-image-side'))
        .toHaveCount(1)
    }),
  )

  it.effect('a modified image shows the version before beside the one after, each with its size', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: imagesDiff(imageFile('shot.png', 'modified')), pinned }))
        .expectExact(LoadImage.make(before('shot.png')), LoadImage.make(now('shot.png')))
        .expectMount(RevealFile({ file: 'shot.png', reveal: 0 }))
        .expect(Locator.attr('data-review-image-note', 'old'))
        .toHaveText('Before · Reading the image…')
      s.resolve(LoadImage.make(before('shot.png')), drawnImage('shot.png', 'old', 1024))
      s.resolve(LoadImage.make(now('shot.png')), drawnImage('shot.png', 'new', 2048))
      s.expect(Locator.attr('data-review-images', 'pair')).toExist()
      s.expect(beforeOf('shot.png')).toHaveAttribute('src', 'data:image/png;base64,old')
      s.expect(beforeOf('shot.png')).toHaveAttribute('alt', 'shot.png, before the change')
      s.expect(afterOf('shot.png')).toHaveAttribute('src', 'data:image/png;base64,new')
      s.expect(Locator.attr('data-review-image-size', 'old')).toHaveText('Before · 1.0 KiB')
      s.expect(Locator.attr('data-review-image-size', 'new')).toHaveText('After · 2.0 KiB')
    }),
  )

  it.effect('a deleted image shows what it was, and a renamed one its old name’s picture before the new one', () =>
    Effect.gen(function* () {
      const s = yield* opened
      const diff = imagesDiff(imageFile('new.png', 'renamed', 'was.png'), imageFile('old.gif', 'deleted'))
      const renamed = LoadImage.make(before('new.png', 'was.png'))
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff, pinned }))
        .expectExact(renamed, LoadImage.make(now('new.png')), LoadImage.make(before('old.gif')))
        .expectMount(RevealFile({ file: 'new.png', reveal: 0 }))
      s.resolve(renamed, drawnImage('new.png', 'old', 10))
      s.resolve(LoadImage.make(now('new.png')), drawnImage('new.png', 'new', 10))
      s.resolve(LoadImage.make(before('old.gif')), drawnImage('old.gif', 'old', 512))
      s.expect(beforeOf('new.png')).toExist()
      s.expect(afterOf('new.png')).toExist()
      s.expect(beforeOf('old.gif')).toHaveAttribute('src', 'data:image/png;base64,old')
      s.expect(afterOf('old.gif')).toBeAbsent()
      s.expect(Locator.attr('data-review-no-hunks')).toBeAbsent()
    }),
  )

  it.effect('a side that cannot be read says why in its place, without an alert, and leaves the other drawn', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: imagesDiff(imageFile('shot.png', 'modified')), pinned })).expectMount(
        RevealFile({ file: 'shot.png', reveal: 0 }),
      )
      s.resolve(LoadImage.make(before('shot.png')), ReviewMessage.ImageFailed({ path: 'shot.png', side: 'old', message: 'shot.png is over the size limit' }))
      s.resolve(LoadImage.make(now('shot.png')), drawnImage('shot.png', 'new', 2048))
      s.expect(Locator.attr('data-review-image-note', 'old')).toHaveText('Before · shot.png is over the size limit')
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.expect(afterOf('shot.png')).toExist()
    }),
  )

  it.effect('a change set with no base commit says the version before cannot be read; any other binary keeps its note', () =>
    Effect.gen(function* () {
      const s = yield* opened
      const diff = imagesDiff(imageFile('data.bin', 'modified'), imageFile('icon.svg', 'deleted'), imageFile('shot.png', 'modified'))
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff, pinned: null }))
        .expectExact(LoadImage.make(now('shot.png')))
        .expectMount(RevealFile({ file: 'data.bin', reveal: 0 }))
        .resolve(LoadImage, drawnImage('shot.png', 'new', 2048))
      s.expect(Locator.attr('data-review-image-note', 'old')).toHaveText(/^Before · The version before can’t be read here/u)
      s.expect(Locator.attr('data-review-no-hunks')).toHaveCount(2)
    }),
  )

  it.effect('one revision’s change reads both sides at their commits, and a newer version is read again', () =>
    Effect.gen(function* () {
      const s = yield* opened
      const after: ImageRead = { ...now('shot.png'), revision: 'chead' }
      const diff = { ...imagesDiff(imageFile('shot.png', 'modified'), fileOf('a.ts', 'fa', false)), revision: 'khead' }
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff, pinned }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .resolve(LoadImage.make(before('shot.png')), drawnImage('shot.png', 'old', 1024))
        .resolve(LoadImage.make(after), drawnImage('shot.png', 'new', 2048))
        .resolve(LoadTexts, ReviewMessage.TextsFailed({ path: 'a.ts', hunkHash: 'fa' }))
        // A comment sent is what reloads the change set; the agent wrote the picture again meanwhile.
        .mounted(CodeView, { _tag: 'Comment', side: 'head', line: 2 })
        .type(Locator.attr('aria-label', 'Comment on line 2'), 'why more?')
        .submit(Locator.attr('data-review-editor', 'new:2'))
        .resolve(Comment, ReviewMessage.Commented())
        .resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff, pinned: { ...pinned, head: revision('next') } }))
        .expectExact(LoadImage.make({ ...after, revision: 'cnext' }))
        .expect(Locator.attr('data-review-image-size', 'new'))
        .toHaveText('After · 2.0 KiB')
        .resolve(LoadImage, drawnImage('shot.png', 'new', 4096))
        .expect(Locator.attr('data-review-image-size', 'new'))
        .toHaveText('After · 4.0 KiB')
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
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
        .click(Locator.attr('data-file-menu', 'b.ts'))
        .expect(Locator.attr('data-file-menu-item', 'plugin:host-open/editor'))
        .toHaveText('Open in editor')
        .childEmit(Menu, 'file-menu', MenuEvents.Picked({ value: 'plugin:host-open/editor' }))
        .emitted(IslandEvents.RunCommand({ command: 'hostopen.path', input: { path: 'b.ts', threadId: 't1' } }))
        .expect(Locator.attr('data-file-menu-item', 'plugin:host-open/editor'))
        .toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('the diff head opens the file at the line last clicked, through the opener a plugin declares for it', () =>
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
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .mounted(CodeView, { _tag: 'Narrow', narrow: false })
        .expect(Locator.attr('data-review-open'))
        .toHaveAttribute('aria-label', 'Open in editor: a.ts:2')
        .click(Locator.attr('data-review-open'))
        .emitted(IslandEvents.RunCommand({ command: 'hostopen.path', input: { thread: 't1', path: 'a.ts', line: 2 } }))
        .mounted(CodeView, { _tag: 'Placed', side: 'head', line: 22, col: 0 })
        .click(Locator.attr('data-review-open'))
        .emitted(IslandEvents.RunCommand({ command: 'hostopen.path', input: { thread: 't1', path: 'a.ts', line: 22 } }))
    }).pipe(Effect.scoped),
  )

  it.effect('no open button while no plugin opens a path', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
        .expect(Locator.attr('data-review-open'))
        .toBeAbsent()
    }),
  )

  it.effect('no ⋯ while no plugin adds a file entry', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
        .expect(Locator.attr('data-file-menu', 'a.ts'))
        .toBeAbsent()
    }),
  )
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
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
      second
        .resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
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

  it.effect('Wrap folds long lines in this panel only, and says whether it is on', () =>
    Effect.gen(function* () {
      const drawn = Effect.gen(function* () {
        const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
        s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
          .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
          .expectMount(codeOf('a.ts'))
          .expectMount(codeOf('b.ts'))

        return s
      })
      const first = yield* drawn
      const second = yield* drawn
      first
        .expect(Locator.attr('data-review-wrap'))
        .toHaveAttribute('aria-pressed', 'false')
        .click(Locator.attr('data-review-wrap'))
        .expectMount(codeOf('a.ts', { wrap: true }))
        .expectMount(codeOf('b.ts', { wrap: true }))
        .expect(Locator.attr('data-review-wrap'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-review-wrap'))
        .toHaveText('Wrap')
      second.expect(Locator.attr('data-review-wrap')).toHaveAttribute('aria-pressed', 'false')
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
        .expectMount(RevealFile({ file: 'plugins/agen/src/loop.ts', reveal: 0 }))
        .expectMount(codeOf('plugins/agen/src/loop.ts'))
        .expectMount(codeOf('plugins/agen/src/retry.ts'))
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

  it.effect('j and k walk the files, revealed in the pane; n and N walk the current file’s changes in its renderer', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
        .keydown(Locator.attr('data-review-hunks', 'a.ts'), 'j')
        .expectMount(RevealFile({ file: 'b.ts', reveal: 1 }))
        .expect(Locator.attr('data-review-panel'))
        .toHaveAttribute('data-review-current', 'b.ts')
        .keydown(Locator.attr('data-review-hunks', 'b.ts'), 'k')
        .expectMount(RevealFile({ file: 'a.ts', reveal: 2 }))
        .expect(Locator.attr('data-review-file', 'a.ts'))
        .toHaveAttribute('data-current', 'true')
        .keydown(Locator.attr('data-review-hunks', 'a.ts'), 'n')
        .expectMount(codeOf('a.ts', { chunk: { count: 1, delta: 1 } }))
        .keydown(Locator.attr('data-review-hunks', 'a.ts'), 'N')
        .expectMount(codeOf('a.ts', { chunk: { count: 2, delta: -1 } }))
        .expectMount(codeOf('b.ts'))
    }),
  )

  it.effect('the filter keeps the matching files in the tree and the list, and Escape clears it', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewNoDeps, {})).resolve(reviewUrl.reading, reviewUrl.defaults)
      s.resolve(LoadThreadDiff, ReviewMessage.Loaded({ comments: [], diff: twoFiles({ a: false, b: false }) }))
        .expectMount(RevealFile({ file: 'a.ts', reveal: 0 }))
        .expectMount(codeOf('a.ts'))
        .expectMount(codeOf('b.ts'))
        .type(Locator.attr('data-review-filter'), 'zzz')
        .resolve(reviewUrl.writing, undefined)
        .expect(Locator.attr('data-review-note', 'no-match'))
        .toHaveText('No file matches.')
        .type(Locator.attr('data-review-filter'), 'a.')
        .resolve(reviewUrl.writing, undefined)
        .expectMount(codeOf('a.ts'))
        .expect(Locator.attr('data-file'))
        .toHaveCount(1)
        .keydown(Locator.attr('data-review-filter'), 'Escape')
        .resolve(reviewUrl.writing, undefined)
        .expectMount(codeOf('b.ts'))
        .expect(Locator.attr('data-file'))
        .toHaveCount(2)
    }),
  )
})
