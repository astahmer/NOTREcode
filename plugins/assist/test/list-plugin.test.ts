import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { Effect, FileSystem, Schema } from 'effect'
import { AssistSessionRow } from '../src/contracts.ts'
import { AssistSessions } from '../src/sessions.ts'

/** `assist.list` as an agent calls it: through the registry of an installation whose session files hold credentials. */
const seed = 'seed-that-must-not-travel'
const token = 'token-that-must-not-travel'

const list = Effect.fn('assist list call')(function* (dirs: { readonly home: string; readonly project: string }) {
  const run = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'assist.list', '--json'] })
  assert.strictEqual(run.exitCode, 0, run.stderr)
  for (const secret of [seed, token]) assert.notInclude(run.stdout, secret)

  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(AssistSessionRow)))(run.stdout)
})

describe('the open help sessions, for an agent', () => {
  it.live('are none on an installation that helps nobody', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* list(yield* scratch), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('are listed without their credentials, and an ended one keeps its file', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const session = (sessionId: string, expiresAt: number | null) => ({
        sessionId,
        credentials: { relay: 'wss://relay.test', rendezvous: 'rv', installation: 'did:key:zHost', deviceId: 'dev', name: 'mine', seed, token },
        scope: 'read' as const,
        minutes: 30,
        startedAt: 1_000,
        expiresAt,
        tools: [],
      })
      yield* AssistSessions.write({ home: dirs.home, record: session('sess_open', null) })
      const ended = yield* AssistSessions.write({ home: dirs.home, record: session('sess_ended', 2_000) })
      assert.deepStrictEqual(yield* list(dirs), [
        { sessionId: 'sess_open', installation: 'did:key:zHost', name: 'mine', scope: 'read', minutes: 30, startedAt: 1_000, expiresAt: null, tools: 0 },
      ])
      assert.isTrue(yield* fs.exists(ended))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
