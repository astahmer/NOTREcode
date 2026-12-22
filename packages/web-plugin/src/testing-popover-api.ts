/**
 * happy-dom has no Popover API, which the ui-kit dialog shows its top layer with: the shim keeps the element's own open
 * state, as a browser's top layer does, and nothing else. A test with no DOM that shares a host with one loads it too.
 */
if ('HTMLElement' in globalThis && !('showPopover' in HTMLElement.prototype)) {
  Object.defineProperties(HTMLElement.prototype, {
    showPopover: {
      value: function (this: HTMLElement) {
        this.setAttribute('data-popover-open', '')
      },
    },
    hidePopover: {
      value: function (this: HTMLElement) {
        this.removeAttribute('data-popover-open')
      },
    },
  })
}

export {}
