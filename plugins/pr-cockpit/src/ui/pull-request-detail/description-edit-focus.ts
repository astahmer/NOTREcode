import { Command } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Effect, Option, Schema } from 'effect'
import { focusIsFree } from '../pull-request-review/focus-quick-approval.ts'
import type { FocusDocument, FocusNode } from '../pull-request-review/focus-quick-approval.ts'

export const DescriptionEditButtonRef = Html.ref('DescriptionEditButton', 'button')

const DESCRIPTION_EDIT_ATTRIBUTES = ['data-pr-description-edit-button', 'data-pr-description-editor'] as const

const carriesAttribute = (node: FocusNode, name: string, panelKey: string): boolean =>
  typeof node.getAttribute === 'function' && node.getAttribute(name) === panelKey

const carriesDescriptionEditAttribute = (node: FocusNode, panelKey: string): boolean =>
  DESCRIPTION_EDIT_ATTRIBUTES.some(name => carriesAttribute(node, name, panelKey))

const insideDescriptionEditor = (node: FocusNode, panelKey: string): boolean => {
  let current: FocusNode | null | undefined = node
  while (current !== null && current !== undefined) {
    if (carriesDescriptionEditAttribute(current, panelKey)) {
      return true
    }
    current = current.parentElement
  }
  return false
}

export const descriptionPencilFocusIsFree = (panelKey: string, document: FocusDocument): boolean =>
  focusIsFree(document, node => insideDescriptionEditor(node, panelKey))

export const FocusDescriptionEditIfFree = Command.make('pr-cockpit/FocusDescriptionEditIfFree', { args: { panelKey: Schema.String } }, ({ panelKey }) =>
  Effect.gen(function* () {
    const ref = DescriptionEditButtonRef.at(panelKey)
    const measured = yield* HtmlCommand.Measure.make({ ref }).effect
    if (Option.isNone(measured)) {
      return { found: false, focused: false }
    }
    const document = globalThis.document
    if (document === undefined || !descriptionPencilFocusIsFree(panelKey, document)) {
      return { found: true, focused: false }
    }
    const result = yield* HtmlCommand.Focus.make({ ref }).effect

    return { found: result.found, focused: result.found }
  }),
)
