import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Option, Path } from 'effect'
import { WorkerJoinCredential } from '../src/worker-join-credential.ts'

/**
 * A Windows worker rejoins with the credential it kept. Node reports mode 0o666 for every file it can write there, so a
 * POSIX owner-only check refused the record the worker had just written itself (`readable by another account (mode
 * 666)`), and the worker stayed out of the fleet until a person issued a fresh enrollment token.
 */
const coordinator = 'ws://127.0.0.1:7340'

const readAs = (input: { readonly platform: string; readonly mode: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const home = yield* fs.makeTempDirectoryScoped()
    const record = { version: 1, coordinator, workerId: 'desk', token: 'kept-token' }
    yield* fs.writeFileString(path.join(home, 'join-credential.json'), JSON.stringify(record))
    yield* fs.chmod(path.join(home, 'join-credential.json'), input.mode)
    return yield* WorkerJoinCredential.read({ homeDirectory: home, url: coordinator, workerId: 'desk' }).pipe(
      Effect.provideService(Host, { ...host, platform: input.platform }),
      Effect.result,
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('owner-only credential check', () => {
  it.effect('a Windows worker reads the credential it kept, whatever mode Node reports', () =>
    Effect.gen(function* () {
      const read = yield* readAs({ platform: 'win32', mode: 0o666 })
      assert.strictEqual(read._tag, 'Success', 'the mode bits say nothing about access on Windows')
      if (read._tag === 'Success') assert.deepStrictEqual(read.success, Option.some('kept-token'))
    }),
  )

  it.effect('a POSIX worker still refuses a credential another account can read', () =>
    Effect.gen(function* () {
      const read = yield* readAs({ platform: 'linux', mode: 0o644 })
      assert.strictEqual(read._tag, 'Failure')
      if (read._tag === 'Failure') assert.include(read.failure.message, 'readable by another account')
    }),
  )
})
