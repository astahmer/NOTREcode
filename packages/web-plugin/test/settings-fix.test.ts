import { assert, describe, it } from '@effect/vitest'
import { pageSettingsFixes, settingsFix, settingsFixNow } from '../src/settings-fix.ts'
import { Effect, Stream } from 'effect'

/**
 * The picker's empty list offers the Settings section that fixes it (`SettingsSection.fixes`), and it follows the page's
 * sections live (`4c-seams`): a plugin turned on after the picker drew its empty state offers its fix at once, one turned
 * off takes it back, and neither needs a reload.
 */

/** The page's sections, as the shell provides them from its registry (`apps/web/src/web/shell/page-registry.ts`). */
const registry = () => {
  let sections: ReadonlyArray<{ readonly id: string; readonly title: string; readonly fixes?: ReadonlyArray<string> | undefined }> = []
  let listener = (): void => undefined
  pageSettingsFixes.provide({
    sections: () => sections,
    subscribe: next => {
      listener = next
      return () => {
        listener = () => undefined
      }
    },
  })
  return {
    load: (next: typeof sections) => {
      sections = next
      listener()
    },
  }
}

describe('the Settings fix a failure names', () => {
  it('is found by the failure it fixes now, and null when no section says it fixes it', () => {
    registry().load([{ id: 'accounts', title: 'Accounts', fixes: ['no-account'] }])
    assert.deepStrictEqual(settingsFixNow('no-account'), { section: 'plugin:accounts', title: 'Accounts' })
    assert.isNull(settingsFixNow('nothing-fixes-this'))
  })

  it.effect('a plugin loaded later offers its fix without a reload, and one turned off takes it back', () =>
    Effect.gen(function* () {
      const page = registry()
      const seen: Array<unknown> = []
      // Each answer drives the next change of the page's sections, as a plugin turning on or off does.
      yield* settingsFix('no-account').pipe(
        Stream.take(3),
        Stream.runForEach(fix =>
          Effect.sync(() => {
            seen.push(fix)
            if (seen.length === 1) page.load([{ id: 'accounts', title: 'Accounts', fixes: ['no-account'] }])
            else if (seen.length === 2) page.load([])
          }),
        ),
      )
      assert.deepStrictEqual(
        seen,
        [null, { section: 'plugin:accounts', title: 'Accounts' }, null],
        'the plugin loaded later is found at once, and one turned off takes its fix back',
      )
    }),
  )
})
