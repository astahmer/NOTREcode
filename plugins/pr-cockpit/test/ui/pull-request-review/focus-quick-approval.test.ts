import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { quickApprovalFocusIsFree } from '../../../src/ui/pull-request-review/focus-quick-approval.ts'

describe('quick approval focus rule', () => {
  it('leaves the focus alone when a comment field has it, and takes it when the active element is the body or none', () => {
    const body = {}
    const field = {}
    const hostWithField = { shadowRoot: { activeElement: field } }
    const hostWithoutField = { shadowRoot: { activeElement: null } }
    const insideShadowRoot = { getRootNode: () => ({ activeElement: null }) }

    expect(quickApprovalFocusIsFree({ activeElement: null, body })).toBe(true)
    expect(quickApprovalFocusIsFree({ activeElement: body, body })).toBe(true)
    expect(quickApprovalFocusIsFree({ activeElement: field, body })).toBe(false)
    expect(quickApprovalFocusIsFree({ activeElement: hostWithField, body })).toBe(false)
    expect(quickApprovalFocusIsFree({ activeElement: hostWithoutField, body })).toBe(false)
    expect(quickApprovalFocusIsFree({ activeElement: insideShadowRoot, body })).toBe(false)
  })
})
