import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { ReviewFieldRef, writingTabRefAt } from '../../../src/ui/pull-request-review/writing-field.ts'
import { DescriptionEditButtonRef, descriptionPencilFocusIsFree } from '../../../src/ui/pull-request-detail/description-edit-focus.ts'
import { descriptionFieldKey, descriptionFieldOf } from '../../../src/ui/pull-request-detail/description-edit-state.ts'

const attrs =
  (values: Readonly<Record<string, string>>) =>
  (name: string): string | null =>
    values[name] ?? null

const panelKey = pullRequestTargetKey(makePullRequestTarget(7))
const otherPanelKey = pullRequestTargetKey(makePullRequestTarget(8))

describe('description pencil focus', () => {
  it('takes focus when it is free or still inside the description editor', () => {
    const body = {}
    const pencil = { getAttribute: attrs({ 'data-pr-description-edit-button': panelKey }), parentElement: null }
    const editor = { getAttribute: attrs({ 'data-pr-description-editor': panelKey }), parentElement: null }
    const textarea = { getAttribute: attrs({}), parentElement: editor }
    const editorChild = { getAttribute: attrs({}), parentElement: editor }
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: null, body })).toBe(true)
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: body, body })).toBe(true)
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: pencil, body })).toBe(true)
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: editor, body })).toBe(true)
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: textarea, body })).toBe(true)
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: editorChild, body })).toBe(true)
  })

  it('leaves focus on a comment being typed or another control', () => {
    const body = {}
    const comment = { getAttribute: () => null, parentElement: null }
    const button = { tagName: 'BUTTON', getAttribute: () => null }
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: comment, body })).toBe(false)
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: button, body })).toBe(false)
  })

  it('leaves another panel’s description editor and pencil alone', () => {
    const body = {}
    const otherEditor = { getAttribute: attrs({ 'data-pr-description-editor': otherPanelKey }), parentElement: null, getRootNode: () => ({ body }) }
    const otherPencil = { getAttribute: attrs({ 'data-pr-description-edit-button': otherPanelKey }), parentElement: null, getRootNode: () => ({ body }) }
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: otherEditor, body })).toBe(false)
    expect(descriptionPencilFocusIsFree(panelKey, { activeElement: otherPencil, body })).toBe(false)
  })

  it('gives each panel its own description field, pencil and writing tab refs', () => {
    expect(DescriptionEditButtonRef.at(panelKey).key).not.toBe(DescriptionEditButtonRef.at(otherPanelKey).key)
    expect(ReviewFieldRef.at(descriptionFieldKey(panelKey)).key).not.toBe(ReviewFieldRef.at(descriptionFieldKey(otherPanelKey)).key)
    expect(writingTabRefAt(descriptionFieldOf(panelKey), 'write').key).not.toBe(writingTabRefAt(descriptionFieldOf(otherPanelKey), 'write').key)
  })
})
