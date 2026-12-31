import { afterAll, afterEach, expect } from '@effect/vitest'
import { Config, Effect } from 'effect'
import { bootScope } from '@notrecode/runtime/boot-scope'
import type { TestBoot as TestBoots } from '@notrecode/runtime/test-boot'

/**
 * Every runtime a test boots composes the built-ins that test uses, not the whole distribution
 * (`packages/runtime/src/test-boot.ts`). A file that boots without its own row in its package's `test/boot.gen.json`
 * fails and names the command that writes it.
 *
 * `NOTRECODE_TEST_BOOT=full`: every boot is the whole distribution. a plugin that changes another's result without
 * taking part in the call shows there. No landing sets it: it is set by hand.
 * `NOTRECODE_TEST_BOOT=record:<directory>`: `node --run test:boot` learning what each file reaches.
 */
const mode = Effect.runSync(Config.String('NOTRECODE_TEST_BOOT').pipe(Config.withDefault('')))
const rows = mode.startsWith('record:') ? mode.slice('record:'.length) : undefined

const root = import.meta.dirname.slice(0, -'/tooling/vitest'.length)
const testFile = () => expect.getState().testPath
/** Vitest evaluates this file again before each test file; the hooks below belong to this one only. */
const setUpFor = testFile()
let boots: ReturnType<typeof TestBoots.make> | undefined

if (mode !== 'full')
  bootScope.choose = request =>
    Effect.gen(function* () {
      if (testFile() === undefined) return undefined
      if (testFile() !== setUpFor)
        return yield* Effect.die(
          new Error(
            `${testFile()} boots with the setup of ${setUpFor}: Vitest did not run tooling/vitest/test-boot.ts for it, so a plugin left out of its boots would go unseen. Look at what answers module requests in tooling/vitest/graph-fetch.ts.`,
          ),
        )
      // Loaded by the first boot, so a file that never boots loads none of it.
      const { TestBoot } = yield* Effect.promise(() => import('@notrecode/runtime/test-boot'))
      const learned = rows === undefined ? undefined : (yield* Effect.promise(() => import('../test-boot/rows.ts'))).learnedFrom(rows)
      const { default: wholeSet } = yield* Effect.promise(() => import('../test-boot/whole-set.json', { with: { type: 'json' } }))
      const { default: also } = yield* Effect.promise(() => import('../test-boot/also.json', { with: { type: 'json' } }))
      const { default: later } = yield* Effect.promise(() => import('../test-boot/later.json', { with: { type: 'json' } }))
      boots ??= TestBoot.make({ root, wholeSet, also, later, testFile, ...(learned === undefined ? {} : { learned }) })

      return yield* boots.choose(request)
    }).pipe(Effect.orDie)

const check = async () => {
  const misses = boots?.takeMisses() ?? []
  if (misses.length === 0 || rows !== undefined) return
  const { TestBoot } = await import('@notrecode/runtime/test-boot')
  throw new Error(TestBoot.describe(misses, TestBoot.packageOf((misses[0]?.file ?? '').slice(root.length + 1)) ?? '<package>'))
}

afterEach(check)
// What a runtime's own fibers reached while it closed, after the last test.
afterAll(async () => {
  const file = testFile()
  const reached = file === undefined ? undefined : boots?.reached.get(file)
  if (rows !== undefined && file !== undefined && reached !== undefined) {
    const { keep } = await import('../test-boot/rows.ts')
    // Awaited: the worker may end with its last file, and a row still being written is lost.
    await keep({ directory: rows, file, reached })
  }
  await check()
})
