import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeGithubGh } from '@notrecode/host/github-cli'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { decide } from '../src/decide.ts'
import { makeGh } from '../src/gh.ts'

/**
 * `plans/17-verification-debt.md` PS1: the steward works against the real `gh` and GitHub's JSON — `reviews` and a
 * `statusCheckRollup` that mixes both entry shapes (a `CheckRun` with `name`/`status`/`conclusion`, a legacy commit
 * `StatusContext` with `context`/`state`). The seam test (`pr-steward.test.ts`) reads hand-written snapshots, so it
 * proves the rules and nothing about the shapes `gh` prints. This file decodes one recorded document through the
 * steward's own `gh.ts` and asserts the decision it leads to, against what the document itself says.
 *
 * The recording is of a **closed** PR: that state never changes again, so the file does not drift. The decision is a
 * stop — and its `seen.pr` snapshot is where the rollup and the reviews are read, which is the part PS1 is about.
 *
 * Without the recording the test skips, naming the command that writes it (`fixtures/gh-recorded/README.md`), and PS1
 * stays unproven. With `NOTRECODE_VERIFY_GH_PR` (`owner/name#12`) it runs the same assertions against the real CLI: that is
 * the live half `verification/src/checks/gh.ts` (`pr-steward/check`) runs.
 */

/** The `--json` field list `src/gh.ts` asks for; a document of any other list is not a document of this code. */
const fields = 'state,title,url,reviewDecision,mergeStateStatus,headRefOid,statusCheckRollup,comments,reviews'

/** The conclusions the steward counts as failing (`src/decide.ts`); a `StatusContext` reports the same words in `state`. */
const failing = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'])

/** `statusCheckRollup` mixes two shapes: only the parts this test reads, and null for the parts a shape omits. */
const Entry = Schema.Struct({
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  context: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const Review = Schema.Struct({ state: Schema.optionalKey(Schema.NullOr(Schema.String)), body: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const Document = Schema.Struct({
  state: Schema.String,
  url: Schema.optionalKey(Schema.String),
  reviewDecision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  statusCheckRollup: Schema.optionalKey(Schema.NullOr(Schema.Array(Entry))),
  reviews: Schema.optionalKey(Schema.NullOr(Schema.Array(Review))),
})
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Document))

/** `https://github.com/owner/name/pull/12` → the `gh` target; the recording names its own PR. */
const linkOf = (url: string) => {
  const found = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/u.exec(url)
  return found === null ? null : { repo: found[1] ?? '', number: Number(found[2]) }
}

/** The PR the periodic check points this file at; unset, it replays the recording. */
const live = globalThis.process.env['NOTRECODE_VERIFY_GH_PR'] ?? ''

/** The recording, or `null` when nobody has recorded it: the absence is a skip with the reason, never a pass. */
const recorded = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = yield* path.fromFileUrl(new URL('./fixtures/gh-recorded/closed-pr.json', import.meta.url))

    return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : null
  }).pipe(
    Effect.catch(() => Effect.succeed(null)),
    Effect.provide(NodeServices.layer),
  ),
)

const absent =
  recorded !== null || live !== ''
    ? undefined
    : 'no recording: run the `gh pr view` command in plugins/pr-steward/test/fixtures/gh-recorded/README.md, or set NOTRECODE_VERIFY_GH_PR=owner/name#12 to run it live'

/** A stand-in for `gh` that prints one document, byte for byte: no real `gh` runs in a test (plans/17 PS1). */
const replayGh = (text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-gh-recorded-' })
    const printed = path.join(dir, 'closed-pr.json')
    yield* fs.writeFileString(printed, text)
    const script = path.join(dir, 'gh')
    yield* fs.writeFileString(script, ['#!/bin/sh', `cat "${printed}"`, ''].join('\n'))
    yield* fs.chmod(script, 0o755)

    return script
  })

/** The document as the real CLI prints it: the live half's independent copy, so the assertions are not the code's own. */
const ask = (pr: { readonly repo: string; readonly number: number }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make('gh', ['pr', 'view', String(pr.number), '--repo', pr.repo, '--json', fields], {
          stdin: 'ignore',
          forceKillAfter: '1 second',
        }),
      )
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )
      if (Number(exitCode) !== 0) return yield* Effect.die(`gh pr view exited ${exitCode}: ${stderr.slice(0, 300)} (is gh signed in?)`)

      return stdout
    }),
  )

