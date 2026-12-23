/** The gap a revealed control keeps from its scroller's edge, so it never sits against the cut. */
const revealInset = 4

/**
 * Scrolls the control into view inside its own scroller, and only as far as it needs: a strip of tabs or a
 * rail moves, the page and the panel under it never do (`scrollIntoView` would move all three).
 */
export const revealInside = (element: HTMLElement) => {
  const scroller = scrollableAround(element)
  if (scroller === undefined) return
  const bounds = scroller.getBoundingClientRect()
  const box = element.getBoundingClientRect()
  const nudge = (before: number, after: number) => (before < revealInset ? before - revealInset : after + revealInset)
  if (scroller.scrollWidth > scroller.clientWidth) {
    const over = nudge(box.left - bounds.left, box.right - bounds.right)
    if (over !== 0) scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollLeft + over, scroller.scrollWidth - scroller.clientWidth))
  }
  if (scroller.scrollHeight > scroller.clientHeight) {
    const over = nudge(box.top - bounds.top, box.bottom - bounds.bottom)
    if (over !== 0) scroller.scrollTop = Math.max(0, Math.min(scroller.scrollTop + over, scroller.scrollHeight - scroller.clientHeight))
  }
}

/** The nearest ancestor of a control that hides part of itself and scrolls: a tab strip, a rail. */
const scrollableAround = (element: HTMLElement): HTMLElement | undefined => {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const hides = node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight
    if (!hides) continue
    const overflow = getComputedStyle(node)
    if (/auto|scroll/u.test(overflow.overflowX) || /auto|scroll/u.test(overflow.overflowY)) return node
  }
  return undefined
}
