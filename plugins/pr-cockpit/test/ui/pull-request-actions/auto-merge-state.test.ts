import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import type { ForgeCapabilities, MergeMethod } from '../../../src/domain/forge-capabilities.ts'
import type { PullRequestMergeFacts } from '../../../src/domain/pull-request-detail.ts'
import { makePullRequestDetail } from '../../support/pull-request-fixtures.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import {
  autoMergeAfterConfirm,
  autoMergeControlOf,
  autoMergeMenuControlOf,
  autoMergeMethodLabel,
  autoMergeTooltip,
  clearAutoMergeArmedHead,
  clearEnableAutoMergeConfirm,
  mergeMethodChoiceLabel,
  normalizeAutoMergeAfterDetail,
  resolveAutoMergeMethod,
} from '../../../src/ui/pull-request-actions/auto-merge-state.ts'

const capabilities: ForgeCapabilities = {
  actions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge'],
  mergeMethods: ['merge', 'squash', 'rebase'],
}
const mergeFacts = (overrides: Partial<PullRequestMergeFacts> = {}): PullRequestMergeFacts => ({
  status: 'blocked',
  allowedMergeMethods: ['merge', 'squash', 'rebase'],
  defaultMergeMethod: 'squash',
  viewerPermissions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge'],
  autoMergeAllowed: true,
  ...overrides,
})
const detailOf = (overrides: PullRequestDetailOverrides = {}) =>
  makePullRequestDetail({
    number: 7,
    merge: mergeFacts(),
    ...overrides,
  })
const controlOf = (
  overrides: PullRequestDetailOverrides = {},
  input: {
    readonly checksRollup?: 'passing' | 'failing' | 'pending' | 'none'
    readonly selectedMethod?: MergeMethod | null
    readonly baseControl?: 'ready' | 'merge' | 'fix' | 'resolve' | 'status'
    readonly capabilities?: ForgeCapabilities
  } = {},
) =>
  autoMergeControlOf({
    detail: detailOf(overrides),
    capabilities: input.capabilities ?? capabilities,
    checksRollup: input.checksRollup ?? 'pending',
    selectedMethod: input.selectedMethod ?? null,
    baseControl: input.baseControl ?? 'merge',
    forgeName: 'GitHub',
  })

describe('auto-merge labels and merge methods', () => {
  it('names the button and the badge as T3 does', () => {
    expect(autoMergeMethodLabel('merge')).toBe('Auto-merge (merge)')
    expect(autoMergeMethodLabel('squash')).toBe('Auto-merge (squash and merge)')
    expect(autoMergeMethodLabel('rebase')).toBe('Auto-merge (rebase and merge)')
    expect(autoMergeTooltip('Auto-merge (squash and merge)')).toBe(
      'Auto-merge (squash and merge): the host will merge this on its own once its requirements are met',
    )
    expect(mergeMethodChoiceLabel('merge')).toBe('Merge')
    expect(mergeMethodChoiceLabel('squash')).toBe('Squash and merge')
    expect(mergeMethodChoiceLabel('rebase')).toBe('Rebase and merge')
  })

  it('starts on the repository default and falls back when the chosen method is no longer allowed', () => {
    expect(resolveAutoMergeMethod(['merge', 'squash', 'rebase'], 'squash', null)).toBe('squash')
    expect(resolveAutoMergeMethod(['merge', 'squash', 'rebase'], 'squash', 'rebase')).toBe('rebase')
    expect(resolveAutoMergeMethod(['merge', 'squash'], 'squash', 'rebase')).toBe('squash')
    expect(resolveAutoMergeMethod(['merge', 'rebase'], 'squash', 'squash')).toBe('merge')
    expect(resolveAutoMergeMethod([], 'squash', null)).toBeNull()
  })

  it('uses the person’s choice first, then the armed method, then the repository default', () => {
    expect(resolveAutoMergeMethod(['merge', 'squash', 'rebase'], 'squash', 'merge', 'rebase')).toBe('merge')
    expect(resolveAutoMergeMethod(['merge', 'squash', 'rebase'], 'squash', null, 'rebase')).toBe('rebase')
    expect(resolveAutoMergeMethod(['merge', 'squash'], 'squash', null, 'rebase')).toBe('squash')
    expect(resolveAutoMergeMethod([], 'squash', null, 'rebase')).toBeNull()
  })
})

