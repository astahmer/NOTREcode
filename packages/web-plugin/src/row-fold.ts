/** What takes its own press on a row's line. */
const ownPress = 'a, button, input, textarea, select, summary, label, [role="button"], [contenteditable]'
const watched = new WeakSet<Document>()

/** Presses the fold of the marked line a click landed on, unless the press belongs to something else. */
const pressFold = (event: MouseEvent) => {
  if (event.defaultPrevented || !(event.target instanceof Element) || event.target.closest(ownPress) !== null) return
  const line = event.target.closest('[data-row-fold]')
  const fold = line?.querySelector<HTMLElement>(':scope > button[aria-expanded]')
  if (line === null || fold === null || fold === undefined || line.ownerDocument.getSelection()?.toString()) return
  // The press also focused the row's cut text, which reads whole while it has the focus: a folded row is one line.
  const focused = line.ownerDocument.activeElement
  if (fold.getAttribute('aria-expanded') === 'true' && focused instanceof HTMLElement && line.contains(focused)) focused.blur()
  fold.click()
}

/**
 * A press anywhere on a stack row's line opens and closes the row (owner 2026-12-25): the line carries
 * `.attr('data-row-fold', '')` next to `stackRow.line`, and its fold, the button that says whether it is open, is pressed.
 * Buttons and links keep their own press, and a press that ends a selection of the row's text only selects. The fold stays
 * the one stop for a keyboard and a screen reader, so the line has no role.
 */
export class RowFold {
  /** One listener for the whole page, so a row any plugin draws later folds the same way. */
  static readonly watch = (document: Document) => {
    if (watched.has(document)) return
    watched.add(document)
    document.addEventListener('click', pressFold)
  }
}
