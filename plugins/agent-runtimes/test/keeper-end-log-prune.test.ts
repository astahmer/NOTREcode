import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, FileSystem, Path } from 'effect'
import { KeeperClient } from '../src/keeper/client.ts'

/** A keeper's end log is diagnostic only: the keepers folder's sweep keeps a week of it, never an unbounded pile. */
describe('keeper end logs', () => {
  it.live('prunes end logs older than 7 days and leaves the records, spools and fresh end logs alone', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'keeper-end-logs-' })
      const directory = path.dirname(KeeperClient.recordOf({ path, home, runId: 'any' }))
      yield* fs.makeDirectory(directory, { recursive: true })
      const write = (file: string) => fs.writeFileString(path.join(directory, file), 'x\n')
      yield* write('session-old.end.jsonl')
      yield* write('session-new.end.jsonl')
      yield* write('session-old.spool.jsonl')
      yield* write('session-old.json')
      const now = yield* Clock.currentTimeMillis
      const old = now / 1000 - 8 * 24 * 3600
      yield* fs.utimes(path.join(directory, 'session-old.end.jsonl'), old, old)
      yield* KeeperClient.pruneEndLogs({ home, now })
      const left = yield* fs.readDirectory(directory)
      assert.include(left, 'session-old.spool.jsonl', 'a spool is evidence until its run settles')
      assert.include(left, 'session-old.json', 'a record is the keeper itself')
      assert.notInclude(left, 'session-old.end.jsonl', 'an end log older than a week is pruned')
      assert.include(left, 'session-new.end.jsonl')
      yield* KeeperClient.pruneEndLogs({ home, now: now + 8 * 24 * 3600 * 1000 })
      const after = yield* fs.readDirectory(directory)
      assert.notInclude(after, 'session-new.end.jsonl', 'a week later the fresh one is pruned too')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
