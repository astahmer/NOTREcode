import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type ThreadDiff, reviewsThreadDiff } from '@notrecode/reviews/thread-diff'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui, makeFrames, makeTestTerminal, scratchHome, type Seen, frameMatching, localConnection } from '@notrecode/cli-plugin/testing/tui'

/**
 * The Review screen: every changed file of a thread's workspace against the base it branched from, grouped by the
 * directory each file is in, and the whole change set in the pager with `d`, where `n` and `N` jump hunks. The change
 * set comes from `reviews.threadDiff` through its real contract; the plugin system test covers reading it from a real
 * jj workspace, this test covers the screen over that shape.
 */

/** Three files: one added with two lines, one modified line, one deleted. */
const changeSet: ThreadDiff = {
  threadId: 't-1',
  base: 'abcdef0123456789',
  source: 'jj',
  files: [
    {
      path: 'feature.txt',
      oldPath: null,
      status: 'added',
      additions: 2,
      deletions: 0,
      binary: false,
      hunkHash: 'v1',
      viewed: false,
      hunks: [
        {
          header: '@@ -0,0 +1,2 @@',
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          lines: [
            { kind: 'add', text: 'first', oldLine: null, newLine: 1 },
            { kind: 'add', text: 'second', oldLine: null, newLine: 2 },
          ],
        },
      ],
    },
    {
      path: 'README.md',
      oldPath: null,
      status: 'modified',
      additions: 1,
      deletions: 1,
      binary: false,
      hunkHash: 'v2',
      viewed: false,
      hunks: [
        {
          header: '@@ -1,2 +1,2 @@',
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 2,
          lines: [
            { kind: 'context', text: 'base', oldLine: 1, newLine: 1 },
            { kind: 'delete', text: 'before', oldLine: 2, newLine: null },
            { kind: 'add', text: 'after', oldLine: null, newLine: 2 },
          ],
        },
      ],
    },
    {
      path: 'kept.txt',
      oldPath: null,
      status: 'deleted',
      additions: 0,
      deletions: 1,
      binary: false,
      hunkHash: 'v3',
      viewed: false,
      hunks: [
        {
          header: '@@ -1 +0,0 @@',
          oldStart: 1,
          oldLines: 1,
          newStart: 0,
          newLines: 0,
          lines: [{ kind: 'delete', text: 'unchanged', oldLine: 1, newLine: null }],
        },
      ],
    },
  ],
  stats: { files: 3, additions: 3, deletions: 2, binary: 0 },
  repos: [],
  truncated: false,
  note: null,
}

/** The real contract, with an implementation that records the input the screen sent and answers the change set above. */
const fixture = (asked: Ref.Ref<ReadonlyArray<Schema.Json>>) =>
  definePlugin({
    id: 'review-fixture',
    version: '0.1.0',
    operations: [reviewsThreadDiff],
    setup: Effect.succeed([
      contribute(reviewsThreadDiff).impl({
        name: 'review-fixture',
        strength: 'force',
        run: input =>
          Effect.andThen(
            Ref.update(asked, all => [...all, input]),
            Effect.succeed(changeSet),
          ),
      }),
    ]),
  })

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inReview = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'review' && settled(seen) && seen.text.includes('feature.txt')
const inPager = (seen: Seen) => seen.model.overlay._tag === 'OpResult' && settled(seen) && seen.text.includes('+++ b/feature.txt')

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('the review screen', () => {
  live(
    'lists the changed files by directory and opens the whole change set in the diff pager',
    () =>
      Effect.gen(function* () {
        const asked = yield* Ref.make<ReadonlyArray<Schema.Json>>([])
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [fixture(asked)],
        })
        yield* Effect.addFinalizer(() => connection.close)
        const thread = yield* connection.invoke(threadsCreate, { title: 'Review the parser' })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('Review the parser'), 'the sidebar thread')

        // Two shift+tabs reach the sidebar; Enter opens the thread whose change set the screen reads.
        yield* term.press('shift+tab', 'shift+tab', 'return')
        yield* frameMatching(frames, seen => seen.model.selected === thread.id, 'the opened thread')

        yield* term.type('/review')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inReview, 'the changed files')
        assert.deepStrictEqual(yield* Ref.get(asked), [{ threadId: thread.id }], 'the screen asks for the open thread’s change set')
        assert.match(opened.text, /Changes · \. · 3/u, 'the title names the directory Tab is in and the row count')
        assert.include(opened.text, 'A feature.txt')
        assert.include(opened.text, '+2 −0')
        assert.include(opened.text, 'M README.md')
        assert.include(opened.text, 'D kept.txt')
        assert.include(opened.text, '[d] Changes')
        yield* snapshot('review', opened)

        yield* term.type('d')
        const paged = yield* frameMatching(frames, inPager, 'the change set in the pager')
        assert.include(paged.text, '3 files, +3 −2')
        assert.include(paged.text, 'base abcdef012345')
        assert.include(paged.text, '@@ -0,0 +1,2 @@')
        assert.include(paged.text, '+first')
        yield* snapshot('review-diff', paged)

        // `n` is the pager's own hunk jump: the screen states the text is a patch, so navigation comes for free.
        const startScroll = paged.model.overlay._tag === 'OpResult' ? paged.model.overlay.scroll : 0
        yield* term.type('n')
        const jumped = yield* frameMatching(
          frames,
          seen => seen.model.overlay._tag === 'OpResult' && settled(seen) && seen.model.overlay.scroll > startScroll,
          'the next hunk',
        )
        assert.isAbove(jumped.model.overlay._tag === 'OpResult' ? jumped.model.overlay.scroll : 0, startScroll)
        yield* snapshot('review-diff-next-hunk', jumped)

        yield* term.press('escape')
        yield* frameMatching(frames, inReview, 'the file list after esc')
        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    30_000,
  )
})
