import '../../support/no-network.ts'
import { describe, expect, it, vi } from '@effect/vitest'
import { commitListFocusAfterChange, keepCommitListFocus } from '../../../src/ui/pull-request-commits/commit-list-focus.ts'

class FakeMutationObserver {
  static last: FakeMutationObserver | null = null
  disconnected = false
  observed = false
  constructor() {
    FakeMutationObserver.last = this
  }
  observe() {
    this.observed = true
  }
  disconnect() {
    this.disconnected = true
  }
}

describe('commit list focus after a list change', () => {
  it('moves to All changes only when the focused commit row disappeared, and keeps a row that stays or no row focus', () => {
    expect(commitListFocusAfterChange('2222222', ['1111111', '3333333'])).toBe('all-changes')
    expect(commitListFocusAfterChange('2222222', ['2222222', '3333333'])).toBe('same-row')
    expect(commitListFocusAfterChange(null, ['1111111', '3333333'])).toBe('keep')
  })

  it('stops observing and removes its document focus listener when the mount ends', () => {
    vi.stubGlobal('MutationObserver', FakeMutationObserver)
    try {
      const listeners = new Set<unknown>()
      const ownerDocument = {
        activeElement: null,
        addEventListener: (type: string, listener: EventListener) => {
          if (type === 'focusin') {
            listeners.add(listener)
          }
        },
        removeEventListener: (type: string, listener: EventListener) => {
          if (type === 'focusin') {
            listeners.delete(listener)
          }
        },
      }
      const menu = {
        ownerDocument,
        querySelectorAll: () => [],
        querySelector: () => null,
        contains: () => false,
        isConnected: true,
      }
      vi.stubGlobal('document', { ...ownerDocument, createElement: () => menu })
      const stop = keepCommitListFocus(document.createElement('div'))
      expect(listeners.size).toBe(1)
      expect(FakeMutationObserver.last?.observed).toBe(true)
      stop()
      expect(listeners.size).toBe(0)
      expect(FakeMutationObserver.last?.disconnected).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
