interface PatchFocusNode {
  readonly shadowRoot?: { readonly activeElement: PatchFocusNode | null } | null
  readonly getRootNode?: () => object
  readonly closest?: (selector: string) => PatchFocusNode | null
  readonly getAttribute?: (name: string) => string | null
}

export interface PatchFocusDocument {
  readonly activeElement: PatchFocusNode | null
  readonly body: PatchFocusNode | null
}

const deepestActive = (active: PatchFocusNode | null): PatchFocusNode | null => {
  let current = active
  while (current !== null) {
    const inner = current.shadowRoot?.activeElement ?? null
    if (inner === null) {
      return current
    }
    current = inner
  }
  return null
}

export const patchFocusStaysOnGapOrFree = (document: PatchFocusDocument, path: string, gapIndex: number): boolean => {
  const active = deepestActive(document.activeElement)
  if (active === null) {
    return true
  }
  const root = active.getRootNode?.()
  const body: unknown = root !== undefined && root !== null && 'body' in root ? root.body : document.body
  if (active === document.body || active === body) {
    return true
  }
  const own = active.getAttribute?.('data-diff-gap') ?? null
  const gap = active.closest?.('[data-diff-gap]') ?? (own !== null ? active : null)
  return gap?.getAttribute?.('data-diff-gap') === `${path}:${gapIndex}`
}

export const patchFocusAllowed = (path: string, gapIndex: number): boolean => {
  const document = globalThis.document
  return document === undefined || patchFocusStaysOnGapOrFree(document, path, gapIndex)
}
