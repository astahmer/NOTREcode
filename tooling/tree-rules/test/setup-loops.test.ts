import { assert, describe, it } from '@effect/vitest'
import { setupLoops } from '../rules/setup-loops.ts'
import { judgeSetupLoops } from '../setup-loop-verdict.ts'

const scan = (text: string) => setupLoops.scan({ path: 'plugins/x/src/plugin.ts', text })

describe('setup loops', () => {
  it('counts the loops that never end, and neither a bounded repeat nor a comment', () => {
    assert.strictEqual(
      scan(`yield* pass.pipe(Effect.repeat(Schedule.spaced('1 minute')), Effect.forkScoped)
      yield* pass.pipe(
        Effect.repeat(
          Schedule.fixed('1 minute'),
        ),
      )
      yield* Effect.forkScoped(Effect.forever(pass))`),
      3,
    )
    assert.strictEqual(
      scan(`// Effect.forever would double it.
      yield* pass.pipe(repeatWhileCurrent(handle, '1 minute'), Effect.forkScoped)
      yield* pass.pipe(Effect.repeat({ times: 3 }))`),
      undefined,
    )
  })

  it('reads the server code of a plugin, not its views or its commands', () => {
    assert.isTrue(setupLoops.reads('plugins/x/src/email/plugin.ts'))
    for (const path of ['plugins/x/src/ui/panel.ts', 'plugins/x/src/tui/screen.ts', 'plugins/x/test/plugin.test.ts', 'packages/kernel/src/kernel.ts'])
      assert.isFalse(setupLoops.reads(path), path)
  })

  it('refuses a loop nobody listed, one more in a listed file, and a listed loop that is gone', () => {
    const staying = new Map([['plugins/a/src/a.ts', [1, 'its own queue']]] as const)
    const files = (found: ReadonlyMap<string, number>) => judgeSetupLoops(found, staying).map(offense => offense.message.split(' ', 1)[0])
    assert.deepStrictEqual(files(new Map([['plugins/a/src/a.ts', 1]])), [])
    assert.deepStrictEqual(files(new Map([['plugins/a/src/a.ts', 2], ['plugins/b/src/b.ts', 1]])), ['plugins/a/src/a.ts', 'plugins/b/src/b.ts']) // prettier-ignore
    assert.deepStrictEqual(files(new Map()), ['stale'])
  })
})
