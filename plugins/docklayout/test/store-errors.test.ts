import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit, Option } from 'effect'
import { browserStore } from '../src/browser-store.ts'
import { LayoutStorageFailure } from '@notrecode/runtime-contracts/layout-operations'
import { documentVersion, type LayoutDocument, emptyLayout } from '@notrecode/runtime-contracts/layout'
import { storeNotices } from '../src/ui/update.ts'

/**
 * A layout store fails with the typed errors its operations declare (`LayoutStorageFailure`, `LayoutPresetMissing`) and
 * the transport's, never with pre-rendered prose: a caller can `catchTag` one and decide for itself, and the words for
 * each live once, in `ui/update.ts` (`storeNotices`).
 */

const document: LayoutDocument = { version: documentVersion, layout: emptyLayout, states: {} }

/** The tag a failed effect ended on, read off its cause instead of a message. */
const failureTag = (exit: Exit.Exit<unknown, unknown>): string => {
  if (Exit.isSuccess(exit)) return 'the effect succeeded'
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  return typeof error === 'object' && error !== null && '_tag' in error ? String(error._tag) : `no tag: ${String(error)}`
}

/** `localStorage` with no space left: every write throws instead of storing the text. */
const fullStorage = {
  getItem: () => null,
  setItem: () => {
    throw new DOMException('the browser is out of space', 'QuotaExceededError')
  },
}

describe('a layout store failure is data a caller can catch', () => {
  it.effect('fails a save with LayoutStorageFailure, which catchTag recovers', () =>
    Effect.gen(function* () {
      const store = browserStore({ key: 'notrecode.layout', storage: fullStorage })
      const recovered = yield* store.save(document).pipe(
        Effect.catchTag('LayoutStorageFailure', failure => Effect.succeed(failure.message)),
        Effect.map(message => `recovered: ${message}`),
      )
      assert.strictEqual(recovered, 'recovered: the browser is out of space')

      const exit = yield* Effect.exit(store.save(document))
      assert.strictEqual(failureTag(exit), 'LayoutStorageFailure')
    }),
  )

  it.effect('fails a load of unreadable storage text with LayoutStorageFailure too', () =>
    Effect.gen(function* () {
      const store = browserStore({ key: 'notrecode.layout', storage: { getItem: () => '{"version":99}', setItem: () => {} } })
      const exit = yield* Effect.exit(store.load)
      assert.strictEqual(failureTag(exit), 'LayoutStorageFailure')
    }),
  )
})

describe('the words for a store failure', () => {
  const failure = new LayoutStorageFailure({
    message: 'the layout documents could not be read or written: the disk is full',
    hint: 'Free some space, then retry.',
  })

  it('say what happened, then what the layout does now, one sentence per command', () => {
    assert.strictEqual(storeNotices.load(failure), 'the layout documents could not be read or written: the disk is full. Showing the default layout.')
    assert.strictEqual(
      storeNotices.save(failure),
      'The layout was not saved: the layout documents could not be read or written: the disk is full. It saves again with your next change.',
    )
    assert.strictEqual(
      storeNotices.presetList(failure),
      'Presets are unavailable: the layout documents could not be read or written: the disk is full. Reopen the menu.',
    )
    assert.strictEqual(
      storeNotices.presetGet(failure, 'Wide'),
      'The layout Wide was not applied: the layout documents could not be read or written: the disk is full. Nothing moved.',
    )
    assert.strictEqual(
      storeNotices.presetSave(failure, 'Wide'),
      'The layout was not saved as Wide: the layout documents could not be read or written: the disk is full. Try another name.',
    )
  })

  it('keep the opening the layout reads off a failed save before it drops its notice', () => {
    assert.isTrue(storeNotices.save(failure).startsWith('The layout was not saved'), 'a rearranged panel clears this notice by its opening')
  })
})