describe('autoMergeControlOf', () => {
  it('offers the auto-merge button when auto-merge is off, checks are not passing and the pull request cannot be merged at once', () => {
    expect(controlOf()).toMatchObject({ control: 'enable-auto-merge', selectedMethod: 'squash', enableMethod: 'squash', armedMethod: null })
    expect(controlOf({ merge: mergeFacts({ status: 'blocked' }) }, { checksRollup: 'failing' }).control).toBe('enable-auto-merge')
    expect(controlOf({ merge: mergeFacts({ status: 'behind' }) }, { checksRollup: 'pending' }).control).toBe('enable-auto-merge')
    expect(controlOf({ merge: mergeFacts({ status: 'blocked' }) }, { checksRollup: 'pending', selectedMethod: 'rebase' })).toMatchObject({
      control: 'enable-auto-merge',
      selectedMethod: 'rebase',
    })
  })

  it('does not offer the auto-merge button when no check has reported, as T3 does', () => {
    expect(controlOf({}, { checksRollup: 'none' }).control).toBe('merge')
  })

  it('keeps the present control when the method may not enable auto-merge', () => {
    expect(controlOf({}, { checksRollup: 'passing', baseControl: 'merge' }).control).toBe('merge')
    expect(controlOf({ merge: mergeFacts({ status: 'clean' }) }, { checksRollup: 'failing', baseControl: 'merge' }).control).toBe('merge')
    expect(controlOf({ merge: mergeFacts({ status: 'unstable' }) }, { checksRollup: 'passing', baseControl: 'merge' }).control).toBe('merge')
    expect(controlOf({ merge: mergeFacts({ autoMergeAllowed: false }) }).control).toBe('merge')
    expect(controlOf({ merge: mergeFacts({ viewerPermissions: ['merge'] }) }).control).toBe('merge')
    expect(
      controlOf({ merge: mergeFacts({ allowedMergeMethods: ['squash'] }) }, { capabilities: { actions: capabilities.actions, mergeMethods: ['merge'] } })
        .control,
    ).toBe('merge')
    expect(controlOf({}, { capabilities: { actions: ['merge'], mergeMethods: capabilities.mergeMethods } }).control).toBe('merge')
  })

  it('shows the armed badge when auto-merge is on, and keeps it beside the present control when that control comes first', () => {
    expect(controlOf({ autoMerge: { method: 'squash' } }, { checksRollup: 'passing' })).toMatchObject({
      control: 'auto-merge-armed',
      armedMethod: 'squash',
    })
    expect(controlOf({ autoMerge: { method: 'rebase' } })).toMatchObject({
      control: 'auto-merge-armed',
      selectedMethod: 'rebase',
      armedMethod: 'rebase',
    })
    expect(controlOf({ autoMerge: { method: 'merge' }, isDraft: true }, { baseControl: 'ready' })).toMatchObject({
      control: 'ready',
      armedMethod: 'merge',
    })
    expect(controlOf({ autoMerge: { method: 'rebase' }, mergeability: 'conflicting' }, { baseControl: 'resolve' })).toMatchObject({
      control: 'resolve',
      armedMethod: 'rebase',
    })
    expect(controlOf({ autoMerge: { method: 'rebase' }, state: 'merged' }, { baseControl: 'status' })).toMatchObject({
      control: 'status',
      armedMethod: null,
    })
    expect(controlOf({ autoMerge: { method: 'rebase' }, state: 'closed' }, { baseControl: 'status' })).toMatchObject({
      control: 'status',
      armedMethod: null,
    })
  })

  it('lets conflicting and draft controls come before auto-merge, and merged and closed before everything', () => {
    expect(controlOf({ mergeability: 'conflicting' }, { baseControl: 'resolve' }).control).toBe('resolve')
    expect(controlOf({ merge: mergeFacts({ status: 'conflicting' }) }, { baseControl: 'status' }).control).toBe('status')
    expect(controlOf({ isDraft: true }, { baseControl: 'ready' }).control).toBe('ready')
    expect(controlOf({ state: 'merged' }, { baseControl: 'status' }).control).toBe('status')
    expect(controlOf({ state: 'closed' }, { baseControl: 'status' }).control).toBe('status')
  })
})

