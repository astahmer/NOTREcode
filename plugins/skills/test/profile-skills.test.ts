import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, FileSystem, Path } from 'effect'
import { skillsImportable } from '../src/contracts.ts'
import { skillsPlugin } from '../src/plugin.ts'

it.live('keeps same-name personal skills distinct and excludes server copies', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'skill-profiles-' })
    const profiles = {
      claude: { id: 'alpha', home: path.join(root, 'alpha') },
      codex: { id: 'beta', home: path.join(root, 'beta') },
    }
    for (const dir of ['alpha', 'beta', '.claude', '.codex']) {
      const folder = path.join(root, dir, 'skills', 'release')
      yield* fs.makeDirectory(folder, { recursive: true })
      yield* fs.writeFileString(path.join(folder, 'SKILL.md'), 'Release instructions.')
    }
    const kernel = yield* makeKernel([skillsPlugin({ installed: path.join(root, 'installed'), harnessHome: root, profiles })])
    const rows = yield* kernel.invoke(skillsImportable, {})
    assert.deepStrictEqual(
      rows.map(row => [row.source, row.profile, row.name, row.path]),
      [
        ['claude', 'alpha', 'release', path.join(root, 'alpha', 'skills', 'release')],
        ['codex', 'beta', 'release', path.join(root, 'beta', 'skills', 'release')],
      ],
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)
