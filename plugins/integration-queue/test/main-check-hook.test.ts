import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { HookRules } from '../src/landing-detach.ts'

/**
 * The consumer's hooks (2026-12-20): main-check was ported to `main-check.ts` on 2026-12-16 while the consumer kept
 * starting `bash <main_check>` and landq.conf still named the deleted `main-check.sh`, so main-check stayed dead for
 * three days behind 1 575 silent "No such file" lines (no base-status record on any lander, stale known reds and test map).
 */
describe('consumer hooks', () => {
  it('runs a TypeScript hook with node and a shell hook with bash, quoted', () => {
    assert.deepStrictEqual(
      [HookRules.command('/srv/checkout/tooling/land-queue/main-check.ts'), HookRules.command("/srv/it's/main-check.sh")],
      ["node '/srv/checkout/tooling/land-queue/main-check.ts'", "bash '/srv/it'\\''s/main-check.sh'"],
    )
  })

  it.effect('names each configured hook whose file is missing, and skips an unset one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()
      const present = path.join(dir, 'main-check.ts')
      yield* fs.writeFileString(present, '')
      const gone = path.join(dir, 'main-check.sh')
      const missing = yield* HookRules.missing([
        { key: 'main_check', script: Option.some(present) },
        { key: 'delete_landed', script: Option.some(gone) },
        { key: 'retake_main', script: Option.none() },
      ])
      assert.deepStrictEqual(missing, [`delete_landed=${gone} does not exist`])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