const menuControl = (overrides: PullRequestDetailOverrides = {}, checksRollup: 'passing' | 'pending' | 'failing' | 'none' = 'pending') =>
  autoMergeMenuControlOf({
    detail: detailOf(overrides),
    capabilities,
    checksRollup,
    selectedMethod: null,
    forgeName: 'GitHub',
  })

describe('autoMergeMenuControlOf', () => {
  it('separates what the menu may offer from what the primary control already shows', () => {
    expect(menuControl()).toEqual({
      control: 'enable-auto-merge',
      selectedMethod: 'squash',
      canMergeNow: true,
      canEnable: true,
      canDisable: false,
    })
    expect(menuControl({}, 'passing')).toEqual({
      control: null,
      selectedMethod: 'squash',
      canMergeNow: true,
      canEnable: true,
      canDisable: false,
    })
    expect(menuControl({}, 'none')).toEqual({
      control: null,
      selectedMethod: 'squash',
      canMergeNow: true,
      canEnable: true,
      canDisable: false,
    })
    expect(menuControl({ autoMerge: { method: 'squash' } }, 'passing')).toEqual({
      control: 'auto-merge-armed',
      selectedMethod: 'squash',
      canMergeNow: true,
      canEnable: false,
      canDisable: true,
    })
    expect(menuControl({ autoMerge: { method: 'rebase' } })).toMatchObject({
      control: 'auto-merge-armed',
      selectedMethod: 'rebase',
    })
  })

  it('does not offer merge now without merge permission, and never offers enable without a method', () => {
    expect(menuControl({ merge: mergeFacts({ viewerPermissions: ['enable-auto-merge'] }) }, 'passing')).toMatchObject({
      canEnable: true,
      canMergeNow: false,
    })
    expect(menuControl({ merge: mergeFacts({ viewerPermissions: [] }) }, 'passing')).toMatchObject({
      canEnable: false,
      canDisable: false,
      canMergeNow: false,
    })
  })
})

