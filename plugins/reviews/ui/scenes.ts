import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Review island's scenes (`plugins/reviews/src/ui/review.ts`): one thread's whole change set as
 * the panel draws it, and the same fixture at 390 px. Each scene answers `reviews.threadDiff` with the output the
 * operation sends — the files, their hunks, the totals and the comment anchored on the change set — so the `.effect`
 * tests, the browser showcase and the screenshot runner all render the same values through the real component.
 *
 * A moment never moves here: the comment's `at` is one fixed timestamp, so a capture stays byte-identical.
 */

const at = 1_766_000_000_000

const line = (kind: 'context' | 'add' | 'delete', text: string, oldLine: number | null, newLine: number | null) => ({
  kind,
  text,
  oldLine,
  newLine,
})

/** Two hunks in one file, so `n` and `N` have somewhere to go; the middle of the file is unchanged and left out. */
const appHunks = [
  {
    header: '@@ -1,4 +1,5 @@',
    oldStart: 1,
    oldLines: 4,
    newStart: 1,
    newLines: 5,
    lines: [
      line('context', "import { Effect } from 'effect'", 1, 1),
      line('context', "import { read } from './read.ts'", 2, 2),
      line('delete', 'const answer = read()', 3, null),
      line('add', 'const answer = read()', null, 3),
      line('add', 'const retry = Effect.retry(answer)', null, 4),
      line('context', '', 4, 5),
    ],
  },
  {
    header: '@@ -38,3 +39,4 @@',
    oldStart: 38,
    oldLines: 3,
    newStart: 39,
    newLines: 4,
    lines: [
      line('context', 'export const run = () => {', 38, 39),
      line('add', '  const budget = 3', null, 40),
      line('context', '  return budget', 39, 41),
      line('context', '}', 40, 42),
    ],
  },
]

/** A realistic change set's other files: a nested package, a test, an added and a deleted file, and a manifest. */
const modified = (path: string, hunkHash: string, hunks: ReadonlyArray<(typeof appHunks)[number]>) => {
  const lines = hunks.flatMap(hunk => hunk.lines)
  return {
    path,
    oldPath: null,
    status: 'modified' as const,
    additions: lines.filter(each => each.kind === 'add').length,
    deletions: lines.filter(each => each.kind === 'delete').length,
    binary: false,
    hunkHash,
    viewed: false,
    hunks,
  }
}

const loopHunks = [
  {
    header: '@@ -12,7 +12,8 @@ export const runLoop = Effect.fn(function* (input: LoopInput) {',
    oldStart: 12,
    oldLines: 7,
    newStart: 12,
    newLines: 8,
    lines: [
      line('context', '  const session = yield* Session', 12, 12),
      line('context', '  const tools = yield* ToolRegistry', 13, 13),
      line('delete', '  const limit = input.maxTurns ?? 20', 14, null),
      line('add', '  const limit = input.maxTurns ?? defaultTurns', null, 14),
      line('add', '  const retry = retryPolicy(input.retries)', null, 15),
      line('context', '  for (let turn = 0; turn < limit; turn++) {', 15, 16),
      line('delete', '    const answer = yield* session.ask(tools)', 16, null),
      line('add', '    const answer = yield* session.ask(tools).pipe(Effect.retry(retry))', null, 17),
      line('context', '    if (answer.done) return answer', 17, 18),
      line('context', '  }', 18, 19),
    ],
  },
  {
    header: '@@ -64,4 +65,4 @@ const summarize = (answer: Answer) =>',
    oldStart: 64,
    oldLines: 4,
    newStart: 65,
    newLines: 4,
    lines: [
      line('context', 'const summarize = (answer: Answer) =>', 64, 65),
      line('delete', "  answer.parts.map(part => part.text).join('')", 65, null),
      line('add', "  answer.parts.map(part => part.text).join('\\n')", null, 66),
      line('context', '', 66, 67),
    ],
  },
]

const retryLines = [
  "import { Schedule } from 'effect'",
  '',
  '/** How often a failed model call is tried again: exponential, capped, at most `times`. */',
  'export const retryPolicy = (times = 3) =>',
  "  Schedule.exponential('200 millis').pipe(",
  "    Schedule.upTo('10 seconds'),",
  '    Schedule.compose(Schedule.recurs(times)),',
  '  )',
]