describe('pr-steward decodes a recorded gh pr view', () => {
  it.live.skipIf(absent !== undefined)(
    'a closed PR whose rollup mixes CheckRuns and StatusContexts stops the steward, with both shapes read',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          /** The document, and the `gh` the steward runs: the recording through a script, or the real CLI. */
          const target = yield* Effect.gen(function* () {
            if (live !== '') {
              const [repo, number] = live.split('#')
              if (repo === undefined || number === undefined) return yield* Effect.die(`NOTRECODE_VERIFY_GH_PR must be owner/name#12, not ${live}`)
              return { gh: 'gh', text: yield* ask({ repo, number: Number(number) }), repo, number: Number(number) }
            }
            if (recorded === null) return yield* Effect.die(`no recording and no NOTRECODE_VERIFY_GH_PR: ${absent ?? ''}`)
            const document = decodeDocument(recorded)
            if (document._tag === 'None') return yield* Effect.die(`the gh pr view document does not decode as one: ${recorded.slice(0, 300)}`)
            const link = linkOf(document.value.url ?? '')
            if (link === null) return yield* Effect.die(`no /owner/name/pull/<n> in the document's url: ${String(document.value.url)}`)

            return { gh: yield* replayGh(recorded), text: recorded, ...link }
          })

          const document = decodeDocument(target.text)
          if (document._tag === 'None') return yield* Effect.die('the gh pr view document does not decode as one')
          const written = document.value
          assert.include(['CLOSED', 'MERGED'], written.state, 'the recording must be of a closed or merged PR: no other state stays put')

          // gh.ts's own decode, then the rule: a document the steward cannot read fails here, before any decision.
          const view = yield* makeGh(yield* makeGithubGh(), target).view
          const decision = decide({ previous: null, view, config: { repo: target.repo, number: target.number, threadId: 'recorded' } })

          assert.deepStrictEqual(
            decision.plan,
            { _tag: 'Stop', phase: written.state === 'MERGED' ? 'merged' : 'closed' },
            'a closed PR stops the steward, whatever its checks say',
          )

          const rollup = written.statusCheckRollup ?? []
          /** A commit `StatusContext`: it reports `context` and `state`, and no `status`/`conclusion`. */
          const contexts = rollup.filter(entry => (entry.context ?? null) !== null)
          /** A `CheckRun`: it reports `name` and `status`/`conclusion`. */
          const runs = rollup.filter(entry => (entry.context ?? null) === null)
          assert.isAtLeast(contexts.length, 1, 'the recording must carry a StatusContext: the legacy shape is half of what PS1 is about')
          assert.isAtLeast(runs.length, 1, 'the recording must carry a CheckRun: the modern shape is the other half')

          const failed = rollup.filter(entry => failing.has(entry.conclusion ?? entry.state ?? '')).map(entry => entry.name ?? entry.context ?? '')
          for (const name of failed) assert.include(decision.seen.pr.failingChecks, name, `the rollup's failing entry ${name} is named in the snapshot`)
          if (rollup.length === 0) assert.strictEqual(decision.seen.pr.checks, 'none', 'an empty rollup is no checks')
          else if (failed.length > 0)
            assert.strictEqual(decision.seen.pr.checks, 'failing', 'the rollup aggregates both shapes: a failing entry of either kind makes the head failing')
          else assert.notStrictEqual(decision.seen.pr.checks, 'failing', 'nothing failed, so the head is not failing')

          assert.strictEqual(decision.seen.pr.review, written.reviewDecision ?? null, 'the review decision is read as gh reports it')
          const actionable = (written.reviews ?? []).filter(review => (review.body ?? '').trim() !== '' || review.state === 'CHANGES_REQUESTED')
          assert.isAtLeast(decision.seen.pr.feedback, actionable.length, 'the recorded reviews are read as feedback')
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
    // Two gh calls at most (the fake prints a file, the live run goes over the network twice).
    15_000,
  )
})
