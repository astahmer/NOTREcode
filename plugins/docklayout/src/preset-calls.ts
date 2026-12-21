import { Effect } from 'effect'
import { layoutPresetsGet, layoutPresetsList, layoutPresetsRemove, layoutPresetsSave } from '@notrecode/runtime-contracts/layout-operations'
import type { LayoutDocument } from '@notrecode/runtime-contracts/layout'
import type { Invoke } from './store.ts'

/** `docklayout.presets.*` for `kernelStore`, loaded on the first use of a preset (the group menu opening). */
export class PresetCalls {
  static readonly list = (invoke: Invoke) => invoke(layoutPresetsList, {}).pipe(Effect.map(result => result.presets))

  static readonly get = (invoke: Invoke, name: string) => invoke(layoutPresetsGet, { name }).pipe(Effect.map(preset => preset.document))

  static readonly save = (invoke: Invoke, name: string, document: LayoutDocument) => invoke(layoutPresetsSave, { name, document }).pipe(Effect.asVoid)

  /** The person chose Delete (or Rename, which saves under the new name first) in a layout menu. */
  static readonly remove = (invoke: Invoke, name: string) => invoke(layoutPresetsRemove, { name, confirm: true as const }).pipe(Effect.asVoid)
}
