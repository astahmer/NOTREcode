import '../../support/no-network.ts'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { vi } from 'vitest'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import {
  DIFF_SETTINGS_STORAGE_KEY as key,
  defaultDiffSettings,
  diffSettingsChanges,
  readDiffSettings,
  readDiffSettingsFrom,
  tryToKeepDiffSettings,
} from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'

const heardDuring = (doing: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const listening = yield* diffSettingsChanges.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
    yield* Effect.yieldNow
    yield* doing

    return [...(yield* Fiber.join(listening))]
  })

const storageEvent = (name: string | null) => Object.assign(new Event('storage'), { key: name, oldValue: null, newValue: null })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('diff settings storage', () => {
  it.effect('gives the defaults when nothing is kept', () =>
    Effect.gen(function* () {
      useBrowserPage()
      expect(yield* readDiffSettings).toEqual(defaultDiffSettings)
      expect(defaultDiffSettings).toEqual({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false })
    }),
  )

  it.effect('keeps a choice and reads it back', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      yield* tryToKeepDiffSettings({ wrapLines: false, hideTestFiles: true, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false })
      expect(held.get(key)).toBe('{"wrapLines":false,"hideTestFiles":true,"hideWhitespaceChanges":true,"showFileTree":false,"sideBySide":false}')
      expect(yield* readDiffSettings).toEqual({ wrapLines: false, hideTestFiles: true, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false })
      yield* tryToKeepDiffSettings({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: true })
      expect(held.get(key)).toBe('{"wrapLines":true,"hideTestFiles":false,"hideWhitespaceChanges":false,"showFileTree":false,"sideBySide":true}')
      expect(yield* readDiffSettings).toEqual({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: true })
    }),
  )

  it('gives the defaults for unreadable storage and each missing or bad field', () => {
    for (const stored of ['{', '[]', '"x"', 'null', '{}', '{"wrapLines":"no"}', '{"wrapLines":null,"hideTestFiles":3}', '{"hideWhitespaceChanges":"yes"}']) {
      expect(readDiffSettingsFrom(stored)).toEqual(defaultDiffSettings)
    }
    expect(readDiffSettingsFrom('{"wrapLines":false}')).toEqual({
      wrapLines: false,
      hideTestFiles: false,
      hideWhitespaceChanges: false,
      showFileTree: false,
      sideBySide: false,
    })
    expect(readDiffSettingsFrom('{"hideTestFiles":true}')).toEqual({
      wrapLines: true,
      hideTestFiles: true,
      hideWhitespaceChanges: false,
      showFileTree: false,
      sideBySide: false,
    })
    expect(readDiffSettingsFrom('{"hideWhitespaceChanges":true}')).toEqual({
      wrapLines: true,
      hideTestFiles: false,
      hideWhitespaceChanges: true,
      showFileTree: false,
      sideBySide: false,
    })
    expect(readDiffSettingsFrom('{"showFileTree":true}')).toEqual({
      wrapLines: true,
      hideTestFiles: false,
      hideWhitespaceChanges: false,
      showFileTree: true,
      sideBySide: false,
    })
    expect(readDiffSettingsFrom('{"sideBySide":true}')).toEqual({
      wrapLines: true,
      hideTestFiles: false,
      hideWhitespaceChanges: false,
      showFileTree: false,
      sideBySide: true,
    })
    expect(readDiffSettingsFrom('{"sideBySide":"yes"}')).toEqual(defaultDiffSettings)
    expect(readDiffSettingsFrom('{"wrapLines":false,"hideTestFiles":"no","hideWhitespaceChanges":true}')).toEqual({
      wrapLines: false,
      hideTestFiles: false,
      hideWhitespaceChanges: true,
      showFileTree: false,
      sideBySide: false,
    })
  })

  it.effect('gives the defaults when the browser refuses to read its storage and ignores a failed write', () =>
    Effect.gen(function* () {
      vi.stubGlobal('localStorage', {
        getItem: () => {
          throw new Error('blocked')
        },
        setItem: () => {
          throw new Error('full')
        },
      })
      expect(yield* readDiffSettings).toEqual(defaultDiffSettings)
      yield* tryToKeepDiffSettings({ wrapLines: false, hideTestFiles: true, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false })
    }),
  )

  it.effect('tells the other panels of the page and hears another window, reading unreadable values as defaults', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      expect(
        yield* heardDuring(
          tryToKeepDiffSettings({ wrapLines: false, hideTestFiles: true, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false }),
        ),
      ).toEqual([{ wrapLines: false, hideTestFiles: true, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false }])
      held.set(key, '{"wrapLines":true,"hideTestFiles":false,"hideWhitespaceChanges":true}')
      expect(yield* heardDuring(Effect.sync(() => globalThis.window.dispatchEvent(storageEvent(key))))).toEqual([
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false },
      ])
      held.set(key, 'not json')
      expect(yield* heardDuring(Effect.sync(() => globalThis.window.dispatchEvent(storageEvent(key))))).toEqual([
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
      ])
      held.clear()
      expect(yield* heardDuring(Effect.sync(() => globalThis.window.dispatchEvent(storageEvent(null))))).toEqual([
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
      ])
    }),
  )
})
