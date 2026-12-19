import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { EvalTask } from '../src/options.ts'
import { makeScorers } from '../src/scorers.ts'

const workspaceWith = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const workspace = yield* fs.makeTempDirectoryScoped({ prefix: 'evals-scorers-' })
    for (const [file, content] of Object.entries(files)) yield* fs.writeFileString(path.join(workspace, file), content)

    return workspace
  })

const scorers = Effect.gen(function* () {
  return makeScorers({ fs: yield* FileSystem.FileSystem, path: yield* Path.Path, spawner: yield* ChildProcessSpawner.ChildProcessSpawner })
})

const task = (fields: Pick<EvalTask, 'scorers'> & Partial<EvalTask>): EvalTask => ({
  id: 'demo',
  title: 'Demo',
  prompt: 'Do it.',
  tokenGuess: { input: 1, output: 1 },
  ...fields,
})

const noJudge = () => Effect.die('no judge in this test')

describe('evals scorers', () => {
  it.effect('scores deterministic checks 0 or 1 and weights them into one score against the threshold', () =>
    Effect.gen(function* () {
      const workspace = yield* workspaceWith({ 'a.txt': 'hello world\n', 'data.json': '{"name":"demo","count":2}' })
      const scored = yield* (yield* scorers).score({
        workspace,
        reply: '',
        skillsLoaded: [],
        judge: noJudge,
        task: task({
          threshold: 0.7,
          scorers: [
            { type: 'file-equals', path: 'a.txt', content: 'hello world\n' },
            { type: 'file-contains', path: 'a.txt', text: 'world' },
            { type: 'file-contains', path: 'a.txt', text: 'TODO', not: true },
            { type: 'file-matches', path: 'a.txt', pattern: '^HELLO', flags: 'i' },
            { type: 'command', run: 'test -f a.txt' },
            { type: 'json-schema', path: 'data.json', schema: { type: 'object', required: ['name', 'count'], properties: { count: { type: 'integer' } } } },
            { type: 'command', run: 'exit 3', weight: 2 },
            { type: 'file-equals', path: 'missing.txt', content: 'x' },
          ],
        }),
      })
      assert.deepStrictEqual(
        scored.lines.map(line => line.score),
        [1, 1, 1, 1, 1, 1, 0, 0],
      )
      assert.strictEqual(scored.score, 6 / 9)
      assert.isFalse(scored.pass, '6/9 is under the 0.7 threshold')
      assert.include(scored.lines[6]?.reason ?? '', 'exited 3')
      assert.include(scored.lines[7]?.reason ?? '', 'missing.txt is missing')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a JSON file that breaks its schema scores 0 with the reason', () =>
    Effect.gen(function* () {
      const workspace = yield* workspaceWith({ 'data.json': '{"name":1}' })
      const scored = yield* (yield* scorers).score({
        workspace,
        reply: '',
        skillsLoaded: [],
        judge: noJudge,
        task: task({ scorers: [{ type: 'json-schema', path: 'data.json', schema: { type: 'object', properties: { name: { type: 'string' } } } }] }),
      })
      assert.strictEqual(scored.score, 0)
      assert.isFalse(scored.pass)
      assert.include(scored.lines[0]?.reason ?? '', 'data.json')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a judge reads the prompt, the rubric, the named files and the reply, and its score counts by weight', () =>
    Effect.gen(function* () {
      const workspace = yield* workspaceWith({ 'PLAN.md': '1. Split the module.' })
      const seen: Array<string> = []
      const scored = yield* (yield* scorers).score({
        workspace,
        reply: 'Here is the plan.',
        skillsLoaded: [],
        judge: request => {
          seen.push(request.rubric, request.prompt, request.submission)
          return Effect.succeed({ score: 0.5, reason: 'half the chunks have tests' })
        },
        task: task({
          prompt: 'Plan the split.\nDo not build.',
          threshold: 0.6,
          scorers: [
            { type: 'judge', rubric: 'Each chunk names its test.', files: ['PLAN.md'], weight: 3 },
            { type: 'file-contains', path: 'PLAN.md', text: 'Split' },
          ],
        }),
      })
      assert.strictEqual(seen[0], 'Each chunk names its test.')
      assert.strictEqual(seen[1], 'Plan the split.\nDo not build.')
      assert.include(seen[2] ?? '', '1. Split the module.')
      assert.include(seen[2] ?? '', 'Here is the plan.')
      assert.deepInclude(scored.lines[0], { type: 'judge', score: 0.5, weight: 3, reason: 'half the chunks have tests' })
      assert.strictEqual(scored.score, (0.5 * 3 + 1) / 4)
      assert.isTrue(scored.pass)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  it.effect('a skill-loaded scorer passes when the turn loaded the skill, and with not: true when it stayed out', () =>
    Effect.gen(function* () {
      const workspace = yield* workspaceWith({})
      const scored = yield* (yield* scorers).score({
        workspace,
        reply: '',
        skillsLoaded: ['changelog'],
        judge: noJudge,
        task: task({
          threshold: 0,
          scorers: [
            { type: 'skill-loaded', name: 'changelog' },
            { type: 'skill-loaded', name: 'changelog', not: true },
            { type: 'skill-loaded', name: 'release-notes' },
          ],
        }),
      })
      assert.deepStrictEqual(
        scored.lines.map(line => [line.label, line.score]),
        [
          ['loads skill changelog', 1],
          ['skips skill changelog', 0],
          ['loads skill release-notes', 0],
        ],
      )
      assert.include(scored.lines[2]?.reason ?? '', 'it loaded changelog')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
