import { Component } from '@effect/ui'
import { pageOperationForm, pageSettingsForm } from '@notrecode/web-plugin/page-sources'

/**
 * The shell root's lazy children: each loads with its first draw, so the page's entry chunk carries none of them
 * (`test/bundle-budget.test.ts`).
 */

const loadSettingsPart = () => import('@notrecode/config/web/settings-sections-part')
// The part module registers the Settings part into the seam and its default pickers; the form loads lazily through it.
export const ConfigChild = Component.lazy('Config', () => loadSettingsPart().then(module => module.loadConfig()))
// Settings' one renderer, for a plugin's view that shows a plugin's settings (the plugin panel's Settings tab).
pageSettingsForm.provide(() => loadSettingsPart().then(module => module.loadConfig()))
export { loadSettingsPart }
// The palette's operation form, for a plugin's view that asks a person for a call's input (the Policies tester).
pageOperationForm.provide(() => import('../views/operation-form-component.ts').then(module => module.OperationFormLive))
export const ShortcutsChild = Component.lazy('Shortcuts', () => import('../views/shortcuts-component.ts').then(module => module.Shortcuts))
export const PaletteChild = Component.lazy('Palette', () => import('../views/palette-component.ts').then(module => module.PaletteBody))
/**
 * The dev-only sync inspector: `import.meta.env.DEV` is a literal `false` in a build, so neither the child nor its chunk
 * ships (`test/bundle-budget.test.ts`).
 */
export const SyncInspectorChild = import.meta.env.DEV
  ? Component.lazy('SyncInspector', () => import('../views/sync-inspector.ts').then(module => module.SyncInspector))
  : undefined
