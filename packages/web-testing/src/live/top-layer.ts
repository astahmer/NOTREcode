/**
 * The parts of the browser's top layer happy-dom lacks and the shell asks for: the Popover API (open state, light
 * dismiss, `:popover-open`) and which dialog is modal. Installed once per worker; a page's close empties it.
 *
 * `@notrecode/web-plugin/testing-popover-api` stays beside it on purpose: that one only marks an element open, for a test
 * that draws one view and drives no page. This one also fires the toggle events and dismisses, which a whole page needs.
 */
const popovers: Array<HTMLElement> = []
const modals: Array<HTMLElement> = []

const toggled = (element: HTMLElement, open: boolean) => {
  const event = new Event('toggle')
  Object.assign(event, { newState: open ? 'open' : 'closed', oldState: open ? 'closed' : 'open' })
  return event
}

const show = (element: HTMLElement) => {
  if (popovers.includes(element)) return
  const before = new Event('beforetoggle', { cancelable: true })
  Object.assign(before, { newState: 'open', oldState: 'closed' })
  if (!element.dispatchEvent(before)) return
  // One light-dismiss popover at a time, except the ones it is nested in.
  if (element.getAttribute('popover') !== 'manual')
    for (const other of popovers.toReversed()) if (other.getAttribute('popover') !== 'manual' && !other.contains(element)) hide(other)
  popovers.push(element)
  element.setAttribute('data-popover-open', '')
  queueMicrotask(() => element.dispatchEvent(toggled(element, true)))
}

const hide = (element: HTMLElement) => {
  const at = popovers.indexOf(element)
  if (at === -1) return
  const before = new Event('beforetoggle')
  Object.assign(before, { newState: 'closed', oldState: 'open' })
  element.dispatchEvent(before)
  popovers.splice(at, 1)
  element.removeAttribute('data-popover-open')
  queueMicrotask(() => element.dispatchEvent(toggled(element, false)))
}

const live = <A extends Element>(list: ReadonlyArray<A>) => list.filter(element => element.isConnected)

export const topLayer = {
  isOpen: (element: Element) => element instanceof HTMLElement && popovers.includes(element),
  isModal: (element: Element) => element instanceof HTMLElement && modals.includes(element) && element.hasAttribute('open'),
  /** The modal dialog everything outside of which is inert, if one is open. */
  modal: () => live(modals).findLast(dialog => dialog.hasAttribute('open')),
  /** Whether a press on `element` reaches it: nothing outside the open modal does, except a popover shown over it. */
  reaches: (element: Element) => {
    if (element.closest('[inert]') !== null) return false
    const modal = topLayer.modal()
    return modal === undefined || modal.contains(element) || live(popovers).some(popover => popover.contains(element))
  },
  /** A press outside closes the light-dismiss popovers it is not inside of. */
  pressed: (target: Element) => {
    for (const popover of popovers.toReversed()) {
      if (popover.contains(target)) return
      if (popover.getAttribute('popover') !== 'manual') hide(popover)
    }
  },
  /** Escape closes the newest of the light-dismiss popovers and the modal dialog; says whether one took it. */
  escape: () => {
    const popover = live(popovers).findLast(element => element.getAttribute('popover') !== 'manual')
    if (popover !== undefined) {
      hide(popover)
      return true
    }
    const dialog = topLayer.modal()
    if (!(dialog instanceof HTMLDialogElement)) return false
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close()
    return true
  },
  clear: () => {
    popovers.length = 0
    modals.length = 0
  },
  /** Installs what is missing; the shims stay for the worker's life, as `testing-popover-api.ts` does. */
  install: () => {
    const proto = HTMLElement.prototype
    if (Object.hasOwn(proto, 'togglePopover')) return
    const own = Element.prototype.matches
    const showModal = HTMLDialogElement.prototype.showModal
    Object.defineProperties(proto, {
      showPopover: {
        configurable: true,
        value: function (this: HTMLElement) {
          show(this)
        },
      },
      hidePopover: {
        configurable: true,
        value: function (this: HTMLElement) {
          hide(this)
        },
      },
      togglePopover: {
        configurable: true,
        value: function (this: HTMLElement) {
          return popovers.includes(this) ? hide(this) : show(this)
        },
      },
    })
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      showModal.call(this)
      const at = modals.indexOf(this)
      if (at !== -1) modals.splice(at, 1)
      modals.push(this)
      const first = this.querySelector<HTMLElement>('[autofocus], button:not([disabled]), input:not([disabled]), textarea, select, [tabindex="0"]')
      ;(first ?? this).focus()
    }
    const matches = function (this: Element, selector: string): boolean {
      if (selector === ':popover-open') return topLayer.isOpen(this)
      if (selector === ':modal') return topLayer.isModal(this)
      return own.call(this, selector)
    }
    Object.defineProperty(Element.prototype, 'matches', { configurable: true, writable: true, value: matches })
  },
}
