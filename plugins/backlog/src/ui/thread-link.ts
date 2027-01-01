// Markdown renders absolute URLs as new-tab links. Keep ordinary thread clicks in this board's shell.
export const itemThreadClick = (event: Event): string | undefined => {
  if (!(event instanceof MouseEvent) || event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (!(event.target instanceof Element)) return
  const link = event.target.closest('#backlog-sheet a[href]')
  if (!(link instanceof HTMLAnchorElement) || link.origin !== link.ownerDocument.location.origin || link.pathname !== '/' || link.hash !== '') return
  const params = new URLSearchParams(link.search)
  const threadId = params.get('thread')?.trim()
  if (params.size !== 2 || params.get('view') !== 'thread' || !threadId) return
  event.preventDefault()
  return threadId
}
