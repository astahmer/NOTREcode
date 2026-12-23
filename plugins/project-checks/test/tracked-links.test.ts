import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestSelectCore } from '../src/test-select.ts'
import { TrackedLinks } from '../src/tracked-links.ts'

/** A test that reads through a tracked symlink names a path no change does: the selector follows the link to the file behind it. */

const traceText = (read: ReadonlyArray<string>) => JSON.stringify({ version: 1, files: { 'a.test.ts': { read, listed: [], probed: [] } } })

describe('tracked symlinks', () => {
  it.effect('are followed in a git checkout, where the trace names only the link', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'tracked-links-' })
      yield* fs.makeDirectory(path.join(root, 'packs/skills'), { recursive: true })
      yield* fs.makeDirectory(path.join(root, '.agents'))
      yield* fs.makeDirectory(path.join(root, 'node_modules/.vitest'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'packs/skills/SKILL.md'), 'one\n')
      yield* fs.symlink('../packs/skills', path.join(root, '.agents/skills'))
      yield* fs.writeFileString(path.join(root, 'node_modules/.vitest/reads.json'), traceText(['.agents/skills/SKILL.md']))
      for (const args of [
        ['init', '-q'],
        ['add', '.agents', 'packs'],
      ])
        expect(Number(yield* spawner.exitCode(ChildProcess.make('git', args, { cwd: root })))).toBe(0)

      const traces = Option.getOrThrow(yield* TestSelectCore.tracedReads(root))
      expect([...(traces.read.get('packs/skills/SKILL.md') ?? [])]).toStrictEqual(['a.test.ts'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('that leave the checkout or loop select their reader on every change', () =>
    Effect.gen(function* () {
      const record = JSON.stringify({
        projects: {
          unit: { modules: ['a.test.ts', 'b.test.ts', 'b.ts'], files: { 'a.test.ts': { deps: [0] }, 'b.test.ts': { deps: [1, 2] } }, config: { deps: [] } },
        },
      })
      const select = (links: ReadonlyMap<string, string | undefined>) =>
        Effect.gen(function* () {
          const answer = yield* TestSelectCore.answer({
            root: '/checkout',
            changes: [{ status: 'M', path: 'b.ts' }],
            records: yield* TestSelectCore.foldRecords({ cwd: '/checkout', texts: [record] }),
            traces: TestSelectCore.foldTraces({ merged: Option.some(traceText(['out/data.txt'])), files: [], links }),
            universe: Effect.succeed(['a.test.ts', 'b.test.ts']),
            text: () => Effect.succeed(''),
            after: () => Effect.succeed(Option.none()),
            before: () => Effect.succeed(Option.none()),
          })

          return answer._tag === 'Selected' ? answer.files.toSorted() : answer.reason
        })
      expect(yield* select(new Map())).toStrictEqual(['b.test.ts'])
      expect(yield* select(new Map([['out', undefined]]))).toStrictEqual(['a.test.ts', 'b.test.ts'])
      expect(
        yield* select(
          new Map([
            ['out', 'back'],
            ['back', 'out'],
          ]),
        ),
      ).toStrictEqual(['a.test.ts', 'b.test.ts'])
      expect(TrackedLinks.behind(new Map([['out', 'in']]), ['out/data.txt', 'outer'])).toStrictEqual({ paths: ['in/data.txt', 'outer'], followed: ['out'] })
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
