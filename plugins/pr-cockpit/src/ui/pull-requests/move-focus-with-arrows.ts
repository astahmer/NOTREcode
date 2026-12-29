import { Component, Mount } from '@effect/ui'
import { Effect } from 'effect'
import { keepCommitListFocus } from '../pull-request-commits/commit-list-focus.ts'

export const rowAfterKey = (key: string, row: number, rows: number): number | null => {
  if (rows === 0) {
    return null
  }
  switch (key) {
    case 'ArrowDown':
      return (row + 1) % rows
    case 'ArrowUp':
      return row <= 0 ? rows - 1 : row - 1
    case 'Home':
      return 0
    case 'End':
      return rows - 1
    default:
      return null
  }
}

const watchMenuKeys = (menu: HTMLElement): (() => void) => {
  const onKeyDown = (event: KeyboardEvent) => {
    const buttons = [...menu.querySelectorAll('button')]
    const focused = buttons.findIndex(button => button.matches(':focus'))
    const next = event.altKey || event.ctrlKey || event.metaKey ? null : rowAfterKey(event.key, focused, buttons.length)
    if (next !== null) {
      event.preventDefault()
      buttons[next]?.focus()
    }
  }
  menu.addEventListener('keydown', onKeyDown)
  const stopCommitFocus = menu.querySelector('[data-pr-commit-all-changes]') !== null ? keepCommitListFocus(menu) : null
  return () => {
    menu.removeEventListener('keydown', onKeyDown)
    stopCommitFocus?.()
  }
}

export const MoveFocusWithArrows = Mount.make('MoveFocusWithArrows', { args: {} }, (menu: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => watchMenuKeys(menu)),
    stop => Effect.sync(stop),
  ).pipe(Effect.as(Component.noop)),
)
