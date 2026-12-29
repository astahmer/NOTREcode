import type { LiveKeyInput } from '../../domain/device-live-keyboard.ts'
import type { DeviceInputControl } from './device-workspace-types.ts'

export interface LiveKeyboardControl {
  readonly keyDown: (event: LiveKeyInput) => { readonly preventDefault: boolean }
  readonly keyUp: (event: LiveKeyInput) => { readonly preventDefault: boolean }
  readonly paste: (text: string) => void
  readonly blur: () => void
  readonly windowBlur: () => void
}

const isLiveKeyboardControl = (value: DeviceInputControl | LiveKeyboardControl): value is LiveKeyboardControl =>
  'keyDown' in value &&
  typeof value.keyDown === 'function' &&
  'keyUp' in value &&
  typeof value.keyUp === 'function' &&
  'paste' in value &&
  typeof value.paste === 'function' &&
  'blur' in value &&
  typeof value.blur === 'function' &&
  'windowBlur' in value &&
  typeof value.windowBlur === 'function'

export const keyboardControlOf = (control: DeviceInputControl | LiveKeyboardControl | null | undefined): LiveKeyboardControl | null =>
  control !== null && control !== undefined && isLiveKeyboardControl(control) ? control : null

export const attachLiveKeyboardInput = (element: HTMLElement, control: LiveKeyboardControl): (() => void) => {
  const listeners = new AbortController()
  const signal = listeners.signal
  const view = element.ownerDocument.defaultView
  element.addEventListener(
    'keydown',
    event => {
      if (event.target !== element) {
        return
      }
      const decision = control.keyDown({
        code: event.code,
        key: event.key,
        meta: event.metaKey,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey,
        repeat: event.repeat,
      })
      event.stopPropagation()
      if (decision.preventDefault) {
        event.preventDefault()
      }
    },
    { signal },
  )
  element.addEventListener(
    'keyup',
    event => {
      if (event.target !== element) {
        return
      }
      const decision = control.keyUp({
        code: event.code,
        key: event.key,
        meta: event.metaKey,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey,
        repeat: event.repeat,
      })
      event.stopPropagation()
      if (decision.preventDefault) {
        event.preventDefault()
      }
    },
    { signal },
  )
  element.addEventListener(
    'paste',
    event => {
      event.preventDefault()
      event.stopPropagation()
      control.paste(event.clipboardData?.getData('text/plain') ?? '')
    },
    { signal },
  )
  element.addEventListener('blur', () => control.blur(), { signal })
  view?.addEventListener('blur', () => control.windowBlur(), { signal })
  let detached = false
  return () => {
    if (detached) {
      return
    }
    detached = true
    control.blur()
    listeners.abort()
  }
}
