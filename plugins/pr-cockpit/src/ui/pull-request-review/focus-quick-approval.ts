import { Command } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { Effect, Option } from 'effect'
import { QuickApprovalResultRef } from './quick-approval.ts'

interface FocusElement {
  readonly tagName?: string
}

export interface FocusNode {
  readonly shadowRoot?: { readonly activeElement: FocusNode | null } | null
  readonly getRootNode?: () => object
  readonly getAttribute?: (name: string) => string | null
  readonly querySelector?: (selector: string) => FocusElement | null
  readonly tagName?: string
  readonly isContentEditable?: boolean
  readonly parentElement?: FocusNode | null
}

export interface FocusDocument {
  readonly activeElement: FocusNode | null
  readonly body: FocusNode | null
}

const deepestActive = (active: FocusNode | null): FocusNode | null => {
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

export const focusIsFree = (document: FocusDocument, alsoFree: (node: FocusNode) => boolean = () => false): boolean => {
  const active = deepestActive(document.activeElement)
  if (active === null) {
    return true
  }
  if (alsoFree(active)) {
    return true
  }
  const root = active.getRootNode?.()
  const body: unknown = root !== undefined && root !== null && 'body' in root ? root.body : document.body
  return active === document.body || active === body
}

export const quickApprovalFocusIsFree = (document: FocusDocument): boolean => focusIsFree(document)

export const FocusQuickApprovalIfFree = Command.make('pr-cockpit/FocusQuickApprovalIfFree', { args: {} }, () =>
  Effect.gen(function* () {
    const measured = yield* HtmlCommand.Measure.make({ ref: QuickApprovalResultRef }).effect
    if (Option.isNone(measured)) {
      return { found: false, focused: false }
    }
    const document = globalThis.document
    if (document === undefined || !quickApprovalFocusIsFree(document)) {
      return { found: true, focused: false }
    }
    const result = yield* HtmlCommand.Focus.make({ ref: QuickApprovalResultRef }).effect

    return { found: result.found, focused: result.found }
  }),
)
