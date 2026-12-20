import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

const codeBlocks = (text: string) => text.split(/^```.*$/mu).filter((_, index) => index % 2 === 1)

const unguardedRuns = (block: string) => {
  const lines = block.split('\n')
  const guard = lines.findIndex(line => line.startsWith('export CODEX_HOME="${CODEX_HOME:?') || line.includes('[ -n "$CODEX_HOME" ]'))
  return lines.flatMap((line, index) => (/\bcodex exec\b/u.test(line) && (guard === -1 || guard > index) ? [line.trim()] : []))
}

describe('skills that run Codex', () => {
  it.effect('every `codex exec` a skill runs comes after a check that CODEX_HOME is not empty, so no seat spends ~/.codex', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const skills = path.resolve(import.meta.dirname, '../../../.agents/skills')
      const offenders: Array<string> = []
      for (const name of yield* fs.readDirectory(skills)) {
        const file = path.join(skills, name, 'SKILL.md')
        if (!(yield* fs.exists(file))) continue
        const text = yield* fs.readFileString(file)
        for (const run of codeBlocks(text).flatMap(unguardedRuns)) offenders.push(`${name}: ${run}`)
      }

      assert.deepStrictEqual(offenders, [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
