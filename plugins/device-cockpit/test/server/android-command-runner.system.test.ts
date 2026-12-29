import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '../support/node-sync.ts'
import { tmpdir } from '../support/node-sync.ts'
import { join } from '../support/node-sync.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { makeSpawnCommandRunner } from '../../src/server/command-runner.ts'
import { makeNodeSpawner } from '../support/node-platform.ts'

const killFromPidFile = (pidFile: string): void => {
  if (!existsSync(pidFile)) {
    return
  }
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  if (Number.isFinite(pid) && pid > 0) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      void error
    }
  }
}

const withTemp = <A, E>(run: (dir: string) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'android-runner-test-'))),
    run,
    dir => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  )

describe('Android command runner', () => {
  it.effect('returns the buffered output of a normal command', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const script = join(dir, 'ok.js')
        writeFileSync(script, `process.stdout.write('hello')\nprocess.stderr.write('note')\n`)
        const runner = makeSpawnCommandRunner({ PATH: '' }, makeNodeSpawner())
        const result = yield* runner.run(process.execPath, [script], { timeoutMs: 2000 })
        expect(new TextDecoder().decode(result.stdout)).toBe('hello')
        expect(result.stderr).toBe('note')
        expect(result.exitCode).toBe(0)
      }),
    ),
  )

  it.effect('answers at once on a timeout even when a grandchild keeps the pipe open', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const script = join(dir, 'hang.js')
        const pidFile = join(dir, 'grandchild.pid')
        writeFileSync(
          script,
          `const { spawn } = require('node:child_process')
const fs = require('node:fs')
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })
fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid))
setInterval(() => {}, 1000)
`,
        )
        const runner = makeSpawnCommandRunner({ PATH: '' }, makeNodeSpawner())
        const error = yield* Effect.flip(runner.run(process.execPath, [script], { timeoutMs: 100 }))
        expect(error.message).toContain('timed out')
        yield* Effect.sync(() => killFromPidFile(pidFile))
      }),
    ),
  )

  it.effect('answers at once when output exceeds the limit', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const script = join(dir, 'flood.js')
        writeFileSync(script, `process.stdout.write('x'.repeat(10000))\nsetInterval(() => {}, 1000)\n`)
        const runner = makeSpawnCommandRunner({ PATH: '' }, makeNodeSpawner())
        const error = yield* Effect.flip(runner.run(process.execPath, [script], { timeoutMs: 5000, maxOutputBytes: 100 }))
        expect(error.message).toContain('too much output')
      }),
    ),
  )
})
