import { Effect, Option, Schema, Stream } from 'effect'
import { storageChanges, withBrowserStorage } from '../browser-storage/browser-storage.ts'

export const DIFF_SETTINGS_STORAGE_KEY = 'pr-cockpit:diff-settings:v1'

const DIFF_SETTINGS_CHANGED_EVENT = 'pr-cockpit:diff-settings-changed'

export const DiffSettings = Schema.Struct({
  wrapLines: Schema.Boolean,
  hideTestFiles: Schema.Boolean,
  hideWhitespaceChanges: Schema.Boolean,
  showFileTree: Schema.Boolean,
  sideBySide: Schema.Boolean,
})
export type DiffSettings = typeof DiffSettings.Type

export const defaultDiffSettings: DiffSettings = { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false }

const DecodedSettings = Schema.Record(Schema.String, Schema.Unknown)
const decodeStoredSettings = Schema.decodeUnknownOption(Schema.fromJsonString(DecodedSettings))

const parseBooleanOrDefault = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback)

export const readDiffSettingsFrom = (stored: string | null): DiffSettings => {
  if (stored === null) {
    return defaultDiffSettings
  }
  return Option.match(decodeStoredSettings(stored), {
    onNone: () => defaultDiffSettings,
    onSome: values => ({
      wrapLines: parseBooleanOrDefault(values.wrapLines, defaultDiffSettings.wrapLines),
      hideTestFiles: parseBooleanOrDefault(values.hideTestFiles, defaultDiffSettings.hideTestFiles),
      hideWhitespaceChanges: parseBooleanOrDefault(values.hideWhitespaceChanges, defaultDiffSettings.hideWhitespaceChanges),
      showFileTree: parseBooleanOrDefault(values.showFileTree, defaultDiffSettings.showFileTree),
      sideBySide: parseBooleanOrDefault(values.sideBySide, defaultDiffSettings.sideBySide),
    }),
  })
}

export const readDiffSettings: Effect.Effect<DiffSettings> = withBrowserStorage(storage =>
  readDiffSettingsFrom(storage.getItem(DIFF_SETTINGS_STORAGE_KEY)),
).pipe(Effect.orElseSucceed(() => defaultDiffSettings))

export const tryToKeepDiffSettings = (settings: DiffSettings): Effect.Effect<void> =>
  withBrowserStorage(storage => storage.setItem(DIFF_SETTINGS_STORAGE_KEY, JSON.stringify(settings))).pipe(
    Effect.tap(() => Effect.sync(() => globalThis.window.dispatchEvent(new Event(DIFF_SETTINGS_CHANGED_EVENT)))),
    Effect.ignore,
  )

export const diffSettingsChanges = storageChanges<true>({
  pageEvent: DIFF_SETTINGS_CHANGED_EVENT,
  inThisPage: () => true,
  inAnotherWindow: event => (event.key === DIFF_SETTINGS_STORAGE_KEY || event.key === null ? true : null),
}).pipe(Stream.mapEffect(() => readDiffSettings))
