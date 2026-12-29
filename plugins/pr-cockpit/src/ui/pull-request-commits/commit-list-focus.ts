export type CommitListFocusAction = 'keep' | 'same-row' | 'all-changes'

export const commitListFocusAfterChange = (focusedSha: string | null, presentShas: ReadonlyArray<string>): CommitListFocusAction => {
  if (focusedSha === null) {
    return 'keep'
  }
  return presentShas.includes(focusedSha) ? 'same-row' : 'all-changes'
}

export const keepCommitListFocus = (menu: HTMLElement): (() => void) => {
  const document = menu.ownerDocument
  const rows = () => [...menu.querySelectorAll<HTMLElement>('[data-pr-commit]')]
  const allChanges = () => menu.querySelector<HTMLElement>('[data-pr-commit-all-changes]')
  let focusedRow: HTMLElement | null = rows().find(row => row === document.activeElement) ?? null
  const onFocusIn = () => {
    const active = document.activeElement
    const row = rows().find(candidate => candidate === active) ?? null
    if (row !== null) {
      focusedRow = row
      return
    }
    if (menu.contains(active)) {
      focusedRow = null
      return
    }
    if (focusedRow !== null && !focusedRow.isConnected) {
      return
    }
    focusedRow = null
  }
  document.addEventListener('focusin', onFocusIn, true)
  const stop = () => {
    observer.disconnect()
    document.removeEventListener('focusin', onFocusIn, true)
  }
  const observer = new MutationObserver(() => {
    if (!menu.isConnected) {
      stop()
      return
    }
    if (focusedRow === null || (focusedRow.isConnected && menu.contains(focusedRow))) {
      return
    }
    const focusedSha = focusedRow.getAttribute('data-pr-commit')
    const present = rows().flatMap(row => {
      const sha = row.getAttribute('data-pr-commit')
      return sha === null ? [] : [sha]
    })
    const action = commitListFocusAfterChange(focusedSha, present)
    if (action === 'keep') {
      return
    }
    const target =
      action === 'same-row' && focusedSha !== null ? (rows().find(row => row.getAttribute('data-pr-commit') === focusedSha) ?? allChanges()) : allChanges()
    if (target !== null) {
      target.focus()
      focusedRow = target.getAttribute('data-pr-commit') === null ? null : target
    }
  })
  observer.observe(menu, { childList: true, subtree: true })
  return stop
}
