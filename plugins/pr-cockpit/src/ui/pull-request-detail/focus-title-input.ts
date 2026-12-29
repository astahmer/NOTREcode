import { Command } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { Effect, Option, Schema } from 'effect'
import { focusIsFree } from '../pull-request-review/focus-quick-approval.ts'
import type { FocusDocument, FocusNode } from '../pull-request-review/focus-quick-approval.ts'
import { PullRequestTitleAreaRef } from '../pull-request-actions/delete-branch-focus.ts'
import { TitleEditInputRef } from './pull-request-title-editor.ts'

const TITLE_EDIT_ATTRIBUTES = ['data-pr-title-edit-button', 'data-pr-title-input', 'data-pr-title-cancel', 'data-pr-title-save'] as const

const carriesAttribute = (node: FocusNode, name: string, panelKey: string): boolean =>
  typeof node.getAttribute === 'function' && node.getAttribute(name) === panelKey

const carriesTitleEditAttribute = (node: FocusNode, panelKey: string): boolean => TITLE_EDIT_ATTRIBUTES.some(name => carriesAttribute(node, name, panelKey))

const isInTitleEditor = (node: FocusNode, panelKey: string): boolean => {
  let current: FocusNode | null | undefined = node
  while (current !== null && current !== undefined) {
    if (carriesTitleEditAttribute(current, panelKey)) {
      return true
    }
    current = current.parentElement
  }
  return false
}

export const titleEditFocusIsFree = (panelKey: string, document: FocusDocument): boolean => focusIsFree(document, node => isInTitleEditor(node, panelKey))

export const titleAreaFocusIsFree = (document: FocusDocument): boolean => focusIsFree(document)

export const FocusTitleAreaIfFree = Command.make('pr-cockpit/FocusTitleAreaIfFree', { args: { panelKey: Schema.String } }, ({ panelKey }) =>
  Effect.gen(function* () {
    const ref = PullRequestTitleAreaRef.at(panelKey)
    const measured = yield* HtmlCommand.Measure.make({ ref }).effect
    if (Option.isNone(measured)) {
      return { found: false, focused: false }
    }
    const document = globalThis.document
    if (document === undefined || !titleAreaFocusIsFree(document)) {
      return { found: true, focused: false }
    }
    const result = yield* HtmlCommand.Focus.make({ ref }).effect

    return { found: result.found, focused: result.found }
  }),
)

export const FocusTitleInputIfFree = Command.make('pr-cockpit/FocusTitleInputIfFree', { args: { panelKey: Schema.String } }, ({ panelKey }) =>
  Effect.gen(function* () {
    const ref = TitleEditInputRef.at(panelKey)
    const measured = yield* HtmlCommand.Measure.make({ ref }).effect
    if (Option.isNone(measured)) {
      return { found: false, focused: false }
    }
    const document = globalThis.document
    if (document === undefined || !titleEditFocusIsFree(panelKey, document)) {
      return { found: true, focused: false }
    }
    const result = yield* HtmlCommand.Focus.make({ ref }).effect

    return { found: result.found, focused: result.found }
  }),
)
