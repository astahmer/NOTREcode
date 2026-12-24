/**
 * What it costs to tell which branches of a real repository its base already holds as copies (`makeLandedCopies`): the
 * read behind the branch map, the History view and Land's count.
 *
 *   node verification/bench/landed-copies/run.ts --repo <checkout> [--base main@origin] [--rounds 5]
 *
 * Each round starts with an empty memory, then reads three times: `first`, `again` (nothing changed) and `moved` (the
 * memory was filled at the base's parent, then asked about the base). Every round asks about the same bookmarks, all
 * read once before the first. It only reads the repository, without recording its working copy. One JSON line per round,
 * then the medians; the load average stands next to each. A bench, not a test: it never asserts on time.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Effect, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { makeJj, type Jj } from '../../../plugins/workspace/src/jj.ts'
import { makeLandedCopies } from '../../../plugins/workspace/src/landed-copies.ts'

const median = (values: ReadonlyArray<number>) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const option = (name: string, fallback: string) => (args.includes(name) ? (args[args.indexOf(name) + 1] ?? fallback) : fallback)
  const cwd = option('--repo', '.')
  const base = option('--base', 'main@origin')
  const rounds = Number(option('--rounds', '5'))
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const load = Effect.map(spawner.string(ChildProcess.make('uptime')), output => output.trim().split(/averages?: /)[1] ?? 'unknown')

  const jj = yield* makeJj()
  let commands = 0
  const counted: Jj = {
    ...jj,
    text: (command, options) => {
      commands += 1
      return jj.text(command, options)
    },
  }
  const read = { cwd, ignoreWorkingCopy: true, maxOutputBytes: 16 * 1024 * 1024 }
  const commitOf = (revset: string) => jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], read)
  const tip = yield* commitOf(base)
  const parent = yield* commitOf(`first_parent(${tip})`)
  const listed = yield* jj.text(
    ['log', '--no-graph', '-r', `(bookmarks() ~ ::${tip}) ~ empty()`, '-T', String.raw`commit_id ++ "\t" ++ description.first_line() ++ "\n"`],
    read,
  )
  const candidates = listed.split('\n').flatMap(line => {
    const [commitId = '', ...subject] = line.split('\t')
    return subject.length === 0 ? [] : [{ commitId, subject: subject.join('\t') }]
  })
  yield* Console.log(JSON.stringify({ base: tip, candidates: candidates.length }))

  const timed = (landedCopies: ReturnType<typeof makeLandedCopies>, at: string) =>
    Effect.gen(function* () {
      commands = 0
      const start = yield* Clock.currentTimeMillis
      const landed = yield* landedCopies({ cwd, base: at, candidates })

      return { ms: (yield* Clock.currentTimeMillis) - start, commands, landed: landed.size }
    })
  const samples = yield* Effect.forEach(Array.from({ length: rounds }), (_, round) =>
    Effect.gen(function* () {
      const landedCopies = makeLandedCopies(counted)
      const first = yield* timed(landedCopies, tip)
      const again = yield* timed(landedCopies, tip)
      const moving = makeLandedCopies(counted)
      yield* timed(moving, parent)
      const moved = yield* timed(moving, tip)
      yield* Console.log(JSON.stringify({ round, first, again, moved, load: yield* load }))

      return { first: first.ms, again: again.ms, moved: moved.ms }
    }),
  )
  yield* Console.log(
    JSON.stringify({
      medianMs: {
        first: median(samples.map(sample => sample.first)),
        again: median(samples.map(sample => sample.again)),
        moved: median(samples.map(sample => sample.moved)),
      },
    }),
  )
})

Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer)))
