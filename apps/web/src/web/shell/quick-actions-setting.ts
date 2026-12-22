import { settingControls } from '@notrecode/runtime-contracts/setting-controls'
import type { PageRegistry } from '@notrecode/web-plugin/page-registry'

/**
 * The control a setting of `x-kind: 'command'` draws: the quick actions list, over the page's own command catalog. The
 * page registers it, not the config plugin's pickers, because the catalog is the shell's. It is a slot item like any
 * other, so a plugin replaces it with `replace: settingControls.pickerId('command')`, and it reads no operation, so it
 * declares no `requires`.
 */
export const registerQuickActionsControl = (registry: Pick<PageRegistry, 'registerSlotItem'>): (() => void) =>
  registry.registerSlotItem({
    plugin: 'shell',
    slot: settingControls.slot('command'),
    id: settingControls.pickerId('command'),
    title: 'command',
    fallback: 'string',
    body: () => import('../views/quick-actions-control.ts').then(module => module.quickActionsControl),
  })
