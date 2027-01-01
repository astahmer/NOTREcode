import { Layouts } from '@notrecode/runtime-contracts/layout'
import type { ShellModel } from './shell-model.ts'
import { WebKeys } from '../ui-control/key-bindings.ts'

/**
 * The context names a keymap binding's `when` reads on the web page, from the shell's model and (at a real key press)
 * the focused element: `!terminalFocus`, `composerFocus && !terminalFocus`, `turnRunning`, `composerEmpty` and the rest
 * of the shell's own state. A name the page does not provide is false (`whenHolds`), so an unknown context binds nothing.
 */
const targetContext = (target: EventTarget | null | undefined) => {
  const element = typeof HTMLElement !== 'undefined' && target instanceof HTMLElement ? target : null
  const editableFocus = element !== null && (element.isContentEditable || element.matches('input, textarea, select'))
  const inComposer = element?.closest('[data-part="composer-card"], [data-composer-island]') !== null && element !== null
  const inTerminal = element?.closest('[data-terminal]') !== null && element !== null
  const inPreview = element?.closest('[data-panel-kind="agent-browser"], [data-panel-kind="preview"], [data-browser-panel]') !== null && element !== null
  return { editableFocus, composerFocus: editableFocus && inComposer, terminalFocus: inTerminal, previewFocus: inPreview }
}

/** The contexts from the focused element alone, for the key listener that reads the model once per update. */
export const webKeyTargetContext = (target: EventTarget | null | undefined) => targetContext(target)

/** Every context name the web shell provides for keymap `when` expressions. */
export const webKeyContext = (model: ShellModel, target?: EventTarget | null | undefined) => {
  const layout = model.panels.layout
  const shown = Layouts.shownKinds(layout)
  const docks = Layouts.docksOf(layout)
  const rightGroup = docks.right.group
  const rightPanelOpen = rightGroup !== null && !docks.right.collapsed && layout.groups[rightGroup] !== undefined
  const bottom = layout.bottom
  const bottomGroup = bottom?.group ?? null
  const bottomPanels = bottomGroup === null ? [] : (layout.groups[bottomGroup]?.panels ?? []).map(id => layout.panels[id]?.kind)
  const terminalOpen =
    shown.includes('terminal') || (bottom !== undefined && bottomGroup !== null && !bottom.collapsed && bottomPanels.some(kind => kind === 'terminal'))
  const previewOpen = shown.includes('agent-browser') || shown.includes('preview')
  const panel = model.threads[model.currentPanel]
  const draft = panel?.threadView.draft ?? ''
  const turnRunning = panel?.threadView.busy === true || (panel?.runControl.runId ?? '') !== ''
  // A key resolved again in the update (no event at hand) reads the focus where it is now.
  const focused = targetContext(target ?? (typeof document === 'undefined' ? null : document.activeElement))
  return {
    isMac: WebKeys.appleKeyboard(),
    isWeb: true,
    isDesktop: false,
    rightPanelOpen,
    terminalOpen,
    previewOpen,
    usagePageOpen: shown.includes('usage'),
    modelPickerOpen: model.seatPopover !== '' || model.composerPopover === 'model',
    composerFocus: focused.composerFocus === true,
    editableFocus: focused.editableFocus === true,
    terminalFocus: focused.terminalFocus === true,
    previewFocus: focused.previewFocus === true,
    composerEmpty: draft.trim() === '' && (panel?.threadView.pending.length ?? 0) === 0,
    turnRunning,
    draftThreadRoute: (panel?.threadView.threadId ?? '') === '',
  }
}
