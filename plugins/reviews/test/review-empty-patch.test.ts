import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { type ThreadDiff, reviewsThreadDiff } from '@notrecode/reviews/thread-diff'
import reviewScreen from '@notrecode/reviews/tui/review'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsCreate } from '@notrecode/threads/contracts'
import { ShellJobs, Workspace, toolsCorePlugin } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { workspacesCreate } from '@notrecode/workspace/contracts'
import { Effect, Fiber, FileSystem, Layer, Path, Schema, type Scope, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import * as Terminal from 'effect/Terminal'
import {
  darkTheme,
  view,
  Paint,
  runTui,
  makeFrames,
  makeTestTerminal,
  scratchHome,
  frameMatching,
  settledFrame,
  bootedConnection,
  loadedBuiltins,
  threadScreenBuiltins,
  type Seen,
} from '@notrecode/cli-plugin/testing/tui'

/**
 * An empty Review screen says which empty it is. `reviews.threadDiff` answers `files: []` for two different facts — the
 * workspace matches its base, or the patch was omitted because not one whole file of it fits the byte bound — and a third
 * one, `source: 'none'`, means the thread has no workspace at all. The screen drew zero rows for the first two, so the TUI
 * printed its generic "nothing yet" and a person could not tell a clean tree from a change set it never read.
 *
 * The three cases are asserted through the screen's own row projector and its `d` read, then the first two again end to
 * end: a real jj repository, its real workspace, the real `reviews.threadDiff`, and one file large enough that `clipPatch`
 * (`plugins/workspace/src/workspaces.ts`) drops it whole and answers `patch: ''` with `truncated: true`.
 */

/** The thread screen, the review it opens, and the two plugins whose context rows the recorded frames hold. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'reviews', 'branch-map', 'host-open'])

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

const jj = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* ChildProcess.make('jj', args, { cwd, env: jjEnvironment, extendEnv: true, stdin: 'ignore' })
      const [exitCode, stdout] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })
      if (Number(exitCode) !== 0) return yield* Effect.die(`jj ${args.join(' ')} exited ${exitCode}`)

      return stdout
    }),
  )

/** A repository holding one file on `main`, with an empty working copy above it. */
const initRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-review-empty-repo-' })
  // A thread workspace defaults to the sibling `<root>-threads`, which the scoped temporary directory does not cover.
  yield* Effect.addFinalizer(() => fs.remove(`${root}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  yield* jj(root, ['git', 'init'])
  yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
  yield* jj(root, ['describe', '-m', 'base'])
  yield* jj(root, ['bookmark', 'create', 'main', '-r', '@'])
  yield* jj(root, ['new'])

  return root
})

/** A file whose patch cannot fit the bound: 64 KiB of it is the runner's own, and its header falls off the head. */
const hugeFile = Array.from({ length: 3_000 }, (_, line) => `line ${line} ${'x'.repeat(40)}`).join('\n')

/**
 * The file and shell tools with a root of their own: the SDK's connection carries neither `Workspace` nor `ShellJobs`,
 * which the `tools` entry provides at setup (`plugins/tools-core/src/tools-entry.ts`), and a test has no project to resolve. The
 * workspace plugin then answers `workspace.root` for the thread's own workspace, as `notre` boots it.
 */
const toolsIn = (root: string) => {
  const tools = toolsCorePlugin()
  return definePlugin({
    id: tools.id,
    version: tools.version,
    operations: tools.operations ?? [],
    setup: Effect.flatMap(Layer.build(Layer.mergeAll(Workspace.layer(root), ShellJobs.layer)), context => Effect.provide(tools.setup, context)),
  })
}

/**
 * The home's one switch: the landing queue ships on and requires `workspace`, which requires `tools`. This suite mounts
 * both by hand (a real tools-core and workspace plugin on a scratch root), so the built-in entries stay off here.
 */
const homeConfig = { plugins: { builtin: { inbox: { enabled: false }, 'integration-queue': { enabled: false } } } }

/** The connection a thread with a real JJ workspace needs: tools-core, workspace, and the real reviews plugin. */
const connect = (options: { readonly home: string; readonly root: string }) =>
  bootedConnection({
    home: options.home,
    project: null,
    onlyBuiltins: builtins,
    capabilities: ['models', 'agent-loop'],
    scripted: [{ text: ['Ready.'] }],
    plugins: [toolsIn(options.root), workspacePlugin({ environment: jjEnvironment })],
  })

/** What `reviews.threadDiff` answers, with the fields one case changes. */
const answer = (change: Partial<ThreadDiff>): ThreadDiff => ({
  threadId: 't-1',
  base: 'abcdef0123456789',
  source: 'jj',
  files: [],
  stats: { files: 0, additions: 0, deletions: 0, binary: 0 },
  repos: [],
  truncated: false,
  note: null,
  ...change,
})

const labels = (output: Schema.Json) => reviewScreen.rows(output).map(row => row.label)

/** The one row an empty change set draws, as a reader meets it: the label states the fact, the detail the next step. */
const rowText = (output: Schema.Json) => {
  const [row] = reviewScreen.rows(output)
  if (row === undefined) throw new Error('an empty change set drew no row at all: the list prints its generic "nothing yet"')
  return `${row.label} · ${row.detail}`
}

const detailOf = (output: Schema.Json) => reviewScreen.rows(output)[0]?.detail ?? ''

const diffAction = (output: Schema.Json) => {
  const action = reviewScreen.actions.find(candidate => candidate.key === 'd')
  if (action?.format === undefined) throw new Error('the review screen has no `d` Changes action with a format')
  return action.format(output)
}

/**
 * Thread ids and jj revision ids are minted per run: the snapshots keep the frame's shape, with both folded. A narrow
 * frame clips the id the omitted-patch hint prints mid-uuid, so the fold covers a run of hex and dashes, not only a
 * whole uuid.
 */
const clean = (text: string) =>
  text
    .replace(/[0-9a-f]{8,}(?:-[0-9a-f]{2,})*/gu, '<id>')
    // Independent context items can arrive in either order; the frame keeps the column's own order, Changes above Where.
    .replace(/([^\n]*│ Where ·[^\n]*\n)([^\n]*│ Changes ·[^\n]*\n)/gu, '$2$1')
    // Branch counts depend on the local jj version (a fresh workspace is a branch on 0.48, not on 0.47).
    .replace(/Branch map · \d+ live · \d+ inactive/gu, 'Branch map · # live · # inactive')

/** A frame's text with its borders and wrapping folded, for a sentence the pager wraps across rows. */
const oneLine = (text: string) => text.replace(/[│┌┐└┘─]/gu, ' ').replace(/\s+/gu, ' ')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

/**
 * Frames are evidence next to the feature (golden rule 9), written only with `NOTRECODE_SCREENSHOTS=1`. The hint names the
 * thread's own id, which is minted per run, so the recorded frame folds it the way the snapshot does: the evidence states
 * the shape of the row, and a re-record of an unchanged screen rewrites the same file. The folded id happens to leave the
 * escape sequences alone: an SGR parameter run is shorter than the eight characters a fold needs.
 */
const record = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (process.env['NOTRECODE_SCREENSHOTS'] !== '1') return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'g2-review-empty')
    yield* fs.makeDirectory(directory, { recursive: true })
    const suffix = `${seen.model.width}x${seen.model.height}`
    yield* fs.writeFileString(path.join(directory, `${name}-${suffix}.txt`), `${clean(seen.text)}\n`)
    const colored = Paint.frame({ previous: undefined, next: view(seen.model, darkTheme).screen, depth: 'truecolor', cursor: null })
    yield* fs.writeFileString(path.join(directory, `${name}-${suffix}.ansi`), `${clean(colored)}\n`)
  })

const settled = (seen: Seen) => seen.model.connection === 'ready'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('an empty Review screen', () => {
  it('names a clean workspace, an omitted patch and no workspace as three different rows', () => {
    const clean = answer({})
    assert.deepStrictEqual(labels(clean), ['○ no changed files'], 'a complete empty change set is one row, not an empty screen')
    assert.include(rowText(clean), 'matches its base abcdef012345', 'the row names the base the workspace matches')
    assert.notInclude(rowText(clean), 'omitted', 'nothing was cut, so the row does not claim a truncated patch')

    const omitted = answer({ truncated: true })
    assert.deepStrictEqual(labels(omitted), ['○ patch omitted'], 'a truncated empty change set is its own row')
    assert.include(rowText(omitted), 'omitted', 'the row says the patch was omitted, not that nothing changed')
    assert.include(rowText(omitted), 'notre threads changes t-1 --max-bytes', 'and names how to read this thread’s change set')
    assert.notInclude(rowText(omitted), 'no changed files', 'a truncated change set never reads as a clean tree')

    const none = answer({ source: 'none', note: 'This thread has no workspace yet: create one with `notre workspaces create`.' })
    assert.deepStrictEqual(labels(none), ['no workspace'], 'the no-workspace row stays as it was')
    assert.include(detailOf(none), 'create one with `notre workspaces create`', 'and keeps its own hint')
    assert.notInclude(rowText(none), 'omitted', 'a thread with no workspace has no change set to call cut')
    assert.notInclude(rowText(omitted), 'no workspace', 'the omitted patch is not the no-workspace hint')
  })

  it('tells the same two facts in the `d` read instead of a zero-file patch', () => {
    const clean = diffAction(answer({}))
    assert.include(clean, 'no changed files', 'the read names the clean workspace')
    assert.notInclude(clean, '0 files', 'not a patch of nothing')
    assert.notInclude(clean, '+++ b/', 'and no patch')

    const omitted = diffAction(answer({ truncated: true }))
    assert.include(omitted, 'omitted', 'the read says the patch was omitted')
    assert.include(omitted, 'notre threads changes t-1 --max-bytes', 'and names the inspection path, with this thread in it')
    assert.notInclude(omitted, '+++ b/', 'with no partial patch')

    const none = diffAction(answer({ source: 'none', note: 'This thread has no workspace yet.' }))
    assert.include(none, 'no workspace', 'the read keeps the no-workspace line')
    assert.notInclude(none, 'omitted', 'which is not the omitted patch')
  })
})

describe('the Review screen on a real workspace', () => {
  live(
    'says a clean workspace has no changed files, then says one huge file was omitted',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repo = yield* initRepo
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-review-root-' })
        const home = yield* scratchHome(homeConfig)
        const connection = yield* connect({ home, root })
        yield* Effect.addFinalizer(() => connection.close)
        const thread = yield* connection.invoke(threadsCreate, { title: 'Review a clean tree' })
        const workspace = yield* connection.invoke(workspacesCreate, { thread: thread.id, project: repo })

        // A thread whose workspace no one touched is the clean case: real jj, real reviews.threadDiff, zero files.
        const clean = yield* connection.invoke(reviewsThreadDiff, { threadId: thread.id })
        assert.deepStrictEqual(clean.files, [], 'the workspace holds no change')
        assert.strictEqual(clean.truncated, false)
        assert.deepStrictEqual(labels(clean), ['○ no changed files'], 'and the screen says exactly that')

        // One file over the bound: the runner keeps its last 64 KiB, the file's header goes with the dropped head, so
        // `clipPatch` keeps no whole file and answers `patch: ''` with `truncated: true`.
        yield* fs.writeFileString(path.join(workspace.path, 'huge.txt'), `${hugeFile}\n`)
        const bounded = yield* connection.invoke(reviewsThreadDiff, { threadId: thread.id, maxBytes: 1_000 })
        assert.deepStrictEqual(bounded.files, [], 'not one whole file fits the bound')
        assert.strictEqual(bounded.truncated, true, 'and the read says the patch was cut')
        assert.deepStrictEqual(labels(bounded), ['○ patch omitted'], 'the screen says the patch was omitted, not that nothing changed')
        assert.include(detailOf(bounded), `notre threads changes ${thread.id} --max-bytes`, 'and names the way to read it whole')
        assert.strictEqual(reviewScreen.load.operation, 'reviews.threadDiff', 'both rows come from the one read the screen loads')
      }),
    60_000,
  )

  live(
    'draws the clean row, then the omitted row, in the TUI',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repo = yield* initRepo
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-review-root-' })
        const home = yield* scratchHome(homeConfig)
        const connection = yield* connect({ home, root })
        yield* Effect.addFinalizer(() => connection.close)
        const thread = yield* connection.invoke(threadsCreate, { title: 'Review the parser' })
        const workspace = yield* connection.invoke(workspacesCreate, { thread: thread.id, project: repo })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('Review the parser'), 'the sidebar thread')

        // Two shift+tabs reach the sidebar; Enter opens the thread whose change set the screen reads.
        yield* term.press('shift+tab', 'shift+tab', 'return')
        // The status line's `ctx` comes from a read of its own: wait for it, or a loaded run snapshots the line without it.
        yield* frameMatching(frames, seen => seen.model.selected === thread.id && seen.model.context !== null, 'the opened thread and its context')

        yield* term.type('/review')
        yield* term.press('return')
        const clean = yield* settledFrame(frames, seen => seen.text.includes('○ no changed files'), 'the clean row')
        assert.notInclude(clean.text, 'nothing yet', 'the generic empty line is gone')
        yield* record('review-clean', clean)
        yield* snapshot('review-empty-clean', clean)

        // The same workspace, one file over the runner's own 64 KiB bound: the patch is omitted at the default bound too.
        yield* fs.writeFileString(path.join(workspace.path, 'huge.txt'), `${hugeFile}\n`)
        yield* term.press('escape')
        yield* term.type('/review')
        yield* term.press('return')
        const omitted = yield* settledFrame(frames, seen => seen.text.includes('○ patch omitted'), 'the omitted patch row')
        assert.notInclude(omitted.text, 'no changed files', 'an omitted patch is never shown as a clean tree')
        yield* record('review-omitted', omitted)
        yield* snapshot('review-empty-omitted', omitted)

        // `d` reads the same fact again: a pager wraps, so there the command is readable in full.
        yield* term.type('d')
        const read = yield* settledFrame(frames, seen => seen.model.overlay._tag === 'OpResult' && seen.text.includes('omitted'), 'the d read')
        assert.include(oneLine(read.text), `notre threads changes ${thread.id} --max-bytes <bytes>`, 'the read names the inspection path')
        assert.notInclude(read.text, '+++', 'and prints no patch it does not have')
        yield* record('review-omitted-read', read)
        yield* snapshot('review-empty-omitted-read', read)

        // A wider terminal: the same row, its detail on one line instead of clipped — evidence of both sizes.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'review', 'the screen after the read')
        yield* term.press('escape')
        yield* term.resize(120, 40)
        yield* frameMatching(frames, seen => seen.model.width === 120 && settled(seen), 'the wide terminal')
        yield* term.type('/review')
        yield* term.press('return')
        const wide = yield* settledFrame(frames, seen => seen.model.width === 120 && seen.text.includes('○ patch omitted'), 'the wide omitted row')
        // A row is one clipped line at either width: it carries the command and the start of this thread's id, and the pager
        // above is where the whole id is readable.
        assert.include(wide.text, `notre threads changes ${thread.id.slice(0, 8)}`, 'at 120 columns the row names the inspection path and this thread')
        yield* record('review-omitted', wide)
        yield* snapshot('review-empty-omitted', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    90_000,
  )
})
