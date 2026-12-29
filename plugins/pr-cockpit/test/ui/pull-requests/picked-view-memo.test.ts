import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { recallPickedView, rememberPickedView } from '../../../src/ui/pull-requests/picked-view-memo.ts'
import { defaultPullRequestListParams } from '../../../src/ui/pull-requests/pull-request-list-params.ts'

const typed = (count: number) => ({ ...defaultPullRequestListParams, search: `word ${count}` })

describe('picked view memo', () => {
  it('gives each panel the view picked for the settings it mounts with', () => {
    const merged = { ...defaultPullRequestListParams, state: 'merged' } as const
    rememberPickedView(merged, 'first')
    rememberPickedView(defaultPullRequestListParams, 'second')
    expect([recallPickedView(merged), recallPickedView(defaultPullRequestListParams)]).toEqual(['first', 'second'])
    rememberPickedView(merged, 'third')
    expect(recallPickedView(merged)).toBe('third')
    expect(recallPickedView({ ...merged, search: 'login' })).toBe(null)
  })

  it('forgets the oldest settings past twenty', () => {
    for (let count = 0; count <= 20; count += 1) {
      rememberPickedView(typed(count), 'view')
    }
    expect([recallPickedView(typed(0)), recallPickedView(typed(1)), recallPickedView(typed(20))]).toEqual([null, 'view', 'view'])
  })
})
