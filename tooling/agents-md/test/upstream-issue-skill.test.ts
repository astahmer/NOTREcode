import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The owner allows an agent to file an upstream issue only when it says the issue was written by Claude Opus and its
 * repro is minimal and standalone, with nothing about notrecode or the owner's setup in it. The skill is where an agent
 * reads those conditions, so the test pins each one.
 */
describe('the upstream-issue skill', () => {
  it.effect('names the owner conditions for filing an upstream issue', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const text = yield* fs.readFileString(path.join(root, '.agents/skills/upstream-issue/SKILL.md'))
      assert.include(text, "_I'm Claude Opus, an AI model, filing this for a user", 'the issue opens with the Opus disclosure line')
      assert.include(text, 'minimal standalone repro', 'the repro is minimal and standalone')
      assert.include(text, 'gh search issues', 'a duplicate search runs before filing')
      assert.include(text, 'notrecode', 'the skill says the issue never names notrecode or its setup')
      assert.include(text, 'owner, 2026-12-19', 'the skill quotes the owner standing approval it relies on')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
