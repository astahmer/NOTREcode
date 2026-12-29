import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { titleAreaFocusIsFree, titleEditFocusIsFree } from '../../../src/ui/pull-request-detail/focus-title-input.ts'
import { TitleEditButtonRef, TitleEditInputRef } from '../../../src/ui/pull-request-detail/pull-request-title-editor.ts'

const attrs =
  (values: Readonly<Record<string, string>>) =>
  (name: string): string | null =>
    values[name] ?? null

const panelKey = pullRequestTargetKey(makePullRequestTarget(7))
const otherPanelKey = pullRequestTargetKey(makePullRequestTarget(8))

describe('title edit focus rule', () => {
  it('leaves a comment field’s focus alone', () => {
    const body = {}
    const commentField = { getAttribute: attrs({}), parentElement: null }
    expect(titleEditFocusIsFree(panelKey, { activeElement: commentField, body })).toBe(false)
  })

  it('leaves focus in the title input of #8 alone when #7 asks to refocus its title editor after a failed save', () => {
    const body = {}
    const inputEight = { getAttribute: attrs({ 'data-pr-title-input': otherPanelKey }), parentElement: null, getRootNode: () => ({ body }) }
    const pencilEight = { getAttribute: attrs({ 'data-pr-title-edit-button': otherPanelKey }), parentElement: null, getRootNode: () => ({ body }) }
    expect(titleEditFocusIsFree(panelKey, { activeElement: inputEight, body })).toBe(false)
    expect(titleEditFocusIsFree(panelKey, { activeElement: pencilEight, body })).toBe(false)
  })

  it('moves focus to the title input when focus is free, on this panel’s pencil, or still in this panel’s title editor', () => {
    const body = {}
    const pencil = { getAttribute: attrs({ 'data-pr-title-edit-button': panelKey }), parentElement: null }
    const input = { getAttribute: attrs({ 'data-pr-title-input': panelKey }), parentElement: null }
    const cancel = { getAttribute: attrs({ 'data-pr-title-cancel': panelKey }), parentElement: null }
    const save = { getAttribute: attrs({ 'data-pr-title-save': panelKey }), parentElement: null }
    const editorChild = { getAttribute: attrs({}), parentElement: input }

    expect(titleEditFocusIsFree(panelKey, { activeElement: null, body })).toBe(true)
    expect(titleEditFocusIsFree(panelKey, { activeElement: body, body })).toBe(true)
    expect(titleEditFocusIsFree(panelKey, { activeElement: pencil, body })).toBe(true)
    expect(titleEditFocusIsFree(panelKey, { activeElement: input, body })).toBe(true)
    expect(titleEditFocusIsFree(panelKey, { activeElement: cancel, body })).toBe(true)
    expect(titleEditFocusIsFree(panelKey, { activeElement: save, body })).toBe(true)
    expect(titleEditFocusIsFree(panelKey, { activeElement: editorChild, body })).toBe(true)
  })

  it('does not steal focus from the title field when returning focus to the title area after a deletion', () => {
    const body = {}
    const input = { getAttribute: attrs({ 'data-pr-title-input': panelKey }), parentElement: null, getRootNode: () => ({ body }) }
    expect(titleAreaFocusIsFree({ activeElement: input, body })).toBe(false)
    expect(titleAreaFocusIsFree({ activeElement: body, body })).toBe(true)
  })

  it('gives each panel its own title input and pencil refs', () => {
    expect(TitleEditInputRef.at(panelKey).key).not.toBe(TitleEditInputRef.at(otherPanelKey).key)
    expect(TitleEditButtonRef.at(panelKey).key).not.toBe(TitleEditButtonRef.at(otherPanelKey).key)
  })
})