const testHunks = [
  {
    header: "@@ -30,3 +30,9 @@ describe('runLoop', () => {",
    oldStart: 30,
    oldLines: 3,
    newStart: 30,
    newLines: 9,
    lines: [
      line('context', '  })', 30, 30),
      line('add', '', null, 31),
      line('add', "  it.effect('retries a failed call before giving up', () =>", null, 32),
      line('add', '    Effect.gen(function* () {', null, 33),
      line('add', '      const answer = yield* runLoop({ maxTurns: 1, retries: 2 })', null, 34),
      line('add', '      assert.isTrue(answer.done)', null, 35),
      line('add', '    }))', null, 36),
      line('context', '})', 31, 37),
    ],
  },
]

const legacyLines = [
  '/** The old flat file list, before the tree. */',
  'export const legacyTree = (paths: ReadonlyArray<string>) =>',
  '  paths.map(path => ({ path, depth: 0 }))',
]

const manifestHunks = [
  {
    header: '@@ -18,3 +18,3 @@',
    oldStart: 18,
    oldLines: 3,
    newStart: 18,
    newLines: 3,
    lines: [
      line('context', '  "dependencies": {', 18, 18),
      line('delete', '    "effect": "4.1.0"', 19, null),
      line('add', '    "effect": "4.1.2"', null, 19),
      line('context', '  }', 20, 20),
    ],
  },
]

const moreFiles = [
  modified('plugins/agent-loop/src/loop.ts', 'v4', loopHunks),
  {
    path: 'plugins/agent-loop/src/retry.ts',
    oldPath: null,
    status: 'added' as const,
    additions: retryLines.length,
    deletions: 0,
    binary: false,
    hunkHash: 'v5',
    viewed: false,
    hunks: [
      {
        header: `@@ -0,0 +1,${retryLines.length} @@`,
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: retryLines.length,
        lines: retryLines.map((text, index) => line('add', text, null, index + 1)),
      },
    ],
  },
  modified('plugins/agent-loop/test/loop.test.ts', 'v6', testHunks),
  {
    path: 'plugins/reviews/src/legacy-tree.ts',
    oldPath: null,
    status: 'deleted' as const,
    additions: 0,
    deletions: legacyLines.length,
    binary: false,
    hunkHash: 'v7',
    viewed: false,
    hunks: [
      {
        header: `@@ -1,${legacyLines.length} +0,0 @@`,
        oldStart: 1,
        oldLines: legacyLines.length,
        newStart: 0,
        newLines: 0,
        lines: legacyLines.map((text, index) => line('delete', text, index + 1, null)),
      },
    ],
  },
  modified('package.json', 'v8', manifestHunks),
]

const changeSet = {
  threadId: 'thread-review-scene',
  base: 'abcdef0123456789',
  source: 'jj' as const,
  files: [
    ...moreFiles,
    {
      path: 'src/app.ts',
      oldPath: null,
      status: 'modified' as const,
      additions: 3,
      deletions: 1,
      binary: false,
      hunkHash: 'v1',
      viewed: false,
      hunks: appHunks,
    },
    {
      path: 'src/lib/read.ts',
      oldPath: 'src/lib/load.ts',
      status: 'renamed' as const,
      additions: 0,
      deletions: 0,
      binary: false,
      hunkHash: 'v2',
      viewed: true,
      hunks: [],
    },
    {
      path: 'assets/logo.png',
      oldPath: null,
      status: 'added' as const,
      additions: 0,
      deletions: 0,
      binary: true,
      hunkHash: 'v3',
      viewed: false,
      hunks: [],
    },
  ],
  stats: {
    files: 3 + moreFiles.length,
    additions: 3 + moreFiles.reduce((sum, file) => sum + file.additions, 0),
    deletions: 1 + moreFiles.reduce((sum, file) => sum + file.deletions, 0),
    binary: 1,
  },
  repos: [],
  truncated: false,
  note: null,
}

const answer = { ok: true as const, output: changeSet }

/** The same change set opened on its added image: the panel reads it through `fs.readImage` and draws it. */
const imageFirst = { ...changeSet, files: [...changeSet.files.filter(file => file.binary), ...changeSet.files.filter(file => !file.binary)] }

