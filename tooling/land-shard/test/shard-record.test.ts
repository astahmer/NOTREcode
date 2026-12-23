import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Record } from 'effect'
import { mergeRecordCaches } from '../shard-record.ts'

/** The durations a record run leaves: this run's times for the test map, and each host's own for the next split. */

const results = (files: globalThis.Record<string, number>) =>
  JSON.stringify({ version: 1, projects: { unit: { files: Record.map(files, duration => ({ duration })) } } })

describe('shard record merge', () => {
  it.effect('a host keeps its own times, and its old time never replaces the one another host just measured', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const out = yield* fs.makeTempDirectoryScoped()
      const shard = Effect.fnUntraced(function* (input: { readonly host: string; readonly speed: number; readonly share: string; readonly text: string }) {
        const directory = path.join(out, `${input.host}.cache`)
        yield* fs.makeDirectory(directory)
        yield* fs.writeFileString(path.join(directory, 'host'), `${input.host}\n`)
        yield* fs.writeFileString(path.join(directory, 'speed'), `${String(input.speed)}\n`)
        yield* fs.writeFileString(path.join(directory, 'files'), input.share)
        yield* fs.writeFileString(path.join(directory, 'results.json'), input.text)

        return directory
      })
      // a moved from m1 to box: m1's Vitest still has the time of an earlier run there. gone ran nowhere any more.
      const directories = [
        yield* shard({ host: 'box', speed: 1, share: 'a.test.ts\n', text: results({ 'a.test.ts': 2000 }) }),
        yield* shard({ host: 'm1', speed: 2, share: 'b.test.ts\n', text: results({ 'a.test.ts': 9000, 'b.test.ts': 500 }) }),
      ]
      const previous = path.join(out, 'previous.json')
      yield* fs.writeFileString(
        previous,
        JSON.stringify({ version: 1, projects: { box: { files: { 'b.test.ts': { duration: 1100 }, 'gone.test.ts': { duration: 5 } } } } }),
      )
      yield* mergeRecordCaches({ out, directories, previous })
      const read = (name: string) => fs.readFileString(path.join(out, name)).pipe(Effect.map(text => JSON.parse(text)))

      assert.deepStrictEqual((yield* read('results.json')).projects.unit.files, { 'a.test.ts': { duration: 2000 }, 'b.test.ts': { duration: 1000 } })
      assert.deepStrictEqual((yield* read('host-durations.json')).projects, {
        box: { files: { 'b.test.ts': { duration: 1100 }, 'a.test.ts': { duration: 2000 } } },
        m1: { files: { 'a.test.ts': { duration: 9000 }, 'b.test.ts': { duration: 500 } } },
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
