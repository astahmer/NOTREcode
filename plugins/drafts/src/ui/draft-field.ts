import { composerEditorTag } from '@notrecode/web-plugin/composer'

/**
 * A draft's field as the binder, the shared draft and the other people's carets use it: a textarea, or the page's
 * composer editor (`@notrecode/web-plugin/composer`), which answers the same calls in the same text offsets.
 */
export type DraftField = HTMLElement & {
  value: string
  readonly selectionStart: number
  readonly selectionEnd: number
  readonly selectionDirection: 'forward' | 'backward' | 'none' | null
  setSelectionRange: (start: number, end: number, direction?: 'forward' | 'backward' | 'none') => void
  readOnly: boolean
  /** An input method composition is open, when the field tracks its own (the composer's editor does, from its first event). */
  readonly composing?: boolean
  /** Where the caret would be drawn at an offset, when the field measures it itself (the composer's editor does). */
  caretRect?: (index: number) => DOMRect
}

/** The editor answers `caretRect` once its element is defined; before that it is an empty tag. */
const isDraftField = (node: Element | null): node is DraftField => node instanceof HTMLElement && 'caretRect' in node

/** The composer's field in `root`, once its element is defined. */
export const composerFieldIn = (root: ParentNode): DraftField | null => {
  const found = root.querySelector(composerEditorTag)
  return isDraftField(found) ? found : null
}