/** A 160 × 96 PNG with a transparent margin, as `fs.readImage` answers it. */
const logo = {
  path: 'assets/logo.png',
  mediaType: 'image/png' as const,
  bytes: 285,
  base64:
    'iVBORw0KGgoAAAANSUhEUgAAAKAAAABgCAYAAACaJ3mZAAAA5ElEQVR42u3ZQQkAIBBFwY1jCIMZ0RAm8aIdBBF1Bn6CfbeNAAAAAAAAAAAAAAAAADgtlTbszQnQBChAAQrQBChAAQrQBChAAQrQBChAAQrQBOhQAhSgCdAEKEAToAlQgCZAE6AATYAmQAGaAE2AAjQBmgAFaAI0AQrQBGgCFKAJ0AQoQBOgCVCAJkAToAAFKEAToAAFKEAToAAFKEAToAAFeF+AvWZbnAAFKEABClCAAhSgAAUoQAEKUIACFKAABShAAQrQfEIEaAI0AQrQBGgCFKB9ESAAAAAAAAAAAAAAAABbTRmg13r8Gi4MAAAAAElFTkSuQmCC',
}

const revision = (letter: string, author: string) => ({ changeId: letter.repeat(32), commitId: letter.repeat(40), label: '', author })
/** The commits the change set stands between: the picture before is read at the base, the one after in the workspace. */
const pinnedSource = {
  root: '/work/notrecode',
  vcs: 'jj' as const,
  source: { _tag: 'ChangeSet' as const, thread: 'thread-review-scene' },
  base: revision('b', 'Ada'),
  head: revision('c', 'Ada'),
  files: [],
  truncated: false,
  origin: 'local' as const,
  trusted: true,
  pullRequest: null,
}

/** A picture redrawn, one deleted and one renamed: before and after, each side as its own read answers it. */
const picturesChanged = {
  ...changeSet,
  files: [
    { path: 'assets/logo.png', oldPath: null, status: 'modified' as const, hunkHash: 'p1' },
    { path: 'assets/banner.png', oldPath: null, status: 'deleted' as const, hunkHash: 'p2' },
    { path: 'assets/mark.png', oldPath: 'assets/emblem.png', status: 'renamed' as const, hunkHash: 'p3' },
  ].map(file => ({ ...file, additions: 0, deletions: 0, binary: file.status !== 'renamed', viewed: false, hunks: [] })),
  stats: { files: 3, additions: 0, deletions: 0, binary: 2 },
}
/** The 40 × 24 PNG every base picture of that change set reads as. */
const logoBefore = {
  path: 'assets/logo.png',
  mediaType: 'image/png' as const,
  bytes: 104,
  base64: 'iVBORw0KGgoAAAANSUhEUgAAACgAAAAYCAIAAAAH5iiXAAAAL0lEQVR42mNQTX49IIhh1OJRiwfI4v8UgFGLRy0etXjU4lGL6WPxaLU4avEQtBgAMxbg+6lBu9gAAAAASUVORK5CYII=',
}
const picturesBeforeAndAfter = [
  { operation: 'reviews.threadDiff', reply: { ok: true as const, output: picturesChanged } },
  { operation: 'vcs.resolveSource', reply: { ok: true as const, output: pinnedSource } },
  ...['assets/logo.png', 'assets/banner.png', 'assets/emblem.png'].map(path => ({
    operation: 'fs.readImage',
    input: { path, thread: picturesChanged.threadId, revision: pinnedSource.base.commitId },
    reply: { ok: true as const, output: { ...logoBefore, path } },
  })),
  { operation: 'fs.readImage', reply: { ok: true as const, output: logo } },
]

/** A thread with no workspace yet: the panel says what to run instead of drawing an empty diff. */
const empty = {
  threadId: 'thread-review-scene',
  base: '',
  source: 'none' as const,
  files: [],
  stats: { files: 0, additions: 0, deletions: 0, binary: 0 },
  repos: [],
  truncated: false,
  note: 'This thread has no workspace yet: create one with `notre workspaces create --thread <thread> --project <path>` (or let the agent create one) and its changes appear here.',
}

/** The person's pending comment on a line of the change set: an annotation draft naming the file (`annotations.list`). */
const pendingComment = {
  operation: 'annotations.list',
  reply: {
    ok: true as const,
    output: {
      threadId: 'thread-review-scene',
      annotations: [
        {
          id: 'comment-1',
          index: 1,
          text: 'retry(budget)',
          comment: 'Name the budget this retries under.',
          messageId: '',
          path: 'src/app.ts',
          startLine: 4,
          endLine: 4,
          side: 'new',
          revision: '',
          lineHash: '',
          createdAt: at,
        },
      ],
      canSend: true,
      canDiscuss: false,
    },
  },
}

