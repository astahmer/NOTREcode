import { toasts } from '@notrecode/web-plugin/toast'

/**
 * Shows where a plugin's UI item lives (owner round 33 items 16/17; Chrome's Inspect views, Figma's layer highlight):
 * the item inside its region (`data-ui-region` / `data-ui-item`, `regions.ts`), else the region itself, scrolled into
 * view and outlined (`[data-ui-located]`, the design preset's globals) until the next press or key. One outline at a time.
 */

const marker = 'data-ui-located'

type Located = 'item' | 'region' | 'absent'

const clear = (root: Document) => {
  for (const element of root.querySelectorAll(`[${marker}]`)) element.removeAttribute(marker)
}

const run = (root: Document, target: { readonly slot: string; readonly item?: string | undefined }): Located => {
  clear(root)
  const region = root.querySelector(`[data-ui-region="${CSS.escape(target.slot)}"]`)
  // A slot a plugin view draws itself (`slotItems`, a thread row's badges) has no region: its items carry their id.
  const item =
    target.item === undefined
      ? null
      : (region ?? root).querySelector(region === null ? `[data-slot-item="${CSS.escape(target.item)}"]` : `[data-ui-item="${CSS.escape(target.item)}"]`)
  const shown = item ?? region
  if (shown === null) return 'absent'
  // A region or an item drawn as `display: contents` has no box to outline: its children with one stand for it, and one
  // with none (an empty status bar) is not on screen.
  const boxes = shown.checkVisibility() ? [shown] : [...shown.children].filter(child => child.checkVisibility())
  if (boxes.length === 0) return 'absent'
  for (const box of boxes) box.setAttribute(marker, '')
  boxes[0]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  const done = () => {
    clear(root)
    root.removeEventListener('pointerdown', done, true)
    root.removeEventListener('keydown', done, true)
  }
  root.addEventListener('pointerdown', done, true)
  root.addEventListener('keydown', done, true)
  return item === null ? 'region' : 'item'
}

/** `page.ui.locate` on the page: the outline, or a toast naming what to open when the slot is not on screen. */
const show = (target: { readonly slot: string; readonly item: string }) => {
  if (run(document, { slot: target.slot, item: target.item === '' ? undefined : target.item }) === 'absent')
    toasts.show({ message: `${target.slot} is not on screen now: open the panel it belongs to (a thread tab for thread.*), then press Show again.` })
}

export class LocateUi {
  static readonly run = run
  static readonly show = show
}
