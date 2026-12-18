import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Serve's heap held one `messages.watch` snapshot of all 25 850 messages of a coordinator thread (74 MB of 204 MB
 * retained): the stream that sent the first page kept it for as long as the watch stayed open.
 *
 * The child (`./fixtures/watch-snapshot-collect.ts`) is the only process with `--expose-gc`: it opens a watch, takes the
 * snapshot, forces collections with the watch still open and reports whether the snapshot's messages were collected.
 */

const child = new URL('./fixtures/watch-snapshot-collect.ts', import.meta.url).pathname

const Report = Schema.Struct({ snapshotSize: Schema.Number, collected: Schema.Boolean, live: Schema.Boolean })
const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Report))

/** A failed child still prints one JSON line: its reason and the next step, which the assertion reports. */
const Failure = Schema.Struct({ failed: Schema.String, hint: Schema.String })

const lastLine = (text: string) => text.trim().split('\n').at(-1) ?? ''

const run = Effect.scoped(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, ['--expose-gc', child], { extendEnv: true, stdout: 'pipe', stderr: 'pipe' }))
    const [stdout, stderr, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      { concurrency: 3 },
    )

    return { stdout, stderr, code: Number(code) }
  }),
).pipe(Effect.provide(NodeServices.layer))

describe('an open messages.watch', () => {
  it.live(
    'lets go of the snapshot it sent while it keeps delivering deltas',
    () =>
      Effect.gen(function* () {
        const ran = yield* run
        const line = lastLine(ran.stdout)
        assert.strictEqual(ran.code, 0, `${ran.stdout}${ran.stderr}`)
        const failed = Schema.decodeUnknownOption(Failure)(line)
        assert.isTrue(failed._tag === 'None', failed._tag === 'Some' ? `${failed.value.failed} — ${failed.value.hint}` : ran.stdout)
        const report = decodeReport(line)

        assert.strictEqual(report.snapshotSize, 50, 'the snapshot carried the whole thread')
        assert.isTrue(report.live, 'the watch was still open and delivered the next message')
        assert.isTrue(report.collected, 'the snapshot outlived its delivery: the watch stream still holds its first page')
      }),
    // Spawns one Node child that boots the threads plugin on a scratch database.
    60_000,
  )
})