/** The review card's review (`reviews.get`): one held run's diff, the test it ran and a line comment not yet sent. */
const cardReview = {
  id: 'review-scene',
  runId: 'run-review-scene',
  threadId: 'thread-review-scene',
  agent: 'builder',
  mode: 'human' as const,
  status: 'pending' as const,
  round: 1,
  createdAt: at,
  decidedAt: null,
  decidedBy: null,
  note: null,
  summary: 'Retries the read under a budget of three.',
  changes: {
    source: 'jj' as const,
    truncated: false,
    files: [{ path: 'src/app.ts', oldPath: null, status: 'modified' as const, additions: 3, deletions: 1, binary: false, hunks: appHunks }],
  },
  commands: [{ command: 'pnpm test', isTest: true, exitCode: 0 }],
  comments: [
    {
      id: 'card-comment-1',
      file: 'src/app.ts',
      line: 4,
      side: 'new' as const,
      body: 'Name the budget this retries under.',
      quote: null,
      author: 'ana',
      at,
      delivered: false,
    },
  ],
  reviewer: null,
  agentVerdict: null,
  integration: null,
}

/** `reviews.list` for the thread, newest first: the card reads the first row's review. */
const cardList = (status: 'pending' | 'accepted') => ({
  operation: 'reviews.list',
  reply: {
    ok: true as const,
    output: [
      {
        id: 'review-scene',
        runId: 'run-review-scene',
        threadId: 'thread-review-scene',
        agent: 'builder',
        mode: 'human',
        status,
        round: 1,
        createdAt: at,
        files: 1,
        comments: 1,
      },
    ],
  },
})

const cardGet = (review: typeof cardReview | typeof acceptedReview) => ({
  operation: 'reviews.get',
  reply: { ok: true as const, output: review },
})

const acceptedReview = { ...cardReview, status: 'accepted' as const, decidedBy: 'ana', decidedAt: at }

export default defineScenes({
  plugin: 'reviews',
  scenes: [
    {
      id: 'reviews-thread-diff-empty',
      label: 'A thread without a workspace: the panel says which command creates one',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'reviews.threadDiff', reply: { ok: true, output: empty } }],
    },
    {
      id: 'reviews-thread-diff-loading',
      label: 'Reading the changes',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'reviews-thread-diff-error',
      label: 'Reading the changes failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'reviews.threadDiff', reply: { ok: false, error: 'ReviewsFailure: reading the thread’s changes failed — check the workspace' } }],
    },
    {
      id: 'reviews-thread-diff',
      label: 'A thread’s changes: a file tree over two hunks, a rename, a binary file and a pending comment',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'reviews.threadDiff', reply: answer }, { operation: 'fs.readImage', reply: { ok: true, output: logo } }, pendingComment],
    },
    {
      id: 'reviews-thread-diff-phone',
      label: 'The same changes at 390 px, one column',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'reviews.threadDiff', reply: answer }, { operation: 'fs.readImage', reply: { ok: true, output: logo } }, pendingComment],
    },
    {
      id: 'reviews-changed-image',
      label: 'An added image drawn from the thread workspace instead of a binary placeholder',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'reviews.threadDiff', reply: { ok: true, output: imageFirst } },
        { operation: 'fs.readImage', reply: { ok: true, output: logo } },
      ],
    },
    {
      id: 'reviews-image-before-after',
      label: 'A modified image before and after side by side, a deleted one as it was, a renamed one from its old name',
      state: 'populated',
      viewport: 'desktop',
      fixtures: picturesBeforeAndAfter,
    },
    {
      id: 'reviews-image-before-after-phone',
      label: 'The same pictures at 390 px, before over after',
      state: 'phone',
      viewport: 'phone',
      fixtures: picturesBeforeAndAfter,
    },
    {
      id: 'reviews-card',
      label: 'The review card in a thread: the changes, the test the agent ran, a line comment and the decision',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [cardList('pending'), cardGet(cardReview)],
    },
    {
      id: 'reviews-card-phone',
      label: 'The same review card at 390 px',
      state: 'phone',
      viewport: 'phone',
      fixtures: [cardList('pending'), cardGet(cardReview)],
    },
    {
      id: 'reviews-card-decided',
      label: 'A decided review: who accepted it, no decision buttons',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [cardList('accepted'), cardGet(acceptedReview)],
    },
  ],
})
