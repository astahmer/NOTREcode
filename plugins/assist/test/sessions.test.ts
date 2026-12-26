import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import type { AssistTool } from '../src/contracts.ts'
import { AssistSessions, type AssistSessionRecord } from '../src/sessions.ts'

const credentials = {
  relay: 'wss://relay.test',
  rendezvous: 'rv_1',
  installation: 'did:key:zHost',
  deviceId: 'dev_1',
  name: 'mine',
  seed: 'seed-not-a-secret-here',
  token: 'token-not-a-secret-here',
}

const tool: AssistTool = {
  operation: 'fs.read',
  description: 'Read a file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  readOnly: true,
  destructive: false,
}

const record = (sessionId: string, startedAt: number, expiresAt: number | null): AssistSessionRecord => ({
  sessionId,
  credentials: { ...credentials, deviceId: `${sessionId}-device` },
  scope: 'read',
  minutes: 30,
  startedAt,
  expiresAt,
  tools: [tool],
})

describe('the helper’s session credentials', () => {
  it.effect('are one 0600 file per session, never wider, and list without the fields that could act as the helper', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-assist-sessions-' })
      const written = yield* AssistSessions.write({ home, record: record('sess_1', 1_000, null) })
      const stat = yield* fs.stat(written)
      assert.strictEqual(Number(stat.mode) & 0o777, 0o600, 'the file that holds a token is readable by its owner only')
      assert.strictEqual(Number((yield* fs.stat(path.dirname(written))).mode) & 0o777, 0o700)
      const listed = yield* AssistSessions.list({ home, now: 2_000 })
      assert.deepStrictEqual(
        listed.map(session => session.sessionId),
        ['sess_1'],
      )
      const first = listed[0]
      assert.isDefined(first)
      assert.isFalse('token' in first, 'the list never carries the token')
      assert.isFalse(JSON.stringify(listed).includes(credentials.seed), 'nor the seed')
      const read = yield* AssistSessions.read({ home, sessionId: 'sess_1' })
      assert.isTrue(Option.isSome(read))
      assert.strictEqual(Option.getOrThrow(read).credentials.token, credentials['token'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('read as open without the expired one, whose file stays where it is', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-assist-sessions-' })
      const ended = yield* AssistSessions.write({ home, record: record('sess_ended', 1_000, 1_500) })
      yield* AssistSessions.write({ home, record: record('sess_open', 1_000, 9_000) })
      const open = yield* AssistSessions.open({ home, now: 2_000 })
      assert.deepStrictEqual(
        open.map(session => session.sessionId),
        ['sess_open'],
      )
      assert.isTrue(yield* fs.exists(ended), 'a read removes nothing')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('are pruned by listing once they expired, and removing one is what ending a session does', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-assist-sessions-' })
      yield* AssistSessions.write({ home, record: record('sess_live', 1_000, 60_000) })
      yield* AssistSessions.write({ home, record: record('sess_expired', 2_000, 3_000) })
      const listed = yield* AssistSessions.list({ home, now: 4_000 })
      assert.deepStrictEqual(
        listed.map(session => session.sessionId),
        ['sess_live'],
      )
      assert.isFalse(yield* fs.exists(AssistSessions.file(home, 'sess_expired')), 'an expired session leaves no credential file')
      yield* AssistSessions.remove({ home, sessionId: 'sess_live' })
      assert.isFalse(yield* fs.exists(AssistSessions.file(home, 'sess_live')))
      assert.deepStrictEqual(yield* AssistSessions.list({ home, now: 5_000 }), [])
      // A session id that is not one this store minted never resolves to a path outside its directory.
      assert.isTrue(Option.isNone(yield* AssistSessions.read({ home, sessionId: '../config' })))
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
