import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { expect } from 'vitest'
import { Preflight } from '../main.ts'

/**
 * The preflight must answer as the landing gate would: every red step named at once, and the steps the lander repairs
 * itself (fmt, regen, map, and features beside one of them) never failing it — otherwise it refuses lines the gate lands.
 */

const outcome = (name: string, code: number) => ({ name, code, millis: 1000, stdout: '', stderr: '' })

describe('the preflight verdict', () => {
  it('names every red step, not the first one', () => {
    const verdict = Preflight.judge([outcome('typecheck', 1), outcome('lint', 1), outcome('fmt', 0), outcome('features', 1)])
    expect(verdict.failing).toEqual(['typecheck', 'lint', 'features'])
    expect(verdict.repaired).toEqual([])
  })

  it('leaves fmt, regen and map to the lander, and features beside them', () => {
    const verdict = Preflight.judge([outcome('typecheck', 0), outcome('regen', 1), outcome('features', 1), outcome('fmt', 1)])
    expect(verdict.failing).toEqual([])
    expect(verdict.repaired).toEqual(['regen', 'features', 'fmt'])
  })

  it('ends with one line naming the red steps and the repaired ones', () => {
    const lines = Preflight.report([outcome('typecheck', 1), outcome('regen', 1)])
    expect(lines).toEqual([
      'red typecheck 1.0 s',
      'fix regen 1.0 s',
      'preflight: red typecheck; fix them all, then run it again; the lander regenerates and commits regen at landing',
    ])
  })

  it('shows a green step its own summary line, so a lint that read files says how many', () => {
    const lint = { ...outcome('lint', 0), stdout: 'Finished in 9s on 6612 files.\nlint: all 6 steps green; oxlint read 6612 files\n' }
    expect(Preflight.report([lint, outcome('fmt', 0)])).toEqual([
      'ok  lint 1.0 s (lint: all 6 steps green; oxlint read 6612 files)',
      'ok  fmt 1.0 s',
      'preflight: green',
    ])
  })

  it('runs the gate static steps, then the whole-tree guards the gate would otherwise only run as tests', () => {
    expect(Preflight.steps.map(step => step.name)).toEqual(['typecheck', 'lint', 'fmt', 'regen', 'map', 'features', 'agents', 'guards'])
  })

  it('typechecks the affected packages like the gate, instead of forcing the whole repository', () => {
    expect(Preflight.steps.find(step => step.name === 'typecheck')?.command).toEqual(['node', 'tooling/typecheck/main.ts'])
  })

  it('runs the local typecheck step of `node --run typecheck` on a machine that does not send its checks to the fleet', () => {
    expect(Preflight.stepsFor(false).find(step => step.name === 'typecheck')?.command).toEqual(['node', '--run', 'typecheck'])
    // The same eight steps in the same order: only the typecheck command is this machine's.
    expect(Preflight.stepsFor(false).map(step => step.name)).toEqual(Preflight.steps.map(step => step.name))
  })

  it('sends it to the fleet with the one command `node --run check` runs there', () => {
    expect(Preflight.stepsFor(true).find(step => step.name === 'typecheck')?.command).toEqual(['node', '--run', 'test:remote', '--', 'typecheck'])
    expect(Preflight.stepsFor(true).map(step => step.name)).toEqual(Preflight.steps.map(step => step.name))
  })
  it('keeps the head of a long red output, where a ratchet names the rule over its cap', () => {
    const output = ['over cap: rule-a 3 > 2', ...Array.from({ length: 60 }, (_, index) => `  finding ${index}`), 'lint: 1 of 6 steps red: ratchet'].join('\n')
    const lines = Preflight.excerpt(output).split('\n')
    expect(lines).toHaveLength(41)
    expect(lines[0]).toBe('over cap: rule-a 3 > 2')
    expect(lines.at(-1)).toBe('lint: 1 of 6 steps red: ratchet')
  })
})

/**
 * `node --run test:remote -- preflight` runs ON a fleet worker, where no worker list is configured and `test:remote`
 * exports CI: that preflight must run the typecheck itself rather than hand it to another host. The two cases below are
 * the two machines, driven by a scratch installation and a fixture package that says which command ran.
 */
const scratch = (input: { readonly workers: boolean; readonly ci: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-preflight-' })
    const home = path.join(root, 'installation')
    yield* fs.makeDirectory(home, { recursive: true })
    if (input.workers) yield* fs.writeFileString(path.join(home, 'test-workers.json'), '{"workers":[{"name":"w","ssh":"w"}]}\n')
    // A red step's output is the one the preflight prints, so the marker is on stdout and the step exits 1.
    const marker = (label: string) => `console.log(${JSON.stringify(label)})\nprocess.exitCode = 1\n`
    yield* fs.writeFileString(path.join(root, 'typecheck.ts'), marker('ran the local typecheck'))
    yield* fs.writeFileString(path.join(root, 'test-remote.ts'), marker('ran test:remote'))
    yield* fs.writeFileString(
      path.join(root, 'package.json'),
      `${JSON.stringify({ name: 'preflight-fixture', private: true, type: 'module', scripts: { typecheck: 'node typecheck.ts', 'test:remote': 'node test-remote.ts' } })}\n`,
    )
    const main = path.resolve(import.meta.dirname, '..', 'main.ts')

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const child = yield* spawner.spawn(
          ChildProcess.make('node', [main], {
            cwd: root,
            env: { NOTRECODE_HOME: home, CI: input.ci ? '1' : '', NO_COLOR: '1' },
            extendEnv: true,
            stdin: 'ignore',
          }),
        )
        const [stdout, stderr, code] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, code: Number(code) }
      }),
    )
  })

it.live(
  'sends its typecheck to the fleet on a machine with a worker list, and says that command failed it',
  () =>
    Effect.gen(function* () {
      const result = yield* scratch({ workers: true, ci: false })
      expect(result.stderr).toContain('ran test:remote')
      expect(result.stderr).not.toContain('ran the local typecheck')
      expect(result.stderr).toContain('red typecheck')
      expect(result.code).toBe(1)
    }).pipe(Effect.provide(NodeServices.layer)),
  60_000,
)

it.live(
  'runs its own typecheck on a fleet worker (no worker list, CI set), never bouncing it to another host',
  () =>
    Effect.gen(function* () {
      const result = yield* scratch({ workers: false, ci: true })
      expect(result.stderr).toContain('ran the local typecheck')
      expect(result.stderr).not.toContain('ran test:remote')
      expect(result.code).toBe(1)
    }).pipe(Effect.provide(NodeServices.layer)),
  60_000,
)
