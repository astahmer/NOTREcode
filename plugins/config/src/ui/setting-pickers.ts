import { settingControls } from '@notrecode/runtime-contracts/setting-controls'
import { type SettingKind } from '@notrecode/runtime-contracts/settings'
import type { PageRegistry } from '@notrecode/web-plugin/page-registry'

/**
 * The shell's IdPicker, the default `SettingControl` for the id kinds a setting declares (`x-kind: 'model'`, `'account'`,
 * `'secret'`): registered like a plugin's own control, so a plugin replaces any of them with
 * `replace: settingControls.pickerId(kind)`, or draws first with a lower `rank`, and never by load order. Each declares the
 * list it reads (`requires`) and the plain control it degrades to (`fallback`): with that plugin off the field draws the
 * declared fallback, never an empty picker. A field's own `x-fallback` overrides it.
 */

/** One default: the `x-kind` word it draws, the list operation it reads, and the control it degrades to. */
const picks: ReadonlyArray<{ readonly kind: SettingKind; readonly operation: string; readonly fallback: string }> = [
  { kind: 'model', operation: 'models.list', fallback: 'string' },
  { kind: 'account', operation: 'accounts.list', fallback: 'string' },
  { kind: 'secret', operation: 'secrets.list', fallback: 'string' },
]

/**
 * Registers the shell's pickers on `registry`, one per kind, each loading the picker's island with the field's params;
 * answers what unregisters them (the page registers them once, a test over its own registry).
 */
export const registerSettingPickers = (registry: Pick<PageRegistry, 'registerSlotItem'>): (() => void) => {
  const disposers = picks.map(({ kind, operation, fallback }) =>
    registry.registerSlotItem({
      plugin: 'shell',
      slot: settingControls.slot(kind),
      id: settingControls.pickerId(kind),
      title: kind,
      requires: [operation],
      fallback,
      body: () => import('@notrecode/web-plugin/id-picker-control').then(module => module.idPickerControl),
    }),
  )
  return () => {
    for (const dispose of disposers) dispose()
  }
}
