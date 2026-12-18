#!/usr/bin/env node
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { Clock, Config, Console, Effect, FileSystem, Path, Runtime, Schema, Stdio } from 'effect'
import { CouncilArchive } from './archive.ts'
import { CouncilRound } from './round.ts'

/**
 * `node --run council:check -- <round.json>`: whether one council round counts, before anyone reads its median. The
 * manifest sits in the round folder and lists each seat's provider, the pictures it was given and its answer file:
 * `{ "kind": "visual", "seats": [{ "name": "opus", "provider": "claude", "images": ["a-1280.png"], "answer": "opus.out" }] }`.
 *
 * The archive keeps rounds under the private installation home (`<home>/councils`), never the public repository:
 * `record <council> <round folder>`, `list`, `recall <words…>`, `resolve <council> <finding> <fate> [revision]`, `stats`.
 */

class RoundRefused extends Schema.TaggedError<RoundRefused>()('RoundRefused', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

const check = Effect.fn('council check command')(function* (manifest: string | undefined) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (manifest === undefined) return yield* new RoundRefused({ message: usage })
  const root = yield* fs.realPath(path.dirname(path.resolve(manifest)))
  const tmpdir = yield* Config.String('TMPDIR').pipe(Config.withDefault('/tmp'))
  const tempRoots = yield* Effect.forEach([...new Set([tmpdir.replace(/\/+$/u, ''), '/tmp', '/var/tmp'])], temp =>
    fs.realPath(temp).pipe(Effect.orElseSucceed(() => temp)),
  )
  const misplaced = CouncilRound.placementRefusal({ root, tempRoots })
  if (misplaced !== undefined) return yield* new RoundRefused({ message: misplaced })
  const round = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CouncilRound.Round))(yield* fs.readFileString(manifest))
  const verdict = yield* CouncilRound.check(root, round)
  for (const seat of verdict.seats)
    yield* Console.log(`${seat.valid ? '✓' : '✗'} ${seat.name} (${seat.provider}): ${seat.score === undefined ? 'no score' : `${seat.score}/10`}`)
  yield* Console.log(`median of the seats that qualified: ${verdict.median === undefined ? 'none' : verdict.median}`)
  if (verdict.refusals.length === 0) return yield* Console.log(`round counts: ${round.kind}, ${verdict.seats.length} seats`)
  for (const refusal of verdict.refusals) yield* Console.error(`✗ ${refusal}`)
  return yield* new RoundRefused({ message: `the round does not count: fix the ${verdict.refusals.length} problem(s) above and rerun those seats` })
})

const usage =
  'usage: node --run council:check -- <round.json> | record <council> <folder> | list | recall <words…> | resolve <council> <finding> <fate> [revision] | stats'

const homeOf = Effect.fn('council home')(function* () {
  const path = yield* Path.Path
  const notrecodeHome = yield* Config.String('NOTRECODE_HOME').pipe(Config.withDefault(''))
  const userHome = yield* Config.String('HOME').pipe(Config.withDefault(''))
  const home = installationHomeOf({ env: { NOTRECODE_HOME: notrecodeHome, HOME: userHome }, path })
  if (home === undefined) return yield* new RoundRefused({ message: 'no installation home: set NOTRECODE_HOME or HOME' })

  return home
})

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const command = args[0]
  if (command === 'record') {
    const council = args[1]
    const folder = args[2]
    if (council === undefined || folder === undefined) return yield* new RoundRefused({ message: usage })
    const kept = yield* CouncilArchive.record({ home: yield* homeOf(), folder, council, now: yield* Clock.currentTimeMillis })
    yield* Console.log(
      `kept ${council} round ${kept.round} at ${kept.directory}: median ${kept.verdict.median ?? 'none'}, ${kept.verdict.refusals.length} refusal(s)`,
    )

    return yield* Effect.forEach(kept.verdict.refusals, refusal => Console.error(`✗ ${refusal}`))
  }
  if (command === 'list') {
    const rows = yield* CouncilArchive.list({ home: yield* homeOf() })

    return yield* Effect.forEach(rows, row =>
      Console.log(`${new Date(row.at).toISOString().slice(0, 10)} ${row.council} (${row.rounds} round(s)): ${row.question}`),
    )
  }
  if (command === 'recall') {
    const hits = yield* CouncilArchive.recall({ home: yield* homeOf(), words: args.slice(1) })
    if (hits.length === 0) return yield* Console.log('no earlier council matches every word')

    return yield* Effect.forEach(hits, hit =>
      Console.log(
        [
          `${hit.council} (${hit.rounds} round(s)): ${hit.question}`,
          ...hit.findings.map(
            finding =>
              `  ${finding.id} ${finding.fate}${finding.revision === undefined ? '' : ` @${finding.revision}`} [${finding.seats.join(', ')}] ${finding.text}`,
          ),
        ].join('\n'),
      ),
    )
  }
  if (command === 'resolve') {
    const fate = yield* Schema.decodeUnknownEffect(CouncilArchive.Fate)(args[3])
    const council = args[1]
    const finding = args[2]
    if (council === undefined || finding === undefined) return yield* new RoundRefused({ message: usage })
    const revision = args[4]
    yield* CouncilArchive.resolve({ home: yield* homeOf(), council, finding, fate, ...(revision === undefined ? {} : { revision }) })

    return yield* Console.log(`${council} ${finding}: ${fate}`)
  }
  if (command === 'stats') {
    const rows = yield* CouncilArchive.stats({ home: yield* homeOf() })

    return yield* Effect.forEach(rows, row =>
      Console.log(
        `${row.seat} (${row.provider}): ${row.rounds} round(s), ${row.failed} failed, round-1 median ${row.medianScore ?? 'none'}, ${row.findings} finding(s), ${row.unique} unique, ${row.uniqueAdopted} unique adopted`,
      ),
    )
  }

  return yield* check(command)
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
