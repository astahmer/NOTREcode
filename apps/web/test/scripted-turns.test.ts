import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { ModelRequest, ScriptedStep } from '@maocode/models'
import { ConfigProvider, Effect, FileSystem, Path } from 'effect'
import { loadScriptedTurns } from '../src/server/scripted.ts'

/** Writes the script, then reads it the way `scratch up --turns` makes the dev server read it. */
const load = (turns: ReadonlyArray<object>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'maocode-web-scripted-' })
    const file = path.join(directory, 'turns.json')
    yield* fs.writeFileString(file, JSON.stringify(turns))
    return yield* loadScriptedTurns.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MAOCODE_SCRIPTED_MODEL: file }))))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const ask = (first: string): ModelRequest => ({ model: 'scripted/default', messages: [{ role: 'user', content: first }] })

/** The step at the call's position applied to the request, as the scripted provider plays it. */
const play = (steps: ReadonlyArray<ScriptedStep> | undefined, index: number, request: ModelRequest) => {
  const step = steps?.[index]
  return typeof step === 'function' ? step(request) : step
}

describe('the dev server reads MAOCODE_SCRIPTED_MODEL like mao', () => {
  it.effect('turns with `match` answer their own conversation, so a call from another thread does not take them', () =>
    Effect.gen(function* () {
      const steps = yield* load([
        { match: 'pictures', text: ['here they are'] },
        { match: 'pictures', toolCalls: [{ name: 'tools_search', params: { query: 'select:whiteboard.draw' } }] },
        { match: 'other', text: ['other thread'] },
      ])
      assert.deepStrictEqual(play(steps, 0, ask('show me the pictures'))?.text, ['here they are'])
      // A second thread's call arrives between the first thread's two: replayed in file order it took the tool call.
      assert.deepStrictEqual(play(steps, 1, ask('the other question'))?.text, ['other thread'])
      assert.strictEqual(play(steps, 2, ask('show me the pictures'))?.toolCalls?.[0]?.name, 'tools_search')
    }),
  )

  it.effect('a `match` that is not a regular expression is refused before the server starts', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(load([{ match: '(', text: ['x'] }]))
      assert.include(refused.message, 'is not a regular expression')
    }),
  )
})
