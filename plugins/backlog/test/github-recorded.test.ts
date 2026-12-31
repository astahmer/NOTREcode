import type { TrackerSource } from '@notrecode/outside-sync/sources'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { backlogComment, backlogGet, backlogList, backlogMove, backlogSources, backlogSync } from '../src/contracts.ts'
import { scratch, session } from './harness.ts'

/**
 * `plans/17-verification-debt.md` BL1: `backlog.sync` works against the real `gh` CLI and a real repository. The sync
 * test runs a fake `gh` answering hand-written state (`test/fixtures/fake-gh.mjs`), which proves the round trip and
 * nothing about the JSON `gh` prints. This file replays one recorded conversation instead — verbatim output of the calls
 * `src/github-tracker.ts` makes — and proves the mapping the ledger's row words: `state` decides what is imported,
 * `labels` become tags, `number` becomes the external key; then a comment, a close and a reopen go back through `gh`.
 *
 * Without the recording the test skips, naming the commands that write it (`fixtures/gh-recorded/README.md`), and BL1
 * stays unproven. With `NOTRECODE_VERIFY_GH_REPO` (`owner/name`, a scratch repository) it runs the same round trip against
 * the real CLI — the live half `verification/src/checks/gh.ts` (`backlog/github-sync`) runs. It writes (a comment, a
 * close, a reopen) only to that named repository and refuses to run without it.
 */

/** One call the test's `gh` recorded: its argv. The file holds one such array per line. */
const decodeCall = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** The fields of one recorded issue this test reads back: the rest of `gh`'s answer is ignored, as the tracker ignores it. */
const GhIssue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  state: Schema.String,
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  url: Schema.String,
})
const decodeIssues = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(GhIssue)))

/** `https://github.com/owner/name/issues/3` → `owner/name`: the recording names the repository it is of. */
const repoOf = (url: string) => /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/\d+/u.exec(url)?.[1] ?? ''

/** The scratch repository the periodic check points this file at; unset, it replays the recording and writes nothing. */
const live = globalThis.process.env['NOTRECODE_VERIFY_GH_REPO'] ?? ''

/** The recording, or `null` when nobody has recorded it: the absence is a skip with the reason, never a pass. */
const readRecording = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const list = yield* path.fromFileUrl(new URL('./fixtures/gh-recorded/issue-list.json', import.meta.url))
  const comment = yield* path.fromFileUrl(new URL('./fixtures/gh-recorded/issue-comment.txt', import.meta.url))
  if (!(yield* fs.exists(list)) || !(yield* fs.exists(comment))) return null

  return { list: yield* fs.readFileString(list), comment: yield* fs.readFileString(comment) }
}).pipe(
  Effect.catch(() => Effect.succeed(null)),
  Effect.provide(NodeServices.layer),
)

// A live run must never read a fixture, even when both files are present.
const recordingFor = <A>(repo: string, read: Effect.Effect<A>) => (repo === '' ? read : Effect.succeed(null))
const recorded = await Effect.runPromise(recordingFor(live, readRecording))

it.effect('an explicit scratch repository bypasses replay even when a recording is available', () =>
  Effect.gen(function* () {
    let reads = 0
    const read = Effect.sync(() => ++reads)
    assert.isNull(yield* recordingFor('owner/disposable', read))
    assert.strictEqual(reads, 0)
    assert.strictEqual(yield* recordingFor('', read), 1)
    assert.isNull(yield* recordingFor('', Effect.succeed(null)))
  }),
)

const absent =
  recorded !== null || live !== ''
    ? undefined
    : 'no recording: run the two `gh issue …` commands in plugins/backlog/test/fixtures/gh-recorded/README.md, or set NOTRECODE_VERIFY_GH_REPO only for a disposable repository authorized for writes'

