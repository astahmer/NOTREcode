import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Result } from 'effect'
import {
  type BenchPlan,
  type Frame,
  linesOf,
  measure,
  milestonesOf,
  modes,
  parsePlan,
  plain,
  rowsOf,
  table,
  workloadOf,
} from '../bench/repl-first-operation.ts'
import { scratch } from '@notrecode/cli-testing/scratch'
import { platform } from './shared-server.ts'

/**
 * The bench's only gate is its reader: a startup number is worth something only if the frame it stops on is the answer a
 * person waited for. So these cases pin the three milestones against recorded frames first — a prompt with an echoed
 * command and no answer is an incomplete sample, not a fast one, and the echo of a command that itself carries the
 * marker is never the result — then run the real harness once per mode against the CLI from sources, which boots exactly
 * what an installed `notre` boots (`test/shared-server.ts`).
 */

const frame = (atMs: number, text: string): Frame => ({ atMs, text })

/** The line editor's redraw: `\r`, erase the line, then the prompt and whatever has been typed so far. */
const redraw = (buffer: string) => `\r\u001b[2Knotre › ${buffer}`

describe('the first-usable-REPL bench', () => {
  /**
   * The failing-first case of this work order: a terminal that painted its prompt and echoed the queued command, then
   * stopped, reached two of the three milestones. Reading it as a finished sample is how a sample that never answered
   * becomes the best number in the table.
   */
  it('leaves a session with a prompt and an echo incomplete, and only an answer on a printed line finishes it', () => {
    const workload = workloadOf('j25-marker-a')
    const unfinished = [frame(150, 'notre › '), frame(230, redraw('/threads')), frame(240, '\n')]
    assert.deepStrictEqual(milestonesOf(unfinished, workload), { promptMs: 150, echoMs: 240, resultMs: null })
    assert.isNull(milestonesOf([], workload).resultMs, 'a session with no frames at all reached nothing')

    // The answer is the row a `threads.list` prints, on a line the REPL wrote rather than on the prompt line.
    const answered = [...unfinished, frame(940, ' 407d49b6-708f\tj25-marker-a\n')]
    const milestones = milestonesOf(answered, workload)
    assert.strictEqual(milestones.promptMs, 150, 'the painted prompt keeps its own milestone')
    assert.strictEqual(milestones.echoMs, 240, 'the echo keeps its own milestone')
    assert.strictEqual(milestones.resultMs, 940, 'the marker row is a separate and later milestone')
    assert.isAbove(milestones.resultMs ?? 0, milestones.echoMs ?? 0, 'the answer lands after the command it answers')

    // A marker printed before the command was even echoed answers nothing: it belongs to an earlier session line.
    assert.isNull(
      milestonesOf([frame(80, ' 407d\tj25-marker-a\n'), frame(150, 'notre › '), frame(230, redraw('/threads'))], workload).resultMs,
      'a marker row from before the echo is not the answer to the queued read',
    )
  })

  /** The conflation the parser has to rule out: the echoed command names the marker, so a substring search would stop there. */
  it('never reads the echo of a command carrying the marker as that command’s answer', () => {
    const typed = '/new j25-marker-b'
    const workload = { ...workloadOf('j25-marker-b'), typed }
    const echoed = [frame(160, 'notre › '), frame(240, redraw(typed)), frame(250, '\n')]
    assert.deepStrictEqual(milestonesOf(echoed, workload), { promptMs: 160, echoMs: 250, resultMs: null })

    const created = [...echoed, frame(610, '[thread 6f1c: j25-marker-b]\n')]
    assert.strictEqual(milestonesOf(created, workload).resultMs, 610, 'the status line after the echo is the answer')
  })

  /** A redraw the pty split in two is not a line yet: the echo is the moment the whole command is on the screen. */
  it('waits for the whole echoed line before it reads the echo', () => {
    const workload = workloadOf('j25-marker-c')
    const split = [frame(100, 'notre › '), frame(200, redraw('/thr')), frame(300, 'eads')]
    assert.deepStrictEqual(milestonesOf(split, workload), { promptMs: 100, echoMs: 300, resultMs: null })
    assert.deepStrictEqual(
      linesOf(split).map(line => [line.atMs, line.text]),
      [
        // The line carrying the prompt ends when the next redraw's `\r` arrives, which is why the prompt milestone
        // (the frame the bytes reached, 100 ms) is read from the frames and not from the lines.
        [200, 'notre › '],
        [300, 'notre › /threads'],
      ],
      'a half-drawn redraw joins the next chunk instead of becoming a line of its own',
    )
    assert.strictEqual(plain('\u001b[2Knotre › /threads'), 'notre › /threads', 'the cursor controls the editor writes are not text')
  })

  /** Both cells, and neither is optional: a report with one mode cannot say what attaching to a ready daemon buys. */
  it('measures a local boot and a terminal attached to a ready daemon, never one without the other', () => {
    assert.deepStrictEqual([...modes], ['local', 'ready'])
  })

  it('turns one argv into the plan a report is reproducible from, and refuses an argv that would measure another thing', () => {
    const plan = Result.getOrThrow(
      parsePlan(['--notre', 'dist/notre.mjs', '--project', 'scratch/project', '--runs', '7', '--modes', 'ready', '--marker', 'j25'], '/usr/bin/node'),
    )
    assert.strictEqual(plan.notre, 'dist/notre.mjs')
    assert.strictEqual(plan.project, 'scratch/project')
    assert.strictEqual(plan.runs, 7)
    assert.deepStrictEqual([...plan.modes], ['ready'])
    assert.strictEqual(plan.marker, 'j25')
    assert.strictEqual(plan.node, '/usr/bin/node', 'the runtime that starts the artifact')

    const defaults = Result.getOrThrow(parsePlan(['--notre', 'dist/notre.mjs', '--project', 'p'], '/usr/bin/node'))
    assert.strictEqual(defaults.runs, 5)
    assert.deepStrictEqual([...defaults.modes], [...modes], 'a plain run measures both cells')
    assert.include(defaults.marker, 'j25-marker-', 'the default marker names the work order that seeded it')

    const refused = (argv: ReadonlyArray<string>) =>
      Result.match(parsePlan(argv, '/usr/bin/node'), {
        onFailure: refusal => refusal,
        onSuccess: () => {
          throw new Error(`${argv.join(' ')} was accepted instead of refused`)
        },
      })
    assert.include(refused([]).message, '--notre is required')
    assert.include(refused(['--notre', 'a', '--notre', 'b', '--project', 'p']).message, '--notre was passed 2 times')
    assert.include(refused(['--notre', 'a', '--project', 'p', '--fast']).message, '--fast is not a flag of this bench')
    assert.include(refused(['--notre', 'a', '--project', 'p', '--runs', '0']).message, '--runs must be a whole number')
    assert.include(refused(['--notre', 'a', '--project', 'p', '--runs', '1.5']).message, '--runs must be a whole number')
    assert.include(refused(['--notre', 'a', '--project', 'p', '--modes', 'local,fast']).message, 'not a mode of this bench')
    for (const refusal of [refused([]), refused(['--notre', 'a', '--project', 'p', '--modes', 'fast'])])
      assert.include(refusal.hint, '--notre', 'a refusal names the next step, not only the mistake')
  })

  it('keeps the painted prompt and the prompt→result column apart, a row per mode', () => {
    const samples = [
      { mode: 'local' as const, promptMs: 900, echoMs: 1_000, resultMs: 2_100, sessions: 0 },
      { mode: 'local' as const, promptMs: 1_000, echoMs: 1_100, resultMs: 2_300, sessions: 0 },
      { mode: 'ready' as const, promptMs: 100, echoMs: 160, resultMs: 400, sessions: 1 },
    ]
    const rows = rowsOf(samples)
    assert.deepStrictEqual(
      rows.map(row => row.mode),
      ['local', 'ready'],
      'one row per mode, in the order the modes are declared',
    )
    assert.deepStrictEqual(
      rows.map(row => row.samples),
      [2, 1],
    )
    assert.strictEqual(rows[0]?.promptP50, 1_000, 'the prompt column is the painted prompt')
    assert.strictEqual(rows[0]?.resultP50, 1_300, 'the result column is measured from the prompt')
    assert.isBelow(rows[1]?.resultP50 ?? Number.NaN, rows[0]?.resultP50 ?? Number.NaN, 'the ready cell keeps its own column')

    const printed = table(rows)
    assert.include(printed, 'prompt→result p50 ms')
    assert.include(printed, 'ready')
    assert.strictEqual(printed.split('\n').length, rows.length + 1, 'one header and one line per row')
  })

  /**
   * The live claim, in both cells: the queued read finds the seeded marker, so the terminal a person gets answers the
   * first thing they asked. No wall-clock bound is asserted — the numbers are the report's, the order is the test's.
   * Two boots and one daemon from sources, on a loaded machine: hence the budget below, not a sleep anywhere.
   */
  it.live(
    'reads the marker in both modes: behind a local boot, and attached to a daemon that was ready first',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const project = yield* fs.realPath(dirs.project)
        const plan: BenchPlan = {
          // What an installed `notre` boots, without a build: `main.ts` is the entry `test/shared-server.ts` spawns too.
          notre: `${import.meta.dirname}/../src/main.ts`,
          node: globalThis.process?.execPath ?? 'node',
          project,
          runs: 1,
          modes: [...modes],
          marker: 'j25-marker-live',
        }
        const samples = yield* measure({ plan, home: dirs.home })
        assert.deepStrictEqual(
          samples.map(sample => sample.mode),
          [...modes],
          'both cells were measured, in order',
        )
        for (const sample of samples) {
          assert.isAbove(sample.promptMs, 0, `${sample.mode} drew a prompt`)
          assert.isAtLeast(sample.echoMs, sample.promptMs, `${sample.mode} echoed the queued command after the prompt`)
          assert.isAbove(sample.resultMs, sample.promptMs, `${sample.mode} answered after the prompt, not before it`)
        }
        const [local, ready] = samples
        assert.strictEqual(local?.sessions, 0, 'the local cell has no daemon to attach to')
        assert.isAtLeast(ready?.sessions ?? 0, 1, 'the ready cell answered while its terminal was attached to the daemon')
        assert.isTrue(yield* fs.exists(path.join(dirs.home, 'servers')), 'the ready cell started its own daemon')
      }).pipe(Effect.scoped, Effect.provide(platform), Effect.orDie),
    // Seeding, one local boot, and one daemon from sources plus its attach: all three start a real CLI on a loaded runner.
    180_000,
  )
})