describe('auto-merge confirmation and method normalization', () => {
  it('pins the armed head and method together and clears both when the confirmation is disarmed', () => {
    expect(autoMergeAfterConfirm({ selectedMethod: 'rebase', armedHeadSha: null, confirmMethod: null }, 'enable-auto-merge', 'abc', 'squash')).toEqual({
      selectedMethod: 'rebase',
      armedHeadSha: 'abc',
      confirmMethod: 'squash',
    })
    expect(autoMergeAfterConfirm({ selectedMethod: null, armedHeadSha: 'abc', confirmMethod: 'squash' }, 'revert', 'def', 'rebase')).toEqual({
      selectedMethod: null,
      armedHeadSha: null,
      confirmMethod: null,
    })
    expect(clearAutoMergeArmedHead({ selectedMethod: 'rebase', armedHeadSha: 'abc', confirmMethod: 'squash' })).toEqual({
      selectedMethod: 'rebase',
      armedHeadSha: null,
      confirmMethod: null,
    })
  })

  it('drops a method that a refresh no longer allows, disarms the confirmation when the head or the method changes, and takes a changed armed method over the person’s choice', () => {
    const detail = detailOf({ merge: mergeFacts({ allowedMergeMethods: ['merge', 'squash'] }) })
    expect(normalizeAutoMergeAfterDetail({ selectedMethod: 'rebase', armedHeadSha: null, confirmMethod: null }, detail, capabilities)).toEqual({
      state: { selectedMethod: null, armedHeadSha: null, confirmMethod: null },
      clearEnableConfirm: false,
    })
    expect(normalizeAutoMergeAfterDetail({ selectedMethod: 'rebase', armedHeadSha: null, confirmMethod: null }, detailOf(), capabilities)).toEqual({
      state: { selectedMethod: 'rebase', armedHeadSha: null, confirmMethod: null },
      clearEnableConfirm: false,
    })
    expect(
      normalizeAutoMergeAfterDetail({ selectedMethod: 'squash', armedHeadSha: 'old', confirmMethod: 'squash' }, detailOf({ headSha: 'new' }), capabilities),
    ).toEqual({
      state: { selectedMethod: 'squash', armedHeadSha: null, confirmMethod: null },
      clearEnableConfirm: true,
    })
    expect(
      normalizeAutoMergeAfterDetail({ selectedMethod: 'squash', armedHeadSha: 'same', confirmMethod: 'squash' }, detailOf({ headSha: 'same' }), capabilities),
    ).toEqual({
      state: { selectedMethod: 'squash', armedHeadSha: 'same', confirmMethod: 'squash' },
      clearEnableConfirm: false,
    })
    expect(
      normalizeAutoMergeAfterDetail(
        { selectedMethod: 'squash', armedHeadSha: 'same', confirmMethod: 'squash' },
        detailOf({ headSha: 'same', merge: mergeFacts({ allowedMergeMethods: ['merge', 'rebase'], defaultMergeMethod: 'rebase' }) }),
        capabilities,
      ),
    ).toEqual({
      state: { selectedMethod: null, armedHeadSha: null, confirmMethod: null },
      clearEnableConfirm: true,
    })
    expect(
      normalizeAutoMergeAfterDetail(
        { selectedMethod: 'merge', armedHeadSha: null, confirmMethod: null },
        detailOf({ autoMerge: { method: 'squash' } }),
        capabilities,
        null,
      ),
    ).toMatchObject({
      state: { selectedMethod: 'squash' },
    })
    expect(
      normalizeAutoMergeAfterDetail(
        { selectedMethod: 'merge', armedHeadSha: null, confirmMethod: null },
        detailOf({ autoMerge: { method: 'squash' } }),
        capabilities,
        'squash',
      ),
    ).toMatchObject({
      state: { selectedMethod: 'merge' },
    })
    expect(
      normalizeAutoMergeAfterDetail(
        { selectedMethod: 'merge', armedHeadSha: null, confirmMethod: null },
        detailOf({ autoMerge: { method: 'rebase' } }),
        capabilities,
        'squash',
      ),
    ).toMatchObject({
      state: { selectedMethod: 'rebase' },
    })
    expect(
      normalizeAutoMergeAfterDetail(
        { selectedMethod: 'squash', armedHeadSha: 'same', confirmMethod: 'squash' },
        detailOf({ headSha: 'same', autoMerge: { method: 'squash' } }),
        capabilities,
      ),
    ).toEqual({
      state: { selectedMethod: 'squash', armedHeadSha: null, confirmMethod: null },
      clearEnableConfirm: true,
    })
  })

  it('clears only the enable auto-merge confirmation when asked', () => {
    const enable = { scopeKey: 'key', actionId: 'enable-auto-merge', confirmable: false }
    const revert = { scopeKey: 'key', actionId: 'revert', confirmable: false }
    expect(clearEnableAutoMergeConfirm(enable, true)).toBeNull()
    expect(clearEnableAutoMergeConfirm(enable, false)).toBe(enable)
    expect(clearEnableAutoMergeConfirm(revert, true)).toBe(revert)
    expect(clearEnableAutoMergeConfirm(null, true)).toBeNull()
  })
})