describe('backlog.sync replays a recorded gh issue list', () => {
  it.live.skipIf(absent !== undefined)(
    'imports what gh reported, then pushes a comment, a close and a reopen through gh',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const recordedIssues = recorded === null ? null : Option.getOrNull(decodeIssues(recorded.list))
        if (recorded !== null && recordedIssues === null)
          return yield* Effect.die(`the recording does not decode as a gh issue list: ${recorded.list.slice(0, 300)}`)
        const open = (recordedIssues ?? []).filter(issue => issue.state.toLowerCase() === 'open')
        const repo = live !== '' ? live : repoOf((recordedIssues ?? [])[0]?.url ?? '')
        if (repo === '') return yield* Effect.die('the recording names no repository: its first issue needs an /owner/name/issues/<n> url')

        /** The recording copied into a temp directory, served by the replay script; or the real CLI on the scratch repo. */
        const target = yield* Effect.gen(function* () {
          if (recorded !== null && recordedIssues !== null) {
            const dir = path.join(dirs.root, 'recorded-gh')
            yield* fs.makeDirectory(dir, { recursive: true })
            yield* fs.writeFileString(path.join(dir, 'issue-list.json'), recorded.list)
            yield* fs.writeFileString(path.join(dir, 'issue-comment.txt'), recorded.comment)
            const script = yield* path.fromFileUrl(new URL('./fixtures/fake-gh-replay.mjs', import.meta.url))
            const source: TrackerSource = {
              id: 'gh',
              kind: 'github',
              push: true,
              repo,
              command: globalThis.process.execPath,
              args: [script, '--recorded', dir],
            }
            return { source, calls: path.join(dir, 'calls.jsonl') }
          }

          const source: TrackerSource = { id: 'gh', kind: 'github', push: true, repo }
          return { source, calls: null }
        })

        return yield* session(
          { home: dirs.home, workspace: dirs.workspace, backlog: { sources: [target.source] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const [first] = yield* kernel.invoke(backlogSync, {})
            assert.isNull(first?.error ?? null, 'a recorded gh issue list is what the tracker reads: no failure')
            if (recordedIssues !== null) {
              assert.lengthOf(first?.imported ?? [], open.length, 'only issues gh reports as open are imported: `state` is read, not guessed')
              const board = (yield* kernel.invoke(backlogList, {})).items
              const issue = open[0]
              const item = issue === undefined ? undefined : board.find(each => each.external?.key === `${repo}#${issue.number}`)
              if (issue === undefined || item === undefined) return yield* Effect.die('the first open issue of the recording was not imported')
              assert.strictEqual(item.title, issue.title, 'the title is gh`s title')
              assert.deepStrictEqual(
                item.tags,
                issue.labels.map(label => label.name),
                'the labels become tags, in gh`s order',
              )
            }

            const board = (yield* kernel.invoke(backlogList, {})).items
            const item = board[0]
            if (item === undefined)
              return yield* Effect.die(`${repo} needs at least one open issue: the round trip comments on, closes and reopens the first one it imported`)

            yield* kernel.invoke(backlogComment, { id: item.id, body: 'a comment notrecode pushes through gh' })
            yield* kernel.invoke(backlogMove, { id: item.id, status: 'done' })
            const [second] = yield* kernel.invoke(backlogSync, { source: 'gh' })
            assert.deepStrictEqual(
              second?.pushed.map(push => push.change),
              ['comment', 'close'],
              'a local comment and a local close reach gh on the next sync',
            )

            if (target.calls !== null) {
              const calls = (yield* fs.readFileString(target.calls))
                .split('\n')
                .filter(line => line !== '')
                .flatMap(line => Option.toArray(decodeCall(line)))
              const number = item.external?.key.slice(item.external.key.lastIndexOf('#') + 1) ?? ''
              assert.isTrue(
                calls.some(call => call[0] === 'issue' && call[1] === 'comment' && call[2] === number && call.includes('--repo') && call.includes(repo)),
                `the comment is pushed as \`gh issue comment ${number} --repo ${repo} --body …\`: ${JSON.stringify(calls)}`,
              )
              assert.isTrue(
                calls.some(call => call[0] === 'issue' && call[1] === 'close' && call[2] === number),
                `the close is pushed as \`gh issue close ${number} --repo ${repo} --comment …\`: ${JSON.stringify(calls)}`,
              )
              const url = recorded?.comment.trim() ?? ''
              const pushed = (yield* kernel.invoke(backlogGet, { id: item.id })).comments.filter(comment => comment.body.startsWith('a comment notrecode'))
              assert.deepStrictEqual(
                pushed.map(comment => comment.externalId),
                [url.slice(url.lastIndexOf('#') + 1)],
                'the pushed comment takes the id gh printed, so the next fetch recognizes it instead of importing it twice',
              )
            }

            yield* kernel.invoke(backlogMove, { id: item.id, status: 'todo' })
            const [third] = yield* kernel.invoke(backlogSync, { source: 'gh' })
            assert.deepStrictEqual(
              third?.pushed.map(push => push.change),
              ['reopen'],
              'moving it back reopens the issue on gh',
            )
            const [status] = yield* kernel.invoke(backlogSources, {})
            assert.isNull(status?.lastError ?? null, 'every gh call this round exits 0')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The recording spawns the fake gh once per call, and a live run spawns the real CLI over the network: about ten calls.
    30_000,
  )
})
