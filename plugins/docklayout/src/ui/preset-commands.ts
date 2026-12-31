import { Effect } from 'effect'
import type { LayoutDocument } from '@notrecode/runtime-contracts/layout'
import type { LayoutStoreShape } from '../store.ts'
import type { LayoutMessage } from './model.ts'
import type { LayoutStoreFailure } from '../store.ts'

const presetNotices = (describe: (error: unknown) => string) => ({
  presetList: (error: LayoutStoreFailure) => `Presets are unavailable: ${describe(error)}. Reopen the menu.`,
  presetGet: (error: LayoutStoreFailure, name: string) => `The layout ${name} was not applied: ${describe(error)}. Nothing moved.`,
  presetSave: (error: LayoutStoreFailure, name: string) => `The layout was not saved as ${name}: ${describe(error)}. Try another name.`,
  presetLeave: (error: LayoutStoreFailure, name: string) =>
    `The layout ${name} was not saved before switching: ${describe(error)}. Nothing moved; switch again.`,
  presetRename: (error: LayoutStoreFailure, name: string) => `The layout ${name} was not renamed: ${describe(error)}. Its old name still works.`,
  presetRemove: (error: LayoutStoreFailure, name: string) => `The layout ${name} was not deleted: ${describe(error)}. Retry from the layout chip.`,
})

const noPresets = 'This page keeps no named layouts.'

/** Saved layouts in name order: the menu lists them so, and Ctrl+Alt+1…9 counts them so. */
const byName = <P extends { readonly name: string }>(presets: ReadonlyArray<P>) => presets.toSorted((a, b) => a.name.localeCompare(b.name))

const presetOperations = (messages: typeof LayoutMessage, describe: (error: unknown) => string) => {
  const notices = presetNotices(describe)
  const runLoadPresets = (store: LayoutStoreShape) => () => {
    if (store.presets === undefined) return Effect.succeed(messages.LoadedPresets({ presets: [] }))
    return store.presets.list.pipe(
      Effect.map(presets =>
        messages.LoadedPresets({
          presets: byName(presets).map(preset =>
            preset.shape === undefined ? { name: preset.name, panels: preset.panels } : { name: preset.name, panels: preset.panels, shape: preset.shape },
          ),
        }),
      ),
      Effect.catch(error => Effect.succeed(messages.PresetDone({ notice: notices.presetList(error) }))),
    )
  }

  const runSavePreset =
    (store: LayoutStoreShape) =>
    ({ name, document }: { readonly name: string; readonly document: LayoutDocument }) => {
      if (store.presets === undefined) return Effect.succeed(messages.PresetDone({ notice: noPresets }))
      return store.presets.save(name, document).pipe(
        Effect.as(messages.PresetDone({ notice: '' })),
        Effect.catch(error => Effect.succeed(messages.PresetDone({ notice: notices.presetSave(error, name) }))),
      )
    }

  const runApplyPreset =
    (store: LayoutStoreShape) =>
    (args: { readonly name: string; readonly index?: number; readonly leave?: { readonly name: string; readonly document: LayoutDocument } }) =>
      Effect.gen(function* () {
        const presets = store.presets
        if (presets === undefined) return messages.PresetDone({ notice: noPresets })
        // Saved before the next one is read: switching back to the layout left finds what was left in it.
        const left = args.leave
        if (left !== undefined) {
          const unsaved = yield* presets.save(left.name, left.document).pipe(
            Effect.as(undefined),
            Effect.catch(error => Effect.succeed(notices.presetLeave(error, left.name))),
          )
          if (unsaved !== undefined) return messages.PresetDone({ notice: unsaved })
        }
        // By place: the nth saved layout in name order, or why there is none.
        const name = args.index === undefined ? args.name : (byName(yield* presets.list)[args.index - 1]?.name ?? '')

        if (name === '') return messages.PresetDone({ notice: `No saved layout ${args.index ?? ''}: save one with the layout chip in the status bar.` })
        return messages.AppliedDocument({ document: yield* presets.get(name), preset: name })
      }).pipe(Effect.catch(error => Effect.succeed(messages.PresetDone({ notice: notices.presetGet(error, args.name) }))))

  const runRenamePreset =
    (store: LayoutStoreShape) =>
    ({ from, to }: { readonly from: string; readonly to: string }) => {
      const presets = store.presets
      if (presets === undefined) return Effect.succeed(messages.PresetDone({ notice: noPresets }))
      return presets.get(from).pipe(
        Effect.flatMap(document => presets.save(to, document)),
        Effect.andThen(presets.remove(from)),
        Effect.as(messages.PresetDone({ notice: '' })),
        Effect.catch(error => Effect.succeed(messages.PresetDone({ notice: notices.presetRename(error, from) }))),
      )
    }

  const runRemovePreset =
    (store: LayoutStoreShape) =>
    ({ name }: { readonly name: string }) => {
      if (store.presets === undefined) return Effect.succeed(messages.PresetDone({ notice: noPresets }))
      return store.presets.remove(name).pipe(
        Effect.as(messages.PresetDone({ notice: '' })),
        Effect.catch(error => Effect.succeed(messages.PresetDone({ notice: notices.presetRemove(error, name) }))),
      )
    }

  return { runLoadPresets, runSavePreset, runApplyPreset, runRenamePreset, runRemovePreset }
}

/** What the layouts menu does with the store, loaded with its first use. */
export const PresetCommands = { notices: presetNotices, byName, operations: presetOperations }
