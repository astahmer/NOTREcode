import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Logger, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** A log record as a logger writes it: `[18:13:50.664] WARN (#107): …` (golden rule 11 keeps these off a person's terminal). */
const logLine = /^\[[^\]]+\] (WARN|ERROR|INFO|DEBUG|TRACE) \(#\d+\)/mu

/** A project with a `.notrecode/` this installation has not trusted: its triggers are not loaded, and it says so once. */
const untrusted = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* fs.makeDirectory(path.join(dirs.project, '.notrecode'), { recursive: true })
  yield* dirs.writeFile(path.join(dirs.project, '.notrecode', 'config.json'), JSON.stringify({ plugins: { load: 'once' } }))

  return dirs
})

const notreIn = (dirs: Scratch, options: { readonly terminal: boolean }, ...args: ReadonlyArray<string>) =>
  runCliIn({ home: dirs.home, project: dirs.project, args, terminal: options.terminal })

const notice = 'project triggers in'
const occurrences = (text: string, needle: string) => text.split(needle).length - 1

/** Collects every record the command logs, so a report that still goes through the log is caught wherever it lands. */
const collected = () => {
  const records: Array<string> = []
  const logger = Logger.make(options => {
    records.push(String(options.message))
  })
  return {
    records: () => records,
    capturing: <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger]))),
  }
}

describe('a notice a plugin raises', () => {
  live(
    'reaches a person once, in the style of the CLI itself: no log line, no timestamp, no fiber id, no WARN tag',
    () =>
      Effect.gen(function* () {
        const dirs = yield* untrusted
        const log = collected()
        const first = yield* log.capturing(notreIn(dirs, { terminal: true }, 'threads', 'list'))

        assert.isTrue(first.success, first.output)
        // What the bug was: the untrusted-project report arrived as a logger record on the command's own stderr. The
        // collector is proven by a control record, so this cannot pass by collecting nothing.
        yield* log.capturing(Effect.logWarning('a control record the collector catches'))
        assert.deepStrictEqual(
          log.records().filter(record => record.includes(notice)),
          [],
          'a notice is not a log record',
        )
        assert.deepStrictEqual(log.records(), ['a control record the collector catches'])
        assert.notMatch(first.stderr, logLine, 'normal output carries no log lines')
        assert.notInclude(first.stderr, 'WARN')
        assert.notInclude(first.stderr, '(#')
        assert.strictEqual(occurrences(first.stderr, notice), 1, `exactly one notice line, got: ${JSON.stringify(first.stderr)}`)
        assert.include(first.stderr, 'not trusted')
        assert.include(first.stderr, 'notre trust', 'the notice names the one command that loads it')
        // One line: the scene, then the next step, with no record header above it.
        assert.strictEqual(first.stderr.trimEnd().split('\n').length, 1, first.stderr)

        // Golden rule 9: the proof of the one line, recorded beside the command that prints it.
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'notices',
          command: 'notre threads list  # in a project with an untrusted .notrecode/',
          text: first.output,
          replace: [
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
            [dirs.root, '<tmp>'],
          ],
        })

        // Remembered per project per installation: the next command says nothing about it again.
        const second = yield* notreIn(dirs, { terminal: true }, 'threads', 'list')
        assert.notInclude(second.stderr, notice, 'a shown notice stays quiet')
      }),
    20_000,
  )

  live(
    'stays out of a result a person (or a script) did not ask to see: piped stdout, --json and --quiet',
    () =>
      Effect.gen(function* () {
        const piped = yield* untrusted
        const redirected = yield* notreIn(piped, { terminal: false }, 'threads', 'list')
        assert.notInclude(redirected.stderr, notice, 'a piped command prints no notice')

        const json = yield* untrusted
        const asJson = yield* notreIn(json, { terminal: true }, 'threads', 'list', '--json')
        assert.isTrue(asJson.success, asJson.output)
        assert.strictEqual(occurrences(asJson.stderr, notice), 0, '--json keeps stderr for the envelope')
        assert.doesNotThrow(() => JSON.parse(asJson.stdout))

        const quiet = yield* untrusted
        const hushed = yield* notreIn(quiet, { terminal: true }, 'threads', 'list', '--quiet')
        assert.notInclude(hushed.stderr, notice, '--quiet says nothing a person did not ask for')
      }),
    20_000,
  )

  live(
    'stays visible where a person asks about trust, and in what the installation reports',
    () =>
      Effect.gen(function* () {
        const dirs = yield* untrusted
        const status = yield* notreIn(dirs, { terminal: true }, 'trust', 'status')
        assert.isTrue(status.success, status.output)
        assert.include(status.stdout, 'untrusted', 'the state of the project is the answer')
        assert.include(`${status.stdout}${status.stderr}`, 'notre trust', 'and the command that loads it')

        const doctor = yield* notreIn(dirs, { terminal: true }, 'doctor')
        assert.isTrue(doctor.success, doctor.output)
        assert.match(doctor.stdout, /trust\s+\S+ is untrusted/u)
        assert.notMatch(doctor.stderr, logLine, 'a check reports through its own finding, not a logger record')
      }),
    30_000,
  )
})
