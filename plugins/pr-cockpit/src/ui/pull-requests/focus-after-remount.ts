import { Component, Mount } from '@effect/ui'
import { processState } from '@notrecode/kernel/process-state'
import { Effect, Schema } from 'effect'

/** The layout mounts the panel's body again on new params (`IslandEvents.ParamsChanged`): the focused control is replaced. */

export const PanelFocusTarget = Schema.Literals([
  'search',
  'views',
  'state',
  'involvement',
  'projects',
  'draft',
  'review',
  'checks',
  'author',
  'labels',
  'sort',
])
export type PanelFocusTarget = typeof PanelFocusTarget.Type

interface RemountFocusState {
  focus: PanelFocusTarget | null
}

const remountFocus = processState<RemountFocusState>({
  key: '@notrecode/pr-cockpit/focus-after-remount#focus',
  make: () => ({ focus: null }),
})

export const rememberFocusAfterRemount = (target: PanelFocusTarget): void => {
  remountFocus.focus = target
}

const takeFocusAfterRemount = (): PanelFocusTarget | null => {
  const target = remountFocus.focus
  remountFocus.focus = null
  return target
}

const focusControl = (toolbar: HTMLElement, target: PanelFocusTarget): boolean => {
  const field = toolbar.querySelector<HTMLInputElement>(`input[data-pr-focus="${target}"]`)
  if (field !== null) {
    field.focus()
    field.setSelectionRange(field.value.length, field.value.length)
    return true
  }
  const control =
    toolbar.querySelector<HTMLElement>(`[data-pr-focus="${target}"] [aria-pressed="true"]`) ??
    toolbar.querySelector<HTMLElement>(`[data-pr-focus="${target}"] button`)
  control?.focus()
  return control !== null
}

export const RestoreFocusAfterRemount = Mount.make('RestoreFocusAfterRemount', { args: {} }, (toolbar: HTMLElement) =>
  Effect.sync(() => {
    const target = takeFocusAfterRemount()
    if (target !== null && !focusControl(toolbar, target)) {
      toolbar.ownerDocument.defaultView?.requestAnimationFrame(() => focusControl(toolbar, target))
    }
    return Component.noop
  }),
)
