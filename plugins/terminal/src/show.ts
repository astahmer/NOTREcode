/**
 * One pure decision for `page.terminal.show`: with the bottom panel shown and a terminal focused it hides the panel;
 * otherwise it shows the terminal of the open thread in the bottom panel, or opens one there when none is open. The page
 * command's shell action reads it, and the unit test checks it without a browser.
 */

/** What the decision reads: the open thread, the open panels, the focused panel and the bottom dock. */
export interface TerminalShowState {
  /** The open thread tab's thread, or `''` when no thread tab is focused. */
  readonly thread: string
  /** Every open panel, in layout order. */
  readonly panels: ReadonlyArray<{
    readonly id: string
    readonly kind: string
    /** The terminal's `params.thread`, when it names one. */
    readonly thread?: string | undefined
  }>
  /** The focused panel's id, or `''` when no group holds the focus. */
  readonly focusedPanel: string
  /** Whether the bottom panel exists and is not collapsed. */
  readonly bottomShown: boolean
}

/** What `page.terminal.show` does: hide the bottom panel, show an open terminal, or open one in the bottom panel. */
export type TerminalShowDecision = { readonly _tag: 'Hide' } | { readonly _tag: 'Show'; readonly panel: string } | { readonly _tag: 'Open' }

/**
 * The toggle decision: a focused terminal in a shown bottom panel hides it; else a terminal panel of the open thread is
 * shown and focused; with none open, a terminal opens in the bottom panel.
 */
export const terminalShowDecision = (state: TerminalShowState): TerminalShowDecision => {
  const focused = state.panels.find(panel => panel.id === state.focusedPanel)
  if (state.bottomShown && focused?.kind === 'terminal') return { _tag: 'Hide' }
  const terminal = state.panels.find(panel => panel.kind === 'terminal' && (panel.thread ?? '') === state.thread)
  return terminal === undefined ? { _tag: 'Open' } : { _tag: 'Show', panel: terminal.id }
}
