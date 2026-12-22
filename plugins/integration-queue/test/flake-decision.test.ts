import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { Flakes } from '../src/flake-signature.ts'

/**
 * The decision as the gate shell calls it: one process, one JSON input, one line per failed test, and an exit code the
 * shell acts on (0 nothing refused, 1 the line's own real red, 64 a call it cannot read). What the shell does with the
 * exit code is the lead's wiring; this proves the answer the shell reads.
 */

const test = 'apps/tui/test/pairing.test.ts > the terminal pairing > shows its lease in the status line'

const run = (input: { readonly failed: ReadonlyArray<string>; readonly messages?: Readonly<Record<string, string>> }) => ({
  kind: 'tests',
  failed: input.failed,
  messages: input.messages ?? {},
  frames: {},
  platform: 'darwin',
})

const signature = Flakes.signatureOf({ test, message: 'no matching frame', frames: undefined, platform: 'darwin' })

describe('the flake decision CLI', () => {
  it.live('answers waived-rerun and exits 0 when the same configuration passed, then refuses and exits 1 when it failed twice', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-flake-decision-' })
      const cli = path.join(import.meta.dirname, '..', 'src', 'flake-decision-main.ts')
      const write = (name: string, value: Schema.Json) =>
        Effect.andThen(fs.makeDirectory(root, { recursive: true }), fs.writeFileString(path.join(root, name), JSON.stringify(value)))
      const call = (args: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [cli, ...args], { cwd: root, stdin: 'ignore', extendEnv: true }))
          const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          const exitCode = yield* handle.exitCode

          return { out: out.trim(), exitCode }
        }).pipe(Effect.scoped)

      yield* write('first.json', run({ failed: [test], messages: { [test]: 'no matching frame' } }))
      yield* write('retry-passed.json', run({ failed: [] }))
      yield* write('retry-failed.json', run({ failed: [test], messages: { [test]: 'no matching frame' } }))
      yield* write('quarantine.json', {
        entries: [
          {
            file: 'apps/tui/test/pairing.test.ts',
            name: 'the terminal pairing > shows its lease in the status line',
            owner: 'web-ux lead',
            since: '2026-12-10',
            expires: '2026-12-17',
            platform: 'darwin',
            ceiling: 0.05,
            signature: signature.id,
            issue: 'plans/17-verification-debt.md Q19',
          },
        ],
      })
      yield* write('quarantine-expired.json', {
        entries: [
          {
            file: 'apps/tui/test/pairing.test.ts',
            name: 'the terminal pairing > shows its lease in the status line',
            owner: 'web-ux lead',
            since: '2026-11-20',
            expires: '2026-11-27',
            platform: 'darwin',
            ceiling: 0.05,
            signature: signature.id,
          },
        ],
      })

      // A second failure never reads as a rerun pass: it is quarantined only because an entry covers this signature,
      // and that lane does not refuse the line (it repeats it with a bound instead).
      yield* write('quarantine-empty.json', { entries: [] })
      // The gate shell writes vitest's own JSON report (`--reporter=json --outputFile.json`), not this tool's run shape:
      // one input contract, so the shell never re-implements the failed ids, the first assertion or the frames.
      yield* write('vitest-first.json', {
        testResults: [
          {
            name: '/tmp/land-wt/apps/tui/test/pairing.test.ts',
            status: 'failed',
            assertionResults: [
              {
                ancestorTitles: ['the terminal pairing'],
                title: 'shows its lease in the status line',
                fullName: 'the terminal pairing shows its lease in the status line',
                status: 'failed',
                failureMessages: ['AssertionError: expected 2 to be 1\n    at apps/tui/test/pairing.test.ts:12:7'],
              },
            ],
          },
        ],
      })
      yield* write('vitest-retry.json', {
        testResults: [{ name: '/tmp/land-wt/apps/tui/test/pairing.test.ts', status: 'passed', assertionResults: [] }],
      })

      // Eight cold node boots, one per decision: 0.4-0.9 s each measured on a loaded host (2026-12-22), which is this
      // test's whole 10 s budget once a lander shares the machine. The decisions read the files above and write nothing,
      // so they are asked at once instead of one after another.
      const decided = yield* Effect.all(
        {
          passed: call(['decide', '--first', 'first.json', '--retry', 'retry-passed.json', '--quarantine', 'quarantine.json', '--now', '2026-12-14']),
          // A second failure never reads as a rerun pass: it is quarantined only because an entry covers this signature,
          // and that lane does not refuse the line (it repeats it with a bound instead).
          uncovered: call(['decide', '--first', 'first.json', '--retry', 'retry-failed.json', '--quarantine', 'quarantine-empty.json', '--now', '2026-12-14']),
          covered: call([
            'decide',
            '--first',
            'first.json',
            '--retry',
            'retry-failed.json',
            '--quarantine',
            'quarantine.json',
            '--now',
            '2026-12-14',
            '--failures',
            '2',
            '--runs',
            '200',
          ]),
          expired: call(['decide', '--first', 'first.json', '--retry', 'retry-failed.json', '--quarantine', 'quarantine-expired.json', '--now', '2026-12-14']),
          usage: call(['decide', '--first', 'first.json']),
          report: call([
            'decide',
            '--first',
            'vitest-first.json',
            '--retry',
            'vitest-retry.json',
            '--quarantine',
            'quarantine-empty.json',
            '--platform',
            'darwin',
            '--now',
            '2026-12-14',
          ]),
          noPlatform: call(['decide', '--first', 'vitest-first.json', '--quarantine', 'quarantine-empty.json', '--now', '2026-12-14']),
        },
        { concurrency: 'unbounded' },
      )

      assert.strictEqual(decided.passed.exitCode, 0)
      assert.match(decided.passed.out, /^waived-rerun [0-9a-f]{8} apps\/tui\/test\/pairing\.test\.ts > /mu)
      assert.include(decided.passed.out, 'verdict=waived')

      assert.strictEqual(decided.uncovered.exitCode, 1, 'a second failure with no covering entry refuses')
      assert.match(decided.uncovered.out, /^refused apps\/tui\/test\/pairing\.test\.ts/mu)
      assert.strictEqual(decided.covered.exitCode, 0, 'a signature an entry covers runs in the non-gating lane instead of refusing the line')
      assert.match(decided.covered.out, /^waived-quarantine [0-9a-f]{8} apps\/tui\/test\/pairing\.test\.ts > /mu)

      assert.strictEqual(decided.expired.exitCode, 1)
      assert.include(decided.expired.out, 'expired')
      assert.include(decided.expired.out, 'verdict=refused')

      assert.strictEqual(decided.usage.exitCode, 64, 'a call with no quarantine file is a usage error, never a silent pass')

      assert.strictEqual(decided.report.exitCode, 0, 'a vitest report is read as the run it printed')
      assert.match(
        decided.report.out,
        /^waived-rerun [0-9a-f]{8} apps\/tui\/test\/pairing\.test\.ts > the terminal pairing > shows its lease in the status line$/mu,
      )
      assert.strictEqual(decided.noPlatform.exitCode, 64, 'a vitest report without a platform is a usage error, never a guess')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
