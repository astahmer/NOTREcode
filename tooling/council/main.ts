#!/usr/bin/env node
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Config, Console, Effect, FileSystem, Path, Runtime, Schema, Stdio } from 'effect'
import { CouncilRound } from './round.ts'

/**
 * `node --run council:check -- <round.json>`: whether one council round counts, before anyone reads its median. The
 * manifest sits in the round folder and lists each seat's provider, the pictures it was given and its answer file:
 * `{ "kind": "visual", "seats": [{ "name": "opus", "provider": "claude", "images": ["a-1280.png"], "answer": "opus.out" }] }`.
 */

class RoundRefused extends Schema.TaggedError<RoundRefused>()('RoundRefused', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const manifest = (yield* (yield* Stdio.Stdio).args)[0]
  if (manifest === undefined) return yield* new RoundRefused({ message: 'usage: node --run council:check -- <round folder>/round.json' })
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

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
